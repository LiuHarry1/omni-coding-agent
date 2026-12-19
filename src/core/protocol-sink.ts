import type { OutgoingMessage } from '../../protocol/src/wire.js'

export interface ProtocolSink {
  emit(msg: OutgoingMessage): void
}

/** Control messages always use their outer type, even when subtyped. */
export function protocolEventName(msg: OutgoingMessage): string {
  if (msg.type === 'control_request' || msg.type === 'control_response') {
    return msg.type
  }
  return 'subtype' in msg && typeof msg.subtype === 'string'
    ? `${msg.type}.${msg.subtype}`
    : msg.type
}
