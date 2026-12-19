import type { ServerResponse } from 'http'
import type { SSETransport } from '../core/types.js'
import { protocolEventName } from '../core/protocol-sink.js'

export function createSSETransport(
  res: ServerResponse,
  extraHeaders: Record<string, string> = {},
): SSETransport {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Agent-Protocol': '1',
    ...extraHeaders,
  })

  return {
    emit(msg) {
      if (res.writableEnded) return
      res.write(
        `event: ${protocolEventName(msg)}\ndata: ${JSON.stringify(msg)}\n\n`,
      )
    },
    end() {
      if (!res.writableEnded) res.end()
    },
  }
}
