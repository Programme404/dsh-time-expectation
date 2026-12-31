import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

class FakeText {
  constructor(value) {
    this.nodeType = 3
    this.nodeValue = String(value)
    this.parentNode = null
  }
}

function parseSelector(selector) {
  let rest = selector.trim()
  let tag = null
  const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tagMatch) {
    tag = tagMatch[1].toUpperCase()
    rest = rest.slice(tagMatch[0].length)
  }
  const attrs = []
  const attrPattern = /\[([\w-]+)(?:="([^"]*)")?\]/g
  let consumed = 0
  let match
  while ((match = attrPattern.exec(rest)) !== null) {
    attrs.push({ name: match[1], value: match[2] ?? null })
    consumed += match[0].length
  }
  if (consumed !== rest.length) return null
  return { tag, attrs }
}

function matches(element, parsed) {
  if (parsed === null) return false
  if (parsed.tag !== null && element.tagName !== parsed.tag) return false
  for (const attr of parsed.attrs) {
    if (!element.hasAttribute(attr.name)) return false
    if (attr.value !== null && element.getAttribute(attr.name) !== attr.value) return false
  }
  return true
}

class FakeElement {
  constructor(tagName) {
    this.nodeType = 1
    this.tagName = tagName.toUpperCase()
    this.childNodes = []
    this.attributes = new Map()
    this.parentNode = null
    this.dataset = {}
  }

  appendChild(node) {
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1)
  }

  get firstElementChild() {
    return this.children[0] ?? null
  }

  get textContent() {
    return this.childNodes
      .map((node) => node.nodeType === 3 ? node.nodeValue : node.textContent)
      .join('')
  }

  set textContent(value) {
    this.childNodes = []
    if (value !== '') this.appendChild(new FakeText(value))
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
  }

  getAttribute(name) {
    const value = this.attributes.get(name)
    return value === undefined ? null : value
  }

  hasAttribute(name) {
    return this.attributes.has(name)
  }

  removeAttribute(name) {
    this.attributes.delete(name)
  }

  remove() {
    if (this.parentNode === null) return
    const index = this.parentNode.childNodes.indexOf(this)
    if (index >= 0) this.parentNode.childNodes.splice(index, 1)
    this.parentNode = null
  }

  querySelectorAll(selector) {
    const parsed = parseSelector(selector)
    const found = []
    const walk = (element) => {
      for (const child of element.children) {
        if (matches(child, parsed)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createDom() {
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  const document = {
    head,
    body,
    documentElement: { lang: 'zh-CN' },
    createElement(tagName) {
      return new FakeElement(tagName)
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector) {
      return [...head.querySelectorAll(selector), ...body.querySelectorAll(selector)]
    },
  }
  return document
}

function createMutationObserver() {
  const observers = new Set()
  class MutationObserver {
    constructor(callback) {
      this.callback = callback
      this.active = false
      observers.add(this)
    }

    observe() {
      this.active = true
    }

    disconnect() {
      this.active = false
      observers.delete(this)
    }
  }
  return {
    MutationObserver,
    trigger() {
      for (const observer of [...observers]) {
        if (observer.active) observer.callback([])
      }
    },
  }
}

function createActivityDom(document) {
  const root = new FakeElement('div')
  root.setAttribute('data-conversation-session', 'session-test')
  const anchor = new FakeElement('span')
  anchor.setAttribute('data-composer-stat', 'activity')
  const button = new FakeElement('button')
  button.setAttribute('aria-label', '9 轮 60 步 · 29 tok/s')
  button.setAttribute('aria-expanded', 'true')
  const label = new FakeElement('span')
  const counts = new FakeText('9 轮 60 步')
  const separator = new FakeElement('span')
  separator.setAttribute('aria-hidden', 'true')
  separator.appendChild(new FakeText('·'))
  const speed = new FakeText('29 tok/s')
  label.appendChild(counts)
  label.appendChild(separator)
  label.appendChild(speed)
  button.appendChild(label)
  anchor.appendChild(button)
  root.appendChild(anchor)
  document.body.appendChild(root)

  const details = new FakeElement('dl')
  details.setAttribute('data-session-stats-details', '')
  const dd = new FakeElement('dd')
  const dialogSpeed = new FakeText('29 tok/s')
  dd.appendChild(dialogSpeed)
  details.appendChild(dd)
  document.body.appendChild(details)

  const tooltip = new FakeElement('span')
  tooltip.setAttribute('role', 'tooltip')
  const tooltipText = new FakeText('9 轮 60 步 · 29 tok/s')
  tooltip.appendChild(tooltipText)
  document.body.appendChild(tooltip)

  return { anchor, button, counts, speed, dialogSpeed, details, tooltip, tooltipText }
}

function createReactHarness() {
  let current = null
  let idCounter = 0

  function depsChanged(previous, next) {
    if (next === undefined) return true
    if (!Array.isArray(previous) || previous.length !== next.length) return true
    return next.some((value, index) => !Object.is(value, previous[index]))
  }

  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          ...(children.length === 0
            ? {}
            : { children: children.length === 1 ? children[0] : children }),
        },
      }
    },
    useState(initial) {
      const renderer = current
      const index = renderer.cursor++
      if (renderer.hooks[index] === undefined) {
        renderer.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const hook = renderer.hooks[index]
      return [hook.value, (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (Object.is(value, hook.value)) return
        hook.value = value
        renderer.schedule()
      }]
    },
    useId() {
      const renderer = current
      const index = renderer.cursor++
      if (renderer.hooks[index] === undefined) {
        renderer.hooks[index] = { value: `:dsh-test-${idCounter++}:` }
      }
      return renderer.hooks[index].value
    },
    useEffect(effect, deps) {
      const renderer = current
      const index = renderer.cursor++
      const hook = renderer.hooks[index] ?? {}
      renderer.hooks[index] = hook
      if (depsChanged(hook.deps, deps)) renderer.pending.push({ hook, effect, deps })
    },
  }

  function createRenderer(Component, props) {
    const hooks = []
    let cursor = 0
    let pending = []
    let mounted = true
    let scheduled = false
    let error = null
    let tree = null

    const renderer = {
      hooks,
      get cursor() { return cursor },
      set cursor(value) { cursor = value },
      get pending() { return pending },
      get error() { return error },
      get tree() { return tree },
      schedule,
      unmount,
    }

    function render() {
      if (!mounted) return
      cursor = 0
      pending = []
      current = renderer
      try {
        tree = Component(props)
      } catch (failure) {
        error = failure
        throw failure
      } finally {
        current = null
      }
      const effects = pending
      pending = []
      for (const item of effects) {
        if (typeof item.hook.cleanup === 'function') item.hook.cleanup()
        const cleanup = item.effect()
        item.hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        item.hook.deps = item.deps
      }
    }

    function schedule() {
      if (!mounted || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (!mounted) return
        try {
          render()
        } catch (failure) {
          error = failure
        }
      })
    }

    function unmount() {
      if (!mounted) return
      mounted = false
      for (const hook of hooks) {
        if (typeof hook?.cleanup === 'function') hook.cleanup()
      }
    }

    render()
    return renderer
  }

  return { React, createRenderer }
}

function createStateFetch(turnSpeed, current = null) {
  let stateCalls = 0
  const fetch = async (url) => {
    if (url.startsWith('api/time-expectation/state')) {
      stateCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          current,
          turnSpeed,
          history: {},
          model: {},
          usage: {},
        }),
      }
    }
    if (url.startsWith('api/time-expectation/turn-timings')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, turnTimings: [] }) }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  return { fetch, stateCalls: () => stateCalls }
}

async function waitFor(renderer, predicate, label, timeout = 1000) {
  const started = Date.now()
  while (true) {
    if (renderer.error) throw renderer.error
    if (predicate()) return
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function findTreeNodes(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) findTreeNodes(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  findTreeNodes(node.props?.children, predicate, found)
  return found
}

function findTreeNode(node, predicate) {
  return findTreeNodes(node, predicate)[0] ?? null
}

function settingsRegistration(registrations) {
  return registrations.find((entry) => entry.options.name === 'settings.section') ?? null
}

function createEstimatorFetch(initial, options = {}) {
  const requests = []
  let configured = initial
  let staleConfigured = null
  let staleVerificationReads = 0
  const providers = options.providers ?? [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }],
    },
    {
      id: 'nccsec',
      name: 'NCCSEC',
      models: [{ id: 'cyber-model-1', name: 'cyber-model-1' }],
    },
  ]
  const fetch = async (url, init = {}) => {
    requests.push({ url, options: init })
    if (url !== 'api/time-expectation/estimator-model') throw new Error(`unexpected fetch: ${url}`)
    if (init.method === 'POST' && options.postError) {
      return {
        ok: false,
        status: options.postError.status,
        json: async () => ({
          ok: false,
          error: options.postError.code,
          message: options.postError.message,
        }),
      }
    }
    if (init.method === 'POST') {
      const previous = configured
      configured = JSON.parse(init.body)
      if (options.loseSaveResponse === true) {
        staleConfigured = previous
        staleVerificationReads = options.staleVerificationReads ?? 0
        throw new TypeError('connection lost during reload')
      }
      staleConfigured = null
      staleVerificationReads = 0
      return { ok: true, status: 200, json: async () => ({ ok: true, configured }) }
    }
    let visible = configured
    if (staleConfigured !== null && staleVerificationReads > 0) {
      staleVerificationReads -= 1
      visible = staleConfigured
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        canSave: options.canSave !== false,
        configured: visible,
        providers,
      }),
    }
  }
  return { fetch, requests }
}

function renderSettings(t, fetch, props = {}) {
  const document = createDom()
  const mutations = createMutationObserver()
  const { registrations, react } = loadClient(fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  const settings = react.createRenderer(registration.component, props)
  t.after(() => settings.unmount())
  return settings
}

function loadClient(fetch, document, MutationObserver) {
  let definition
  const window = { __ModuleLoader__: { load(loaded) { definition = loaded } } }
  const context = {
    window,
    document,
    MutationObserver,
    fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  }
  vm.createContext(context)
  vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context, { filename: sourcePath })
  assert.ok(definition, 'client module did not register')

  const react = createReactHarness()
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return react.React
  })
  const components = new Map()
  const registrations = []
  plugin.apply({
    effect(setup) {
      setup()
    },
    locale: {
      register() { return () => {} },
      bind() { return undefined },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) {
        components.set(options.id, component)
        registrations.push({ options, component })
        return () => {}
      },
    },
  })
  return { components, registrations, react }
}

test('keeps activity counts and replaces only its speed with the current-turn value', async () => {
  const document = createDom()
  const activity = createActivityDom(document)
  const mutations = createMutationObserver()
  const state = createStateFetch({
    turn: 3,
    outputTokens: 31054,
    decodeMs: 116890,
    tps: 265.67,
  })

  const { components, registrations, react } = loadClient(state.fetch, document, mutations.MutationObserver)
  assert.equal(registrations.some((entry) => entry.options.id === 'activity'), false)
  const Dock = components.get('time-expectation-estimate')
  assert.ok(Dock)

  const dock = react.createRenderer(Dock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: false }),
    useInput: (selector) => selector({ draft: '' }),
  })

  await waitFor(
    dock,
    () => activity.speed.nodeValue === '266 tok/s'
      && activity.button.getAttribute('aria-label') === '9 轮 60 步 · 266 tok/s',
    'current-turn speed annotation',
  )
  assert.ok(state.stateCalls() >= 1)
  assert.equal(activity.counts.nodeValue, '9 轮 60 步')
  assert.equal(activity.dialogSpeed.nodeValue, '266 tok/s')
  assert.equal(activity.tooltipText.nodeValue, '9 轮 60 步 · 266 tok/s')

  activity.speed.nodeValue = '29 tok/s'
  activity.button.setAttribute('aria-label', '9 轮 60 步 · 29 tok/s')
  activity.dialogSpeed.nodeValue = '29 tok/s'
  activity.tooltipText.nodeValue = '9 轮 60 步 · 29 tok/s'
  mutations.trigger()
  await waitFor(dock, () => activity.speed.nodeValue === '266 tok/s', 'speed annotation restore')
  assert.equal(activity.counts.nodeValue, '9 轮 60 步')
  assert.equal(activity.button.getAttribute('aria-label'), '9 轮 60 步 · 266 tok/s')
  assert.equal(activity.dialogSpeed.nodeValue, '266 tok/s')
  assert.equal(activity.tooltipText.nodeValue, '9 轮 60 步 · 266 tok/s')

  dock.unmount()
})

test('shows a placeholder speed before the current turn has steps', async () => {
  const document = createDom()
  const activity = createActivityDom(document)
  const mutations = createMutationObserver()
  const state = createStateFetch(null)

  const { components, react } = loadClient(state.fetch, document, mutations.MutationObserver)
  const Dock = components.get('time-expectation-estimate')
  const dock = react.createRenderer(Dock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: false }),
    useInput: (selector) => selector({ draft: '' }),
  })

  await waitFor(dock, () => state.stateCalls() >= 1, 'state poll')
  await waitFor(
    dock,
    () => activity.speed.nodeValue === '-- tok/s'
      && activity.button.getAttribute('aria-label') === '9 轮 60 步 · -- tok/s',
    'placeholder speed',
  )
  assert.equal(activity.counts.nodeValue, '9 轮 60 步')
  assert.equal(activity.dialogSpeed.nodeValue, '-- tok/s')

  dock.unmount()
})

test('shows paused timing instead of an abnormal ending after a manual pause', async () => {
  const document = createDom()
  const mutations = createMutationObserver()
  const state = createStateFetch(null, {
    status: 'paused',
    turn: 2,
    chars: 8,
    baseSeconds: 120,
    estimatedSeconds: 120,
    complexity: 'moderate',
    reason: '暂停测试',
    fallback: false,
    calibration: { source: 'llm-base' },
    actualMs: null,
    elapsedMs: 60000,
    wallMs: null,
    waitingMs: null,
    outcome: null,
    historyRecorded: false,
    estimatorError: null,
  })

  const { components, react } = loadClient(state.fetch, document, mutations.MutationObserver)
  const Dock = components.get('time-expectation-estimate')
  const dock = react.createRenderer(Dock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: false }),
    useInput: (selector) => selector({ draft: '' }),
  })

  await waitFor(dock, () => dock.tree?.props?.status === 'paused', 'paused estimate line')
  assert.equal(dock.tree.props.text, '已暂停计时 · 预计还需1分')
  assert.match(dock.tree.props.title, /暂停期间和进度汇报不计入任务用时/)
  assert.doesNotMatch(dock.tree.props.text, /未正常完成/)

  dock.unmount()
})

test('shows remaining whole minutes after subtracting active elapsed time', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const state = createStateFetch(null, {
    status: 'estimated',
    turn: 2,
    chars: 10,
    baseSeconds: 336,
    estimatedSeconds: 336,
    complexity: 'moderate',
    reason: '测试剩余时间',
    fallback: true,
    calibration: { source: 'fallback' },
    actualMs: null,
    elapsedMs: 150000,
    wallMs: null,
    waitingMs: null,
    outcome: null,
    historyRecorded: false,
    estimatorError: null,
  })

  const { components, react } = loadClient(state.fetch, document, mutations.MutationObserver)
  const Dock = components.get('time-expectation-estimate')
  const dock = react.createRenderer(Dock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: true }),
    useInput: (selector) => selector({ draft: '' }),
  })
  t.after(() => dock.unmount())

  await waitFor(dock, () => dock.tree?.props?.status === 'estimated', 'remaining estimate')
  assert.equal(dock.tree.props.text, '预计还需3分')
  assert.doesNotMatch(dock.tree.props.text, /秒/)
  assert.match(dock.tree.props.title, /估算模型暂不可用/)

})

test('shows used time on completion and keeps it while composing the next prompt', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const state = createStateFetch(null, {
    status: 'done',
    turn: 2,
    chars: 10,
    baseSeconds: 336,
    estimatedSeconds: 336,
    complexity: 'moderate',
    reason: '完成了',
    fallback: false,
    calibration: { source: 'llm-base' },
    actualMs: 336400,
    elapsedMs: 336400,
    wallMs: 336400,
    waitingMs: 0,
    outcome: 'completed',
    historyRecorded: true,
    estimatorError: null,
  })

  const { components, react } = loadClient(state.fetch, document, mutations.MutationObserver)
  const Dock = components.get('time-expectation-estimate')
  const dock = react.createRenderer(Dock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: false }),
    useInput: (selector) => selector({ draft: '下一条消息' }),
  })
  t.after(() => dock.unmount())

  await waitFor(dock, () => dock.tree?.props?.status === 'done', 'completed timing')
  assert.equal(dock.tree.props.text, '用时5分36秒')
  assert.doesNotMatch(dock.tree.props.text, /未正常完成/)

})

test('loads DSH models into the estimator settings and saves custom and follow-task choices', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const modelFetch = createEstimatorFetch({ provider: null, model: null })
  const { registrations, react } = loadClient(modelFetch.fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  assert.equal(registration.options.id, 'time-expectation')
  assert.equal(registration.options.locale, 'dsh-time-expectation')
  assert.equal(registration.options.label(), '时间预期')
  assert.ok(registrations.some((entry) => entry.options.name === 'settings.section.icon' && entry.options.id === 'time-expectation'))

  const settings = react.createRenderer(registration.component, {})
  t.after(() => settings.unmount())

  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'estimator model selector',
  )
  let select = findTreeNode(settings.tree, (node) => node.type === 'select')
  assert.equal(select.props.value, '')
  assert.equal(select.props.disabled, false)
  assert.ok(typeof select.props.id === 'string' && select.props.id !== '')
  const privacyNote = () => findTreeNode(settings.tree, (node) => (
    node.type === 'p'
    && node.props?.children === '任务正文和最近的上下文会发送给所选估算模型所属的提供商。'
  ))
  assert.equal(privacyNote(), null)
  let current = findTreeNode(
    settings.tree,
    (node) => typeof node.props?.className === 'string' && node.props.className.includes('__current'),
  )
  assert.equal(current.props.children, '当前设置：跟随当前任务模型')
  assert.ok(typeof current.props.id === 'string' && current.props.id !== '')
  const notesId = select.props['aria-describedby'].split(' ')[1]
  assert.equal(select.props['aria-describedby'], `${current.props.id} ${notesId}`)
  const notes = findTreeNode(settings.tree, (node) => node.props?.id === notesId)
  assert.ok(notes)
  const optionValues = findTreeNodes(settings.tree, (node) => node.type === 'option').map((node) => node.props.value)
  assert.deepEqual(optionValues, [
    '',
    JSON.stringify(['deepseek-official', 'deepseek-flash']),
    JSON.stringify(['nccsec', 'cyber-model-1']),
  ])

  const targetValue = JSON.stringify(['nccsec', 'cyber-model-1'])
  select.props.onChange({ target: { value: targetValue } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled save button')
  assert.ok(privacyNote())

  let button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(settings, () => {
    return findTreeNode(settings.tree, (node) => (
      node.props?.role === 'status'
      && node.props?.children === '已保存。后续估算会使用所选模型。'
    )) !== null
  }, 'saved notice')
  const firstPost = modelFetch.requests.filter((request) => request.options.method === 'POST')[0]
  assert.deepEqual(JSON.parse(firstPost.options.body), { provider: 'nccsec', model: 'cyber-model-1' })
  assert.equal(firstPost.options.headers['content-type'], 'application/json')
  current = findTreeNode(
    settings.tree,
    (node) => typeof node.props?.className === 'string' && node.props.className.includes('__current'),
  )
  assert.equal(current.props.children, '当前设置：NCCSEC · cyber-model-1')

  select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: '' } })
  await waitFor(settings, () => {
    const nextButton = findTreeNode(settings.tree, (node) => node.type === 'button')
    return nextButton !== null && nextButton.props.disabled === false
  }, 'enabled follow-task save button')
  assert.equal(privacyNote(), null)
  button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(
    settings,
    () => modelFetch.requests.filter((request) => request.options.method === 'POST').length === 2,
    'follow-task save request',
  )
  await waitFor(settings, () => {
    return findTreeNode(settings.tree, (node) => (
      node.props?.role === 'status'
      && node.props?.children === '已保存。后续估算会使用所选模型。'
    )) !== null
  }, 'follow-task saved notice')
  const secondPost = modelFetch.requests.filter((request) => request.options.method === 'POST')[1]
  assert.deepEqual(JSON.parse(secondPost.options.body), { provider: null, model: null })
  current = findTreeNode(
    settings.tree,
    (node) => typeof node.props?.className === 'string' && node.props.className.includes('__current'),
  )
  assert.equal(current.props.children, '当前设置：跟随当前任务模型')
})

test('shows the estimator settings as read-only when the host cannot save configuration', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const modelFetch = createEstimatorFetch({ provider: null, model: null }, { canSave: false })
  const { registrations, react } = loadClient(modelFetch.fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  const settings = react.createRenderer(registration.component, {})
  t.after(() => settings.unmount())

  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'read-only model selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  assert.equal(select.props.disabled, true)
  const button = findTreeNode(settings.tree, (node) => node.type === 'button')
  assert.equal(button.props.disabled, true)
  const notes = findTreeNodes(settings.tree, (node) => node.type === 'p')
    .map((node) => typeof node.props?.children === 'string' ? node.props.children : '')
  assert.ok(notes.some((text) => text.includes('当前环境无法保存插件配置')))
  assert.equal(modelFetch.requests.filter((request) => request.options.method === 'POST').length, 0)
})

test('shows an incomplete estimator override until it is resolved', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const modelFetch = createEstimatorFetch({ provider: null, model: 'deepseek-flash' })
  const { registrations, react } = loadClient(modelFetch.fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  const settings = react.createRenderer(registration.component, {})
  t.after(() => settings.unmount())

  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'incomplete-config selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  assert.equal(select.props.value, '__dsh_time_expectation_partial__')
  const partialOption = findTreeNode(settings.tree, (node) => (
    node.type === 'option' && node.props.value === '__dsh_time_expectation_partial__'
  ))
  assert.equal(partialOption.props.disabled, true)
  assert.equal(partialOption.props.children, '当前配置不完整：estimateModel=deepseek-flash')
  const notes = findTreeNodes(settings.tree, (node) => node.type === 'p')
    .map((node) => typeof node.props?.children === 'string' ? node.props.children : '')
  assert.ok(notes.some((text) => text.includes('当前只配置了部分字段')))
  assert.equal(findTreeNode(settings.tree, (node) => node.type === 'button').props.disabled, true)

  select.props.onChange({ target: { value: '' } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled follow-task button after incomplete configuration')
})

test('offers a retry when the estimator model list cannot be loaded', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  let attempts = 0
  const fetch = async (url) => {
    if (url !== 'api/time-expectation/estimator-model') throw new Error(`unexpected fetch: ${url}`)
    attempts += 1
    if (attempts === 1) throw new Error('temporary failure')
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        canSave: true,
        configured: { provider: null, model: null },
        providers: [],
      }),
    }
  }
  const { registrations, react } = loadClient(fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  const settings = react.createRenderer(registration.component, {})
  t.after(() => settings.unmount())

  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.props?.role === 'alert') !== null,
    'load failure notice',
  )
  const alert = findTreeNode(settings.tree, (node) => node.props?.role === 'alert')
  assert.match(String(alert.props.children), /读取模型列表失败/)
  const retry = findTreeNode(settings.tree, (node) => node.type === 'button')
  assert.equal(retry.props.children, '重试')
  retry.props.onClick()
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'retry load',
  )
  assert.equal(attempts, 2)
})

test('confirms an estimator save when the host reload loses the save response', async (t) => {
  const document = createDom()
  const mutations = createMutationObserver()
  const modelFetch = createEstimatorFetch({ provider: null, model: null }, { loseSaveResponse: true })
  const { registrations, react } = loadClient(modelFetch.fetch, document, mutations.MutationObserver)
  const registration = settingsRegistration(registrations)
  assert.ok(registration)
  const settings = react.createRenderer(registration.component, {})
  t.after(() => settings.unmount())

  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'estimator model selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: JSON.stringify(['nccsec', 'cyber-model-1']) } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled save button')
  const button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(settings, () => {
    return findTreeNode(settings.tree, (node) => (
      node.props?.role === 'status'
      && node.props?.children === '已保存。后续估算会使用所选模型。'
    )) !== null
  }, 'confirmed saved notice')
  assert.equal(modelFetch.requests.filter((request) => request.options.method === 'POST').length, 1)
  assert.ok(modelFetch.requests.filter((request) => request.options.method === undefined).length >= 2)
})

test('retries a stale verification read before confirming an estimator save', async (t) => {
  const modelFetch = createEstimatorFetch(
    { provider: null, model: null },
    { loseSaveResponse: true, staleVerificationReads: 1 },
  )
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'estimator model selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: JSON.stringify(['nccsec', 'cyber-model-1']) } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled save button')
  const button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(settings, () => {
    return findTreeNode(settings.tree, (node) => (
      node.props?.role === 'status'
      && node.props?.children === '已保存。后续估算会使用所选模型。'
    )) !== null
  }, 'saved after stale verification', 2000)
  assert.equal(modelFetch.requests.filter((request) => request.options.method === 'POST').length, 1)
  assert.equal(modelFetch.requests.filter((request) => request.options.method === undefined).length, 3)
})

test('does not claim an estimator save failed while its result is unconfirmed', async (t) => {
  const modelFetch = createEstimatorFetch(
    { provider: null, model: null },
    { loseSaveResponse: true, staleVerificationReads: 10 },
  )
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'estimator model selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: JSON.stringify(['nccsec', 'cyber-model-1']) } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled save button')
  const button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(settings, () => {
    return findTreeNode(settings.tree, (node) => (
      node.type === 'p'
      && typeof node.props?.children === 'string'
      && node.props.children.startsWith('尚未确认保存结果')
    )) !== null
  }, 'unconfirmed save notice', 4000)
  assert.equal(findTreeNode(settings.tree, (node) => (
    node.type === 'p'
    && typeof node.props?.children === 'string'
    && node.props.children.startsWith('保存失败：')
  )), null)
  await waitFor(settings, () => {
    const nextButton = findTreeNode(settings.tree, (node) => node.type === 'button')
    return nextButton !== null && nextButton.props.disabled === false
  }, 'button re-enabled after unconfirmed save')
  assert.equal(modelFetch.requests.filter((request) => request.options.method === 'POST').length, 1)
  assert.ok(modelFetch.requests.filter((request) => request.options.method === undefined).length >= 5)
})

test('shows a rejected estimator save without re-reading the configuration', async (t) => {
  const modelFetch = createEstimatorFetch(
    { provider: null, model: null },
    {
      postError: {
        status: 409,
        code: 'SAVE_UNAVAILABLE',
        message: 'configuration cannot be saved in this profile',
      },
    },
  )
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'rejected-save model selector',
  )
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: JSON.stringify(['nccsec', 'cyber-model-1']) } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'enabled save button')
  const button = findTreeNode(settings.tree, (node) => node.type === 'button')
  await button.props.onClick()
  await waitFor(settings, () => findTreeNode(settings.tree, (node) => (
    node.type === 'p'
    && typeof node.props?.children === 'string'
    && node.props.children.startsWith('保存失败：')
  )) !== null, 'rejected save notice')
  assert.equal(modelFetch.requests.filter((request) => request.options.method === 'POST').length, 1)
  assert.equal(modelFetch.requests.filter((request) => request.options.method === undefined).length, 1)
})

test('filters the estimator model list when the catalog is large', async (t) => {
  const providers = [
    {
      id: 'deepseek-official',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'nccsec',
      name: 'NCCSEC',
      models: [
        { id: 'cyber-model-1', name: 'cyber-model-1' },
        { id: 'cyber-model-2', name: 'cyber-model-2' },
      ],
    },
  ]
  const modelFetch = createEstimatorFetch({ provider: null, model: null }, { providers })
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'large-catalog model selector',
  )
  const search = findTreeNode(settings.tree, (node) => (
    node.type === 'input' && node.props?.type === 'search'
  ))
  assert.ok(search)
  assert.equal(search.props['aria-label'], '搜索模型或提供商')
  assert.ok(typeof search.props['aria-controls'] === 'string' && search.props['aria-controls'] !== '')
  const optionValues = () => findTreeNodes(settings.tree, (node) => node.type === 'option')
    .map((node) => node.props.value)
  assert.equal(optionValues().length, 6)

  search.props.onChange({ target: { value: 'cyber' } })
  await waitFor(settings, () => {
    const input = findTreeNode(settings.tree, (node) => (
      node.type === 'input' && node.props?.type === 'search'
    ))
    return input !== null && input.props.value === 'cyber'
  }, 'model search query')
  assert.deepEqual(optionValues(), [
    '',
    JSON.stringify(['nccsec', 'cyber-model-1']),
    JSON.stringify(['nccsec', 'cyber-model-2']),
  ])

  let input = findTreeNode(settings.tree, (node) => node.type === 'input' && node.props?.type === 'search')
  input.props.onChange({ target: { value: 'zzz' } })
  await waitFor(settings, () => findTreeNode(settings.tree, (node) => (
    node.type === 'p'
    && node.props?.children === '没有匹配的模型。清除搜索内容可查看全部模型。'
  )) !== null, 'no matching models notice')
  assert.deepEqual(optionValues(), [''])

  input = findTreeNode(settings.tree, (node) => node.type === 'input' && node.props?.type === 'search')
  input.props.onChange({ target: { value: '' } })
  await waitFor(settings, () => optionValues().length === 6, 'cleared model search')

  const targetValue = JSON.stringify(['nccsec', 'cyber-model-1'])
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  select.props.onChange({ target: { value: targetValue } })
  await waitFor(settings, () => {
    const button = findTreeNode(settings.tree, (node) => node.type === 'button')
    return button !== null && button.props.disabled === false
  }, 'selected model before filtering')
  input = findTreeNode(settings.tree, (node) => node.type === 'input' && node.props?.type === 'search')
  input.props.onChange({ target: { value: 'deepseek' } })
  await waitFor(settings, () => findTreeNode(settings.tree, (node) => (
    node.type === 'option'
    && node.props.value === targetValue
    && node.props.disabled === true
  )) !== null, 'filtered current selection placeholder')
  assert.ok(optionValues().includes(targetValue))
  assert.ok(optionValues().includes(JSON.stringify(['deepseek-official', 'deepseek-flash'])))
})

test('shows a saved estimator model that is no longer in the DSH catalog', async (t) => {
  const modelFetch = createEstimatorFetch({ provider: 'retired', model: 'old-model' })
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'unavailable estimator model selector',
  )
  const pair = JSON.stringify(['retired', 'old-model'])
  const select = findTreeNode(settings.tree, (node) => node.type === 'select')
  assert.equal(select.props.value, pair)
  const option = findTreeNode(settings.tree, (node) => (
    node.type === 'option' && node.props.value === pair
  ))
  assert.equal(option.props.disabled, true)
  assert.equal(option.props.children, '当前配置（不可用）：retired · old-model')
  const notes = findTreeNodes(settings.tree, (node) => node.type === 'p')
    .map((node) => typeof node.props?.children === 'string' ? node.props.children : '')
  assert.ok(notes.some((text) => text.includes('当前不在 DSH 的模型列表中')))
  assert.equal(findTreeNode(settings.tree, (node) => node.type === 'button').props.disabled, true)
})

test('shows provider catalog failures with their reasons', async (t) => {
  const providers = [
    {
      id: 'nccsec',
      name: 'NCCSEC',
      models: [{ id: 'cyber-model-1', name: 'cyber-model-1' }],
    },
    { id: 'broken', name: 'Broken', models: [], error: 'catalog offline' },
    { id: 'slow', name: 'Slow', models: [], error: 'model list timed out after 5000ms' },
  ]
  const modelFetch = createEstimatorFetch({ provider: null, model: null }, { providers })
  const settings = renderSettings(t, modelFetch.fetch)
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'provider-error model selector',
  )
  const notes = findTreeNodes(settings.tree, (node) => node.type === 'p')
    .map((node) => typeof node.props?.children === 'string' ? node.props.children : '')
  assert.ok(notes.includes('以下提供商暂时无法读取模型：Broken, Slow'))
  assert.ok(notes.includes('Broken: catalog offline'))
  assert.ok(notes.includes('Slow: model list timed out after 5000ms'))
  const optionValues = findTreeNodes(settings.tree, (node) => node.type === 'option')
    .map((node) => node.props.value)
  assert.deepEqual(optionValues, ['', JSON.stringify(['nccsec', 'cyber-model-1'])])
})

test('uses the localized translator supplied by the settings shell', async (t) => {
  const modelFetch = createEstimatorFetch({ provider: null, model: null })
  const settings = renderSettings(t, modelFetch.fetch, { t: (key) => `T(${key})` })
  await waitFor(
    settings,
    () => findTreeNode(settings.tree, (node) => node.type === 'select') !== null,
    'translated estimator settings',
  )
  const title = findTreeNode(settings.tree, (node) => node.type === 'h2')
  assert.equal(title.props.children, 'T(estimator.heading)')
})
