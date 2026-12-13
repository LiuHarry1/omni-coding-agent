import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { streamText } from 'ai'
import { expect, it, onTestFinished, vi } from 'vitest'
import { buildProvider, type ProviderId } from '../../services/llm/index.js'
import {
  registerSessionLocation,
  unregisterSessionLocation,
} from '../../session/paths.js'
import { saveChatUpload } from '../../utils/chat-uploads.js'
import { buildUserMessage } from '../query/helpers.js'
import type { ChatInputPart } from '../types.js'
import { prepareMessagesForApi } from './prepareMessagesForApi.js'

// Real 1×1 images with different bytes and media types.
const redPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const blueGif =
  'R0lGODlhAQABAIAAAExpcQAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQFAAAAACwAAAAAAQABAAACAkwBADs='

function expectedImage(id: ProviderId, mediaType: string, data: string) {
  const url = `data:${mediaType};base64,${data}`
  switch (id) {
    case 'anthropic':
      return {
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data },
      }
    case 'openai':
      return { type: 'input_image', image_url: url }
    case 'openai-compatible':
      return { type: 'image_url', image_url: { url } }
  }
}

it.each([
  ['anthropic', 'claude-sonnet-4-20250514', 'messages'],
  ['openai', 'gpt-4o', 'responses'],
  ['openai-compatible', 'gpt-4o', 'chat/completions'],
] as const)(
  'preserves interleaved images on %s',
  async (id, model, endpoint) => {
    const session = randomUUID()
    const agentHome = await mkdtemp(join(tmpdir(), 'ordered-images-'))
    onTestFinished(async () => {
      vi.unstubAllGlobals()
      unregisterSessionLocation(session)
      await rm(agentHome, { recursive: true, force: true })
    })
    registerSessionLocation(session, { projectKey: 'test', agentHome })
    const first = await saveChatUpload(
      session,
      Buffer.from(redPng, 'base64'),
      'image/png',
    )
    const second = await saveChatUpload(
      session,
      Buffer.from(blueGif, 'base64'),
      'image/gif',
    )
    const parts: ChatInputPart[] = [
      { type: 'text', text: 'before' },
      { type: 'image', url: first.url },
      { type: 'text', text: 'between' },
      { type: 'image', url: second.url },
      { type: 'text', text: 'after' },
    ]
    // Legacy mirrors must not append the text or images a second time.
    const history = [
      buildUserMessage(
        'beforebetweenafter',
        [first.url, second.url],
        false,
        undefined,
        undefined,
        parts,
      ),
    ]

    const stop = id === 'anthropic' ? '{"type":"message_stop"}' : '[DONE]'
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(`data: ${stop}\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const baseURL = 'https://model.invalid/v1'
    const provider = buildProvider({
      provider: id,
      baseURL,
      model,
      apiKey: 'test',
      thinking: { mode: 'off' },
    })
    const messages = prepareMessagesForApi(history, provider)
    expect(history[0].content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'image', image: first.url, mediaType: 'image/png' },
      { type: 'text', text: 'between' },
      { type: 'image', image: second.url, mediaType: 'image/gif' },
      { type: 'text', text: 'after' },
    ])

    await streamText({
      model: provider.chatModel(model),
      messages,
      maxRetries: 0,
      ...provider.streamTextExtras(),
    }).text

    expect(fetchMock).toHaveBeenCalledOnce()
    const request = new Request(...fetchMock.mock.calls[0])
    expect(request.url).toBe(`${baseURL}/${endpoint}`)
    expect(request.method).toBe('POST')
    const body = await request.text()
    const textType = id === 'openai' ? 'input_text' : 'text'
    expect(JSON.parse(body)[id === 'openai' ? 'input' : 'messages']).toEqual([
      {
        role: 'user',
        content: [
          { type: textType, text: 'before' },
          expectedImage(id, 'image/png', redPng),
          { type: textType, text: 'between' },
          expectedImage(id, 'image/gif', blueGif),
          { type: textType, text: 'after' },
        ],
      },
    ])
    for (const data of [redPng, blueGif]) {
      expect(body.split(data).length - 1).toBe(1)
    }

    // Replay a historical turn after one attachment has disappeared.
    await rm(first.absPath)
    await streamText({
      model: provider.chatModel(model),
      messages: prepareMessagesForApi(history, provider),
      maxRetries: 0,
      ...provider.streamTextExtras(),
    }).text
    const replay = await new Request(...fetchMock.mock.calls[1]).text()
    expect(replay).not.toContain(first.url)
    expect(
      JSON.parse(replay)[id === 'openai' ? 'input' : 'messages'][0].content,
    ).toEqual([
      { type: textType, text: 'before' },
      { type: textType, text: '[Image attachment unavailable]' },
      { type: textType, text: 'between' },
      expectedImage(id, 'image/gif', blueGif),
      { type: textType, text: 'after' },
    ])
    expect(history[0].content[1]).toMatchObject({
      type: 'image',
      image: first.url,
    })
  },
)
