function textFromContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function truncateText(text, limit) {
  const chars = Array.from(text)
  return chars.length <= limit ? text : `${chars.slice(0, limit).join('')}…`
}

/**
 * The last direct human prompt in a pre-step batch. Claimed messages are not
 * committed to the Session yet, which is why the Host must capture them from
 * the agent/pre-step decision instead of scanning the Session log.
 */
export function humanPromptFromMessages(messages) {
  if (!Array.isArray(messages)) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user' || message?.source?.kind !== 'user') continue
    const id = typeof message.id === 'string' ? message.id : null
    return { id, key: id, text: textFromContent(message.content) }
  }
  return null
}

/**
 * Find the latest direct human prompt in a Session. Injections, goal turns,
 * retries, assistant messages, and tool results are intentionally ignored.
 */
export function latestHumanPrompt(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return null
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const message = event.data
    if (message?.role !== 'user' || message?.source?.kind !== 'user') continue
    const id = typeof message.id === 'string' ? message.id : null
    return {
      seq: event.seq,
      id,
      key: id ?? `@seq:${event.seq}`,
      text: textFromContent(message.content),
    }
  }
  return null
}

/**
 * A short recent dialogue excerpt used only to understand references in the
 * current prompt. Tool traffic, runtime-context snapshots, and synthetic
 * messages are deliberately omitted to keep the auxiliary call small.
 */
export function recentConversationContext(session, currentMessageId = null, maxMessages = 3, maxCharsPerMessage = 300) {
  if (!session || typeof session.snapshotEvents !== 'function') return ''
  const events = session.snapshotEvents()
  const lines = []
  for (let index = events.length - 1; index >= 0 && lines.length < maxMessages; index -= 1) {
    const event = events[index]
    let role
    let text
    if (event?.type === 'user/message' && event.data?.role === 'user' && event.data?.source?.kind === 'user') {
      if (currentMessageId !== null && event.data.id === currentMessageId) continue
      role = '用户'
      text = textFromContent(event.data.content)
    } else if (event?.type === 'assistant/message' && event.data?.message?.role === 'assistant') {
      role = '助手'
      text = textFromContent(event.data.message.content)
    } else {
      continue
    }
    const trimmed = text.trim()
    if (trimmed === '') continue
    lines.push(`${role}：${truncateText(trimmed, maxCharsPerMessage)}`)
  }
  return lines.reverse().join('\n\n')
}
