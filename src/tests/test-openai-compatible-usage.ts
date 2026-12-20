/**
 * Check that an OpenAI-compatible stream requests usage and forwards the
 * final usage-only chunk, including the number of cached prompt tokens.
 * Run: npx tsx src/tests/test-openai-compatible-usage.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { streamText } from 'ai'
import { toAttachedUsage } from '../services/compact/tokens.js'
import { openaiCompatibleStrategy } from '../services/llm/strategies/openai-compatible.js'

const SSE_CHUNKS = [
  {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'qwen',
    choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
  },
  {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'qwen',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  },
  {
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'qwen',
    choices: [],
    usage: {
      prompt_tokens: 1234,
      prompt_tokens_details: { cached_tokens: 1024 },
      completion_tokens: 5,
      total_tokens: 1239,
    },
  },
]

let requestBody: { stream_options?: unknown } | undefined
const server = createServer(async (req, res) => {
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) body += chunk
  requestBody = JSON.parse(body)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const chunk of SSE_CHUNKS)
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  res.end('data: [DONE]\n\n')
})

await new Promise<void>((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
try {
  const { port } = server.address() as AddressInfo
  const provider = openaiCompatibleStrategy.build({
    provider: 'openai-compatible',
    baseURL: `http://127.0.0.1:${port}/v1`,
    apiKey: 'test',
    model: 'qwen',
    thinking: { mode: 'off' },
  })
  const result = streamText({
    model: provider.chatModel('qwen'),
    prompt: 'hi',
  })
  await result.consumeStream()
  const usage = toAttachedUsage(await result.usage)

  assert.deepEqual(requestBody?.stream_options, { include_usage: true })
  assert.equal(usage.inputTokens, 1234)
  assert.equal(usage.cachedInputTokens, 1024)
  assert.equal(usage.outputTokens, 5)
  assert.equal(usage.totalTokens, 1239)
  console.log('[PASS] openai-compatible stream requests and reports usage')
} finally {
  server.close()
}
