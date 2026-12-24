/* dsh-time-expectation — browser half.
 *
 * Surface:  conversation.input.right (the composer toolbar, shared by the
 *           blank-session hero and the active composer).
 * Routes:   api/time-expectation/{state,override}
 *
 * A compact ambient strip shows the same prompt-length estimate the Host
 * sends to the model. Manual changes affect only the next user message.
 */
;(function () {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-time-expectation',
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useEffect, useRef, useState } = React

      const NS = 'dsh-time-expectation'
      const LIMITS = Object.freeze({
        charsPerMinute: 200,
        minMinutes: 1,
        maxAutoMinutes: 30,
        maxManualMinutes: 60,
      })

      const ZH = {
        label: '预计用时',
        unit: '分钟',
        basedOn: '按 {n} 字估算',
        manual: '手动 · 仅下一轮',
        reset: '恢复自动',
        decrease: '减少预计用时',
        increase: '增加预计用时',
        input: '本轮预计用时（分钟）',
        applyHint: '按 Enter 应用',
        saving: '保存中…',
        saveError: '未能保存，请重试',
        loadError: '未能读取手动设置',
        invalid: '请输入 1–60 的整数',
        title: '自动估算：约每 200 字 1 分钟（1–30 分钟）。手动调整只影响下一轮对话。',
        savingBlock: '正在保存时间预期…',
        'band.light': '轻量',
        'band.standard': '常规',
        'band.complex': '复杂',
        'band.large': '大型',
      }

      const EN = {
        label: 'Estimated time',
        unit: 'min',
        basedOn: 'from {n} chars',
        manual: 'Manual · next turn',
        reset: 'Reset to auto',
        decrease: 'Decrease estimated time',
        increase: 'Increase estimated time',
        input: 'Expected time for this turn (minutes)',
        applyHint: 'Press Enter to apply',
        saving: 'Saving…',
        saveError: 'Couldn’t save. Try again.',
        loadError: 'Couldn’t load the manual setting',
        invalid: 'Enter an integer from 1 to 60',
        title: 'Auto: about 1 minute per 200 characters (1–30). Manual changes apply only to the next turn.',
        savingBlock: 'Saving time expectation…',
        'band.light': 'Light',
        'band.standard': 'Standard',
        'band.complex': 'Complex',
        'band.large': 'Large',
      }

      let translate
      let blockAccessor = null

      function tt(key, values) {
        let text
        try {
          text = translate ? translate(key) : undefined
        } catch {
          text = undefined
        }
        if (text === undefined || text === null || text === '' || text === key) {
          const prefersZh = typeof document === 'undefined'
            || /^zh\b/i.test(document.documentElement.lang || '')
          text = prefersZh ? ZH[key] : EN[key]
        }
        if (text === undefined || text === null) text = ZH[key] ?? EN[key] ?? key
        let out = String(text)
        const names = values ? Object.keys(values) : []
        for (let index = 0; index < names.length; index += 1) {
          out = out.split(`{${names[index]}}`).join(String(values[names[index]]))
        }
        return out
      }

      function promptChars(text) {
        return Array.from(typeof text === 'string' ? text.trim() : '').length
      }

      function autoMinutesForChars(chars) {
        const count = Number.isFinite(chars) ? Math.max(0, Math.floor(chars)) : 0
        const estimated = Math.ceil(count / LIMITS.charsPerMinute)
        return Math.min(LIMITS.maxAutoMinutes, Math.max(LIMITS.minMinutes, estimated))
      }

      function complexityBand(minutes) {
        if (minutes <= 2) return 'light'
        if (minutes <= 5) return 'standard'
        if (minutes <= 15) return 'complex'
        return 'large'
      }

      async function requestJson(path, options) {
        const opts = options || {}
        const body = opts.body
        const response = await fetch(path, {
          method: opts.method || 'GET',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        let data
        try {
          data = await response.json()
        } catch {
          data = undefined
        }
        if (!response.ok) {
          const error = new Error(data?.message || data?.error || `HTTP ${response.status}`)
          error.status = response.status
          error.code = data?.error
          throw error
        }
        return data
      }

      function statePath(sessionId) {
        return `api/time-expectation/state?sessionId=${encodeURIComponent(sessionId)}`
      }

      function raiseSavingBlock(sessionId) {
        if (blockAccessor === null) return null
        try {
          return blockAccessor(sessionId, tt('savingBlock'))
        } catch {
          return null
        }
      }

      const CSS = `
.dsh-time-expectation {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  width: fit-content;
  max-width: 100%;
  min-width: 0;
  color: var(--dsw-alias-label-secondary, #5f6b7a);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
}
.dsh-time-expectation * { box-sizing: border-box; }
.dsh-time-expectation__main {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.dsh-time-expectation__icon {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--dsw-alias-brand-primary, #1d5d9a);
}
.dsh-time-expectation__button {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--dsw-alias-border-l1, #d7dde5);
  border-radius: 50%;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, #243142);
  font: inherit;
  line-height: 1;
  cursor: pointer;
}
.dsh-time-expectation__button:hover:not(:disabled) {
  border-color: var(--dsw-alias-brand-primary, #1d5d9a);
  color: var(--dsw-alias-brand-primary, #1d5d9a);
}
.dsh-time-expectation__button:disabled {
  opacity: 0.4;
  cursor: default;
}
.dsh-time-expectation__button:focus-visible,
.dsh-time-expectation__input:focus-visible,
.dsh-time-expectation__link:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #1d5d9a);
  outline-offset: 1px;
}
.dsh-time-expectation__input {
  width: 38px;
  height: 24px;
  padding: 1px 4px;
  border: 1px solid var(--dsw-alias-border-l1, #d7dde5);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, #243142);
  font: inherit;
  font-variant-numeric: tabular-nums;
  text-align: center;
  appearance: textfield;
  -moz-appearance: textfield;
}
.dsh-time-expectation__input::-webkit-inner-spin-button,
.dsh-time-expectation__input::-webkit-outer-spin-button {
  appearance: none;
  margin: 0;
}
.dsh-time-expectation__input:disabled { opacity: 0.55; }
.dsh-time-expectation__manual {
  padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l1, #d7dde5);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, #243142);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}
.dsh-time-expectation__details {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-time-expectation__band {
  color: var(--dsw-alias-brand-primary, #1d5d9a);
  font-weight: 600;
  white-space: nowrap;
}
.dsh-time-expectation__dot {
  opacity: 0.55;
}
.dsh-time-expectation__link {
  appearance: none;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-brand-primary, #1d5d9a);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
  white-space: nowrap;
}
.dsh-time-expectation__link:disabled { opacity: 0.45; cursor: default; }
.dsh-time-expectation__error {
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.dsh-time-expectation__status {
  opacity: 0.75;
  white-space: nowrap;
}
@container (max-width: 560px) {
  .dsh-time-expectation__details { display: none; }
}
`

      function ClockIcon() {
        return h('svg', {
          className: 'dsh-time-expectation__icon',
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
        },
        h('circle', { cx: 12, cy: 12, r: 8.5, stroke: 'currentColor', strokeWidth: 1.8 }),
        h('path', {
          d: 'M12 7.5V12l3.1 1.9',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
      }

      function TimeExpectationControl(props) {
        const sessionId = props.sessionId
        const draft = props.useInput((state) => state.draft)
        const phase = props.useInput((state) => state.phase)

        const draftTrimmed = typeof draft === 'string' ? draft.trim() : ''
        const hasDraft = draftTrimmed.length > 0
        const chars = promptChars(draftTrimmed)
        const autoMinutes = autoMinutesForChars(chars)
        const band = complexityBand(manualMinutes !== null ? manualMinutes : autoMinutes)

        const [manualMinutes, setManualMinutes] = useState(null)
        const [inputText, setInputText] = useState(String(autoMinutes))
        const [busy, setBusy] = useState(false)
        const [error, setError] = useState('')

        const effective = manualMinutes !== null ? manualMinutes : autoMinutes
        const controlsLocked = busy || phase !== 'plain'
        const editingDirty = inputText.trim() !== String(effective)
        const manualRef = useRef(manualMinutes)
        const autoRef = useRef(autoMinutes)
        const inputTextRef = useRef(inputText)
        const sessionIdRef = useRef(sessionId)
        const dirtyRef = useRef(false)
        const aliveRef = useRef(true)
        const prevHadDraftRef = useRef(hasDraft)
        const prevPhaseRef = useRef(phase)
        const submittedRef = useRef(false)
        const blockReleaseRef = useRef(null)
        manualRef.current = manualMinutes
        autoRef.current = autoMinutes
        inputTextRef.current = inputText
        sessionIdRef.current = sessionId

        function releaseBlock() {
          const release = blockReleaseRef.current
          blockReleaseRef.current = null
          try {
            if (typeof release === 'function') release()
          } catch {
            /* block release is best-effort on teardown */
          }
        }

        useEffect(() => {
          aliveRef.current = true
          return () => {
            aliveRef.current = false
            releaseBlock()
          }
        }, [])

        // Keep the numeric field in step with automatic recomputation and
        // with successful +/- commits.
        useEffect(() => {
          setInputText(String(effective))
        }, [effective])

        // Recover an unsent manual override after a page/session remount.
        useEffect(() => {
          let cancelled = false
          releaseBlock()
          dirtyRef.current = false
          setManualMinutes(null)
          setBusy(false)
          setError('')
          setInputText(String(autoRef.current))
          if (!sessionId) return () => { cancelled = true }
          requestJson(statePath(sessionId)).then((data) => {
            if (cancelled || dirtyRef.current) return
            const pending = data?.pending
            if (pending && Number.isInteger(pending.minutes)) setManualMinutes(pending.minutes)
          }).catch(() => {
            if (!cancelled && !dirtyRef.current) setError(tt('loadError'))
          })
          return () => { cancelled = true }
        }, [sessionId])

        // A submission clears the draft through a non-plain phase. In that
        // case do not erase the Host's one-shot override: assembly still has
        // to consume it for this turn. Clearing the draft by hand cancels it.
        useEffect(() => {
          const previousPhase = prevPhaseRef.current
          const previousHadDraft = prevHadDraftRef.current
          if (phase !== 'plain' && hasDraft) submittedRef.current = true

          if (previousHadDraft && !hasDraft) {
            const submitted = submittedRef.current || previousPhase !== 'plain' || phase !== 'plain'
            submittedRef.current = false
            if (submitted) {
              if (manualRef.current !== null) {
                setManualMinutes(null)
                setError('')
              }
            } else if (manualRef.current !== null) {
              void setManualValue(null)
            }
          } else if (phase === 'plain' && hasDraft) {
            submittedRef.current = false
          }

          prevHadDraftRef.current = hasDraft
          prevPhaseRef.current = phase
        }, [hasDraft, phase])

        async function setManualValue(next) {
          if (busy) return
          const sid = sessionIdRef.current
          const previous = manualRef.current
          const release = raiseSavingBlock(sid)
          blockReleaseRef.current = release
          dirtyRef.current = true
          setBusy(true)
          setError('')
          setManualMinutes(next)
          setInputText(String(next ?? autoRef.current))
          try {
            await requestJson('api/time-expectation/override', {
              method: 'POST',
              body: { sessionId: sid, minutes: next },
            })
          } catch {
            if (!aliveRef.current || sessionIdRef.current !== sid) return
            setManualMinutes(previous)
            setInputText(String(previous ?? autoRef.current))
            setError(tt('saveError'))
          } finally {
            if (blockReleaseRef.current === release) blockReleaseRef.current = null
            try {
              if (typeof release === 'function') release()
            } catch {
              /* a cleared or replaced composer block is already safe */
            }
            if (aliveRef.current && sessionIdRef.current === sid) setBusy(false)
          }
        }

        function stepBy(delta) {
          if (controlsLocked) return
          const next = Math.min(LIMITS.maxManualMinutes, Math.max(LIMITS.minMinutes, effective + delta))
          if (next === effective) return
          void setManualValue(next === autoMinutes ? null : next)
        }

        function commitInput() {
          if (controlsLocked) {
            setInputText(String(effective))
            return
          }
          const raw = inputTextRef.current.trim()
          if (raw === String(effective)) return
          const parsed = Number(raw)
          if (!Number.isInteger(parsed) || parsed < LIMITS.minMinutes || parsed > LIMITS.maxManualMinutes) {
            setInputText(String(effective))
            setError(tt('invalid'))
            return
          }
          void setManualValue(parsed === autoMinutes ? null : parsed)
        }

        if (!hasDraft) return null

        return h('div', {
          className: 'dsh-time-expectation',
          role: 'group',
          'aria-label': tt('label'),
          'aria-busy': busy || undefined,
          title: tt('title'),
        }, [
          h('style', { key: 'style' }, CSS),
          h('div', { key: 'main', className: 'dsh-time-expectation__main' }, [
            h(ClockIcon, { key: 'icon' }),
            h('span', { key: 'label' }, tt('label')),
            h('button', {
              key: 'minus',
              type: 'button',
              className: 'dsh-time-expectation__button',
              'aria-label': tt('decrease'),
              disabled: controlsLocked || effective <= LIMITS.minMinutes,
              onClick: () => stepBy(-1),
            }, '−'),
            h('input', {
              key: 'input',
              type: 'number',
              className: 'dsh-time-expectation__input',
              inputMode: 'numeric',
              min: LIMITS.minMinutes,
              max: LIMITS.maxManualMinutes,
              step: 1,
              value: inputText,
              'aria-label': tt('input'),
              disabled: controlsLocked,
              onChange: (event) => {
                setInputText(event.target.value)
                if (error) setError('')
              },
              onBlur: commitInput,
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.currentTarget.blur()
                }
              },
            }),
            h('button', {
              key: 'plus',
              type: 'button',
              className: 'dsh-time-expectation__button',
              'aria-label': tt('increase'),
              disabled: controlsLocked || effective >= LIMITS.maxManualMinutes,
              onClick: () => stepBy(1),
            }, '+'),
            h('span', { key: 'unit' }, tt('unit')),
            manualMinutes !== null
              ? h('span', {
                  key: 'manual',
                  className: 'dsh-time-expectation__manual',
                }, tt('manual'))
              : null,
          ]),
          h('span', { key: 'details', className: 'dsh-time-expectation__details' }, [
            h('span', { key: 'dot-1', className: 'dsh-time-expectation__dot', 'aria-hidden': true }, '·'),
            h('span', { key: 'band', className: 'dsh-time-expectation__band' }, tt(`band.${band}`)),
            h('span', { key: 'dot-2', className: 'dsh-time-expectation__dot', 'aria-hidden': true }, '·'),
            h('span', { key: 'basis' }, tt('basedOn', { n: chars })),
          ]),
          manualMinutes !== null
            ? h('button', {
                key: 'reset',
                type: 'button',
                className: 'dsh-time-expectation__link',
                disabled: controlsLocked,
                onClick: () => void setManualValue(null),
              }, tt('reset'))
            : null,
          busy
            ? h('span', { key: 'saving', className: 'dsh-time-expectation__status', role: 'status' }, tt('saving'))
            : null,
          editingDirty && !busy
            ? h('span', { key: 'apply-hint', className: 'dsh-time-expectation__status' }, tt('applyHint'))
            : null,
          error
            ? h('span', { key: 'error', className: 'dsh-time-expectation__error', role: 'alert' }, error)
            : null,
        ])
      }

      function apply(ctx) {
        const slots = ctx?.slots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return

        ctx.effect(() => {
          let off
          try {
            if (ctx.locale && typeof ctx.locale.register === 'function') {
              off = ctx.locale.register(NS, { zh: ZH, en: EN })
            }
            if (ctx.locale && typeof ctx.locale.bind === 'function') {
              const bound = ctx.locale.bind(NS)
              if (typeof bound === 'function') translate = bound
            }
          } catch {
            translate = undefined
          }
          return () => {
            translate = undefined
            try {
              if (typeof off === 'function') off()
            } catch {
              /* ignore late locale cleanup */
            }
          }
        }, 'time-expectation: locale')

        ctx.effect(() => {
          let conversation
          try {
            conversation = typeof ctx.get === 'function' ? ctx.get('conversation') : undefined
          } catch {
            conversation = undefined
          }
          const blocks = conversation?.blocks
          if (blocks && typeof blocks.set === 'function' && typeof blocks.storeFor === 'function') {
            blockAccessor = (sessionId, reason) => {
              const store = blocks.storeFor(sessionId)
              const current = typeof store?.getSnapshot === 'function' ? store.getSnapshot() : undefined
              // Never overwrite another feature's block. Its send path is
              // already gated, so our save can proceed without raising one.
              if (current !== undefined) return null
              blocks.set(sessionId, { reason })
              return () => {
                try {
                  if (store.getSnapshot()?.reason === reason) blocks.set(sessionId, undefined)
                } catch {
                  /* ignore an already-forgotten session block */
                }
              }
            }
          }
          return () => {
            blockAccessor = null
          }
        }, 'time-expectation: save serialization')

        ctx.effect(
          () => slots.inject('conversation.input.right', () => slots.register({
            name: 'conversation.input.right',
            id: 'time-expectation',
            order: 10,
          }, TimeExpectationControl)),
          'time-expectation: composer toolbar control',
        )
      }

      return {
        inject: ['slots', 'locale', 'conversation'],
        apply,
      }
    },
  })
})()
