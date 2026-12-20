import { crc32 } from 'node:zlib'
import type { ImageGenerationConfig } from './settings.js'

export interface ImageGenerationInput {
  prompt: string
  size: '1024x1024' | '1280x720' | '1536x1024'
  quality: 'low' | 'medium' | 'high'
  background: 'transparent' | 'opaque'
  references: Buffer[]
}

interface ImageGenerationUsage {
  input_tokens?: number
  output_tokens?: number
  total_tokens?: number
}

interface ImageGenerationResult {
  buffer: Buffer
  width: number
  height: number
  usage?: ImageGenerationUsage
}

type Sharp = typeof import('sharp')

const MiB = 1024 * 1024
const MAX_PNG_BYTES = 10 * MiB
const MAX_MULTIPART_BYTES = 21 * MiB
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_PNG_BYTES / 3)
const MAX_RESPONSE_BYTES = MAX_BASE64_LENGTH + MiB
const MAX_REFERENCE_SIDE = 8192
const MAX_OUTPUT_SIDE = 4096
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

// Only locally authored errors may cross the provider boundary. Fetch errors,
// JSON parse errors and provider messages can all contain request/response data.
class ImageGenerationError extends Error {}

async function referencePng(sharp: Sharp, buffer: Buffer): Promise<Buffer> {
  try {
    const image = sharp(buffer, { limitInputPixels: 32 * 1024 * 1024 })
    const { format, width, height } = await image.metadata()
    if (
      !width ||
      !height ||
      width > MAX_REFERENCE_SIDE ||
      height > MAX_REFERENCE_SIDE ||
      !format ||
      !['png', 'jpeg', 'webp', 'gif', 'tiff', 'heif'].includes(format)
    ) {
      throw new ImageGenerationError(
        'Unsupported reference image or dimensions',
      )
    }
    // Apply EXIF orientation before stripping metadata, including for PNGs.
    return await image.rotate().png().toBuffer()
  } catch (error) {
    if (error instanceof ImageGenerationError) throw error
    throw new ImageGenerationError('Invalid or oversized reference image')
  }
}

async function editBody(
  sharp: Sharp,
  fields: Record<string, string | number>,
  references: Buffer[],
  signal: AbortSignal,
): Promise<FormData> {
  const form = new FormData()
  // At most nine parts with fixed names and short filenames. Reserve more
  // than their headers, boundaries and CRLFs; FormData also normalizes newlines.
  let remaining = MAX_MULTIPART_BYTES - 4096
  function accountFor(bytes: number) {
    remaining -= bytes
    if (remaining < 0) {
      throw new ImageGenerationError('Image edit request exceeds 21 MiB')
    }
  }
  for (const [key, value] of Object.entries(fields)) {
    const text = String(value)
    accountFor(Buffer.byteLength(text.replace(/\r\n?|\n/g, '\r\n')))
    form.append(key, text)
  }
  const field = references.length === 1 ? 'image' : 'image[]'
  for (const [i, reference] of references.entries()) {
    signal.throwIfAborted()
    const png = await referencePng(sharp, reference)
    if (png.length > MAX_PNG_BYTES) {
      throw new ImageGenerationError('Reference PNG exceeds 10 MiB')
    }
    accountFor(png.length)
    const file = new Blob([new Uint8Array(png)], { type: 'image/png' })
    form.append(field, file, `reference-${i + 1}.png`)
  }
  return form
}

async function readResponse(response: Response): Promise<string> {
  if (!response.ok) {
    await response.body?.cancel()
    throw new ImageGenerationError(
      `Image request failed (HTTP ${response.status})`,
    )
  }
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw new ImageGenerationError('Image response is too large')
  }
  if (!response.body) throw new ImageGenerationError('Empty image response')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new ImageGenerationError('Image response is too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function tokenUsage(value: unknown): ImageGenerationUsage | undefined {
  if (!value || typeof value !== 'object') return
  const usage: ImageGenerationUsage = {}
  for (const key of [
    'input_tokens',
    'output_tokens',
    'total_tokens',
  ] as const) {
    const count = (value as ImageGenerationUsage)[key]
    if (
      typeof count === 'number' &&
      Number.isSafeInteger(count) &&
      count >= 0
    ) {
      usage[key] = count
    }
  }
  return Object.keys(usage).length ? usage : undefined
}

// Some sharp builds recover damaged IDAT chunks without reporting a warning.
// Check each chunk's type + payload checksum and require a final, empty IEND.
function hasIntactPngChunks(buffer: Buffer): boolean {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false
  let offset = 8
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const end = offset + 8 + length
    if (end + 4 > buffer.length) return false
    const chunk = buffer.subarray(offset + 4, end)
    if (crc32(chunk) !== buffer.readUInt32BE(end)) return false
    if (chunk.toString('latin1', 0, 4) === 'IEND') {
      return length === 0 && end + 4 === buffer.length
    }
    offset = end + 4
  }
  return false
}

async function decodeImage(
  sharp: Sharp,
  text: string,
): Promise<ImageGenerationResult> {
  const payload = JSON.parse(text)
  const encoded = Array.isArray(payload?.data) && payload.data[0]?.b64_json
  if (
    typeof encoded !== 'string' ||
    !encoded ||
    encoded.length > MAX_BASE64_LENGTH
  ) {
    throw new ImageGenerationError('Missing or oversized image b64_json')
  }
  // Buffer.from silently skips non-base64 characters. Require canonical data
  // and a complete PNG, then decode pixels rather than trusting the header.
  const buffer = Buffer.from(encoded, 'base64')
  if (
    buffer.length < 45 ||
    buffer.length > MAX_PNG_BYTES ||
    buffer.toString('base64') !== encoded ||
    !hasIntactPngChunks(buffer)
  ) {
    throw new ImageGenerationError('Invalid base64 PNG in image response')
  }
  if (
    buffer.readUInt32BE(16) > MAX_OUTPUT_SIDE ||
    buffer.readUInt32BE(20) > MAX_OUTPUT_SIDE
  ) {
    throw new ImageGenerationError('Generated image dimensions are too large')
  }
  const { info } = await sharp(buffer, {
    limitInputPixels: MAX_OUTPUT_SIDE ** 2,
  })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const { width, height } = info
  const usage = tokenUsage(payload.usage)
  return { buffer, width, height, ...(usage && { usage }) }
}

export async function generateImage(
  config: Pick<
    ImageGenerationConfig,
    'baseURL' | 'apiKey' | 'model' | 'timeout'
  >,
  input: ImageGenerationInput,
  signal?: AbortSignal,
): Promise<ImageGenerationResult> {
  if (input.references.length > 2) {
    throw new ImageGenerationError('At most two reference images are supported')
  }
  const timeout = AbortSignal.timeout(config.timeout)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    requestSignal.throwIfAborted()
    // Verify the optional native codec is available before a billable call.
    const { default: sharp } = await import('sharp')
    const { prompt, size, quality, background, references } = input
    const fields = {
      model: config.model,
      prompt,
      size,
      quality,
      background,
      n: 1,
      output_format: 'png',
    }
    const url = new URL(config.baseURL)
    const action = references.length ? 'edits' : 'generations'
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/images/${action}`
    const headers = new Headers()
    if (config.apiKey) headers.set('Authorization', `Bearer ${config.apiKey}`)
    if (!references.length) headers.set('Content-Type', 'application/json')
    const body = references.length
      ? await editBody(sharp, fields, references, requestSignal)
      : JSON.stringify(fields)

    requestSignal.throwIfAborted()
    const response = await fetch(url.href, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: requestSignal,
    })
    const result = await decodeImage(sharp, await readResponse(response))
    requestSignal.throwIfAborted()
    return result
  } catch (error) {
    if (signal?.aborted) {
      throw new DOMException('Image generation cancelled', 'AbortError')
    }
    if (timeout.aborted) {
      throw new DOMException('Image generation timed out', 'TimeoutError')
    }
    if (error instanceof ImageGenerationError) throw error
    throw new ImageGenerationError(
      'Image request failed or returned invalid data',
    )
  }
}
