/**
 * Visible-conversation extraction and chunking.
 *
 * Only user and assistant visible text is included. System prompts, assistant
 * reasoning, tool calls, tool results and injected user-role context are
 * deliberately excluded.
 */

/** Concatenate the text blocks of a message content array. */
export function textFromContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Extract visible conversation turns from Session events.
 *
 * @param {readonly any[]} events
 * @returns {{ seq: number | undefined, role: 'user' | 'assistant', text: string }[]}
 */
export function extractVisibleMessages(events) {
  const out = []
  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'user/message') {
      const message = event.data
      if (!message || message.source?.kind !== 'user') continue
      const text = textFromContent(message.content)
      if (text.length > 0) out.push({ seq: event.seq, role: 'user', text })
    } else if (event.type === 'assistant/message') {
      const message = event.data?.message
      if (!message) continue
      const text = textFromContent(message.content)
      if (text.length > 0) out.push({ seq: event.seq, role: 'assistant', text })
    }
  }
  return out
}

const ROLE_LABEL = { user: '用户', assistant: '助手' }

/** Render visible messages as a plain-text transcript. */
export function messagesToTranscript(messages) {
  return messages
    .map((message) => `[${ROLE_LABEL[message.role] ?? message.role}]\n${message.text}`)
    .join('\n\n')
}

/**
 * Split messages into chunks of at most `maxChars` characters (roughly),
 * splitting a single oversized message into continuation segments.
 *
 * @param {{ seq?: number, role: string, text: string }[]} messages
 * @param {number} maxChars
 * @returns {{ seq?: number, role: string, text: string }[][]}
 */
export function chunkMessages(messages, maxChars) {
  const limit = Math.max(200, Number.isFinite(maxChars) ? Math.floor(maxChars) : 8000)
  const chunks = []
  let current = []
  let size = 0

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current)
      current = []
      size = 0
    }
  }
  const push = (message) => {
    const cost = message.text.length + 64
    if (current.length > 0 && size + cost > limit) flush()
    current.push(message)
    size += cost
  }

  for (const message of messages) {
    const text = String(message.text ?? '')
    if (text.length + 64 <= limit) {
      push({ ...message, text })
      continue
    }
    flush()
    const pieceSize = Math.max(100, limit - 96)
    let offset = 0
    let part = 1
    while (offset < text.length) {
      const slice = text.slice(offset, offset + pieceSize)
      push({ ...message, text: part === 1 ? slice : `（续 ${part}）\n${slice}` })
      flush()
      offset += pieceSize
      part += 1
    }
  }
  flush()
  return chunks
}

/** Best-effort short title when the model does not provide one. */
export function deriveFallbackTitle(messages) {
  const firstUser = messages.find((message) => message.role === 'user')
  const source = (firstUser?.text ?? messages[0]?.text ?? '').replace(/\s+/g, ' ').trim()
  if (source.length === 0) return '未命名复盘'
  return source.length > 24 ? `${source.slice(0, 24)}…` : source
}
