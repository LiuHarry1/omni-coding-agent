import { randomBytes } from 'node:crypto'
import sharp from 'sharp'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { generateImage, type ImageGenerationInput } from './service.js'

const config: Parameters<typeof generateImage>[0] = {
  baseURL: 'https://images.example.test/proxy/v1/',
  model: 'test-model',
  apiKey: 'private-key',
  timeout: 5000,
}
const input: ImageGenerationInput = {
  prompt: 'A glass teapot',
  size: '1280x720',
  quality: 'high',
  background: 'transparent',
  references: [],
}
const fields = {
  model: config.model,
  prompt: input.prompt,
  size: input.size,
  quality: input.quality,
  background: input.background,
  n: 1,
  output_format: 'png',
}
const fetchMock = vi.fn<typeof fetch>()
let png: Buffer
let jpeg: Buffer
let webp: Buffer

function image(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: 'blue' } })
}

beforeAll(async () => {
  png = await image(24, 16).png().toBuffer()
  jpeg = await image(10, 20).jpeg().withMetadata({ orientation: 6 }).toBuffer()
  webp = await image(12, 14).webp().toBuffer()
})

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation(async () =>
    Response.json({ data: [{ b64_json: png.toString('base64') }] }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('generateImage', () => {
  it('posts JSON once and returns decoded dimensions and only valid token counts', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        data: [{ b64_json: png.toString('base64'), width: 999 }],
        usage: {
          input_tokens: 0,
          output_tokens: 42,
          total_tokens: -1,
          extra: 'secret',
        },
      }),
    )
    const result = await generateImage(config, input)
    expect(result).toEqual({
      buffer: png,
      width: 24,
      height: 16,
      usage: { input_tokens: 0, output_tokens: 42 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const request = new Request(...fetchMock.mock.calls[0]!)
    expect(request.url).toBe(`${config.baseURL}images/generations`)
    expect(request.method).toBe('POST')
    expect(request.redirect).toBe('error')
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`)
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(await request.json()).toEqual(fields)
  })

  it.each([1, 2])(
    'sends %i ordered PNG reference(s) as multipart',
    async count => {
      const references = [jpeg, webp].slice(0, count)
      const result = await generateImage(
        { ...config, apiKey: undefined },
        { ...input, references },
      )
      expect(result.usage).toBeUndefined()
      const request = new Request(...fetchMock.mock.calls[0]!)
      expect(request.url).toBe(`${config.baseURL}images/edits`)
      expect(request.method).toBe('POST')
      expect(request.redirect).toBe('error')
      expect(request.headers.has('authorization')).toBe(false)
      expect(request.headers.get('content-type')).toMatch(
        /^multipart\/form-data; boundary=/,
      )
      const form = await request.formData()
      const name = count === 1 ? 'image' : 'image[]'
      const files = form.getAll(name) as File[]
      expect(files).toHaveLength(count)
      form.delete(name)
      expect(Object.fromEntries(form)).toEqual({ ...fields, n: '1' })
      for (const [i, file] of files.entries()) {
        expect(file.type).toBe('image/png')
        expect(file.name).toMatch(/\.png$/)
        const metadata = await sharp(
          Buffer.from(await file.arrayBuffer()),
        ).metadata()
        expect(metadata).toMatchObject({
          format: 'png',
          width: i === 0 ? 20 : 12,
          height: i === 0 ? 10 : 14,
        })
        expect(metadata.exif).toBeUndefined()
      }
    },
  )

  it('rejects excessive, unreadable or oversized references before sending', async () => {
    const wide = await image(9000, 1).png().toBuffer()
    for (const references of [
      [png, png, png],
      [Buffer.from('invalid')],
      [wide],
    ]) {
      await expect(
        generateImage(config, { ...input, references }),
      ).rejects.toThrow(/reference/i)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bounds normalized PNG bytes and the complete multipart payload', async () => {
    const raw = { width: 1920, height: 1920, channels: 3 } as const
    const noise = await sharp(randomBytes(raw.width * raw.height * 3), { raw })
      .png({ compressionLevel: 0 })
      .toBuffer()
    await expect(
      generateImage(config, { ...input, references: [noise] }),
    ).rejects.toThrow(/10 MiB/)
    const prompt = '雪'.repeat(7 * 1024 * 1024)
    await expect(
      generateImage(config, { ...input, references: [png], prompt }),
    ).rejects.toThrow(/21 MiB/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects missing data, noncanonical base64, non-PNG, damaged pixels and extreme dimensions', async () => {
    const damaged = Buffer.from(png)
    damaged[damaged.indexOf('IDAT') + 4] ^= 0xff
    const wide = await image(5000, 1).png().toBuffer()
    for (const encoded of [
      undefined,
      `${png.toString('base64')}!`,
      jpeg.toString('base64'),
      png.subarray(0, -12).toString('base64'),
      damaged.toString('base64'),
      wide.toString('base64'),
    ]) {
      fetchMock.mockResolvedValueOnce(
        Response.json({
          data: [{ b64_json: encoded, url: 'https://other.example.test/' }],
        }),
      )
      await expect(generateImage(config, input)).rejects.toThrow(/image/i)
    }
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it.each([true, false])(
    'cancels oversized responses (declared length: %s)',
    async declared => {
      const cancel = vi.fn()
      const chunk = new Uint8Array(1024 * 1024)
      const body = new ReadableStream({
        pull: controller => controller.enqueue(chunk),
        cancel,
      })
      fetchMock.mockResolvedValueOnce(
        new Response(body, {
          headers: declared ? { 'content-length': '100000000' } : {},
        }),
      )
      await expect(generateImage(config, input)).rejects.toThrow(/too large/)
      expect(cancel).toHaveBeenCalledTimes(1)
    },
  )

  it('never retries or exposes provider, parse or transport error text', async () => {
    const secret = `${config.apiKey} ${png.toString('base64')}`
    fetchMock
      .mockResolvedValueOnce(
        new Response(secret, { status: 429, statusText: secret }),
      )
      .mockResolvedValueOnce(new Response(secret))
      .mockRejectedValueOnce(new Error(secret))
    await expect(generateImage(config, input)).rejects.toThrow(
      /^Image request failed \(HTTP 429\)$/,
    )
    for (let i = 0; i < 2; i++) {
      await expect(generateImage(config, input)).rejects.toThrow(
        /^Image request failed or returned invalid data$/,
      )
    }
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('honors cancellation before dispatch and during fetch without leaking the reason', async () => {
    await expect(
      generateImage(config, input, AbortSignal.abort('secret')),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Image generation cancelled',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    const controller = new AbortController()
    fetchMock.mockImplementationOnce(async (_, init) => {
      controller.abort('secret')
      init!.signal!.throwIfAborted()
      return new Response()
    })
    await expect(
      generateImage(config, input, controller.signal),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Image generation cancelled',
    })
    expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true)
  })

  it('keeps the millisecond timeout active while reading the response', async () => {
    fetchMock.mockImplementationOnce(async (_, init) => {
      const signal = init!.signal!
      const body = new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () =>
            controller.error(signal.reason),
          )
        },
      })
      return new Response(body)
    })
    await expect(
      generateImage({ ...config, timeout: 20 }, input),
    ).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
