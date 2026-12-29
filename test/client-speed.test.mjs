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
