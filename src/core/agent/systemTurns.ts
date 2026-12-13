import type { SystemModelMessage } from 'ai'
import type { IProvider } from '../../services/llm/types.js'
import type { RoleMessage, TextPart, UserContentPart } from '../types.js'

// Only the attachment renderer can mark a request-local block. Neither a
// reminder tag nor a JSON field on a user message grants the system role.
const source = Symbol('turn context')
const order = { skills: 0, hook: 1, date: 2, memory: 3 }
type Source = keyof typeof order
type TurnBlock = TextPart & { [source]: Source }

export function turnBlock(kind: Source, text: string): TurnBlock {
  return { type: 'text', text, [source]: kind }
}

export function isTurnBlock(part: UserContentPart): part is TurnBlock {
  return source in part
}

export type RequestMessage = RoleMessage | SystemModelMessage

/** Split after pairing: the SDK encodes adjacent tool and user rows as one user turn. */
export function splitSystemTurns(
  messages: RoleMessage[],
  context: NonNullable<IProvider['systemTurns']>,
): RequestMessage[] {
  const out: RequestMessage[] = []
  let opening = true
  let parts: TurnBlock[] = []
  function flush() {
    const last = out.at(-1)
    if (!parts.length && last?.role !== 'user' && last?.role !== 'tool') return
    if (opening) parts.push(turnBlock('date', context.date))
    if (!parts.length) return
    const text = parts
      .sort((a, b) => order[a[source]] - order[b[source]])
      .map(part => part.text)
    if (opening) text.unshift(context.environment)
    out.push({ role: 'system', content: text.join('\n\n') })
    opening = false
    parts = []
  }
  for (const message of messages) {
    if (message.role === 'assistant') flush()
    if (message.role !== 'user' || !Array.isArray(message.content)) {
      out.push(message)
      continue
    }
    const kept = message.content.filter(part => {
      if (!isTurnBlock(part)) return true
      parts.push(part)
      return false
    })
    if (kept.length) out.push({ ...message, content: kept })
  }
  flush()
  return out
}
