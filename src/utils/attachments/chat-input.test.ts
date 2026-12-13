import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  registerSessionLocation,
  unregisterSessionLocation,
} from '../../session/paths.js'
import { saveChatAttachment } from '../chat-uploads.js'
import {
  chatCommandText,
  normalizeChatInput,
  projectChatInput,
} from './chat-input.js'
import { buildUserMessage } from '../../core/query/helpers.js'

const agentHome = mkdtempSync(join(tmpdir(), 'ordered-chat-'))
const session = randomUUID()
registerSessionLocation(session, { agentHome, projectKey: 'test' })
afterAll(() => {
  unregisterSessionLocation(session)
  rmSync(agentHome, { recursive: true, force: true })
})

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
const upload = async () => {
  const { url } = await saveChatAttachment(session, png, {
    originalName: 'same.png',
  })
  return { type: 'image' as const, url }
}

describe('ordered /chat input', () => {
  it('preserves leading, adjacent, trailing and same-name images with text and a separate file', async () => {
    const a = await upload()
    const b = await upload()
    expect(a.url).not.toBe(b.url)
    const file = await saveChatAttachment(session, Buffer.from('note'), {
      originalName: 'note.txt',
    })
    const parts = [a, b, { type: 'text', text: 'one\n\ntwo' }, a]
    expect(await normalizeChatInput(parts, session, undefined, [file])).toEqual(
      {
        message: 'one\n\ntwo',
        inputParts: parts,
      },
    )
    expect((await normalizeChatInput([a, b], session)).inputParts).toEqual([
      a,
      b,
    ])
    expect(await normalizeChatInput('legacy', session, [a.url])).toEqual({
      message: 'legacy',
    })
  })

  it('expands only a leading skill command and retains the original draft', async () => {
    const image = await upload()
    const parts = [
      { type: 'text', text: '/review source' },
      image,
      { type: 'text', text: 'after' },
    ]
    const { message, inputParts } = await normalizeChatInput(parts, session)
    expect(chatCommandText(message, inputParts)).toBe('/review source')
    const projected = projectChatInput(message, inputParts, 'Expanded source', [
      image.url,
    ])
    expect(projected.displayParts).toEqual(parts)
    expect(projected.text).toBe('Expanded source\nafter')
    const opening = buildUserMessage(
      projected.text,
      undefined,
      false,
      undefined,
      message,
      projected.inputParts,
    )
    expect(opening.content).toEqual([
      { type: 'text', text: 'Expanded source' },
      { type: 'image', image: image.url, mediaType: 'image/png' },
      { type: 'text', text: 'after' },
    ])
    expect(
      chatCommandText('/review', [image, { type: 'text', text: '/review' }]),
    ).toBe('')
  })

  it('keeps skipped images for display only when the provider lacks vision', async () => {
    const image = await upload()
    const parts = [image, { type: 'text' as const, text: 'caption' }]
    expect(projectChatInput('caption', parts, 'caption', undefined)).toEqual({
      text: 'caption',
      inputParts: [parts[1]],
      displayParts: parts,
    })
  })

  it('rejects broken or ambiguous inputs before creating a run', async () => {
    const a = await upload()
    const bogus = await saveChatAttachment(
      session,
      Buffer.from('wrong bytes'),
      { originalName: 'fake.png' },
    )
    for (const input of [
      [],
      [{}],
      [{ type: 'text', text: ' ' }],
      [{ type: 'image', url: 'blob:abc' }],
      [{ type: 'image', url: bogus.url }],
      [{ type: 'image', url: `/sessions/${session}/uploads/missing.png` }],
      [{ type: 'text', text: 'body', isMeta: true }],
      Array(11).fill(a),
    ]) {
      await expect(normalizeChatInput(input, session)).rejects.toThrow()
    }
    await expect(normalizeChatInput([a], randomUUID())).rejects.toThrow()
    await expect(normalizeChatInput([a], session, [a.url])).rejects.toThrow()
    await expect(normalizeChatInput([a], session, [], [a])).rejects.toThrow()
  })
})
