import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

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
    let tree = null
    let mounted = true
    let scheduled = false
    let error = null

    const renderer = {
      hooks,
      get cursor() { return cursor },
      set cursor(value) { cursor = value },
      get pending() { return pending },
      get tree() { return tree },
      get error() { return error },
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

function textOf(node) {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return textOf(node.props?.children)
  return ''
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

function loadClient(fetch) {
  let definition
  const window = { __ModuleLoader__: { load(loaded) { definition = loaded } } }
  const context = {
    window,
    fetch,
    setTimeout,
    clearTimeout,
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

test('shadows the activity pill and renders current-turn speed from the state poll', async () => {
  let stateCalls = 0
  const fetch = async (url) => {
    if (url.startsWith('api/time-expectation/state')) {
      stateCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          current: null,
          turnSpeed: {
            turn: 3,
            outputTokens: 2618,
            decodeMs: 9040,
            tps: 289.6,
          },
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

  const { components, registrations, react } = loadClient(fetch)
  const activity = registrations.find((entry) => entry.options.id === 'activity')
  assert.ok(activity, 'current-turn speed registration is missing')
  assert.equal(activity.options.priority, -1)
  assert.equal(activity.options.order, 0)

  const SpeedPill = components.get('activity')
  const EstimateDock = components.get('time-expectation-estimate')
  assert.ok(SpeedPill)
  assert.ok(EstimateDock)

  const speed = react.createRenderer(SpeedPill, { sessionId: 'session-test' })
  const dock = react.createRenderer(EstimateDock, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: false }),
    useInput: (selector) => selector({ draft: '' }),
  })

  await waitFor(speed, () => speed.tree !== null, 'speed pill data')
  assert.equal(textOf(speed.tree), '本轮 290 tok/s')
  assert.match(speed.tree.props.title, /第 3 轮输出速度/)
  assert.match(speed.tree.props.title, /2,618 个输出 tokens/)
  assert.match(speed.tree.props.title, /9 秒/)
  assert.ok(stateCalls >= 1)

  dock.unmount()
  speed.unmount()
})
