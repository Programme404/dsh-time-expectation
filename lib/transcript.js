function textFromContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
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
    return {
      seq: event.seq,
      id: message.id,
      text: textFromContent(message.content),
    }
  }
  return null
}
