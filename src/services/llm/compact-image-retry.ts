import { AsyncLocalStorage } from 'node:async_hooks'
import { readImageDimensions } from '../../utils/image/dimensions.js'

// The same provider instance can be serving a main turn and a compact fork.
// Scope repairs to this request, after SDK message merging and tool conversion.
const summary = new AsyncLocalStorage<boolean>()
export function withSummaryMediaRetry<T>(work: () => T): T {
  return summary.run(true, work)
}

type Block = {
  type: string
  text?: string
  role?: string
  content?: Block[]
  output?: Block[]
  source?: { data?: string; file_id?: string; url?: string }
  image_url?: string | { url?: string }
  cache_control?: unknown
}
type Body = { messages?: Block[]; input?: Block[] }
type Slot = {
  carrier: number
  path: string
  inline?: string
  source?: string
  document: boolean
  replace: () => void
}

function slots(body: Body): Slot[] {
  const key = Array.isArray(body.messages) ? 'messages' : 'input'
  const rows = body[key]
  if (!Array.isArray(rows)) return []
  const found: Slot[] = []
  function scan(parts: Block[] | undefined, carrier: number, prefix: string) {
    if (!Array.isArray(parts)) return
    for (const [i, block] of parts.entries()) {
      const path = `${prefix}.${i}`
      if (block.type === 'tool_result') {
        scan(block.content, carrier, `${path}.content`)
        continue
      }
      const document = ['document', 'input_file', 'file'].includes(block.type)
      if (
        !document &&
        !['image', 'input_image', 'image_url'].includes(block.type)
      )
        continue
      const url =
        block.source?.url ??
        (typeof block.image_url === 'string'
          ? block.image_url
          : block.image_url?.url)
      const inline =
        block.source?.data ??
        url?.match(/^data:image\/[^;]+;base64,(.+)$/s)?.[1]
      const source = inline
        ? `data:${inline}`
        : url
          ? `url:${url}`
          : block.source?.file_id
            ? `file:${block.source.file_id}`
            : undefined
      found.push({
        carrier,
        path,
        inline,
        source,
        document,
        replace() {
          parts[i] = {
            type: key === 'input' ? 'input_text' : 'text',
            text: document ? '[document]' : '[image]',
            cache_control: block.cache_control,
          }
        },
      })
    }
  }
  for (const [i, row] of rows.entries()) {
    if (row.role === 'user') scan(row.content, i, `${key}.${i}.content`)
    if (row.type === 'function_call_output')
      scan(row.output, i, `${key}.${i}.output`)
  }
  return found
}

async function longestSide(data: string) {
  try {
    const bytes = Buffer.from(data, 'base64')
    const size =
      readImageDimensions(bytes) ??
      (await (await import('sharp')).default(bytes).metadata())
    return Math.max(size.width ?? 0, size.height ?? 0)
  } catch {
    return 0
  }
}

function normalize(path: string) {
  return path.replace(/\[(\d+)\]/g, '.$1').replace('.tool_result.', '.')
}

class MediaRetry {
  private structured = 0
  private measured = false
  private recent = 0
  private nested = new Map<string, number>()

  async targets(all: Slot[], response: Response): Promise<Slot[]> {
    if (response.status === 413) return all
    const raw = await response.clone().text()
    let message = raw
    let details
    try {
      const error = JSON.parse(raw)?.error
      if (typeof error?.message === 'string') message = error.message
      details = error?.details
    } catch {
      /* Some gateways return plain text. */
    }
    const images = all.filter(s => !s.document)
    if (
      details?.error_code === 'image_dimensions_too_large' &&
      Array.isArray(details.paths) &&
      details.paths.every((p: unknown) => typeof p === 'string') &&
      Number.isFinite(details.max_side_length_pixels) &&
      details.max_side_length_pixels > 0
    ) {
      const paths = new Set(details.paths.map(normalize))
      const matches = images.filter(s => paths.has(s.path))
      if (matches.length && this.structured++ < 2) {
        const sources = new Set(matches.map(s => s.source).filter(Boolean))
        return images.filter(
          s => paths.has(s.path) || (s.source && sources.has(s.source)),
        )
      }
    }
    const limit =
      /image dimensions exceed max allowed size[^:]*:\s*(\d+) pixels/i.exec(
        message,
      )
    if (limit && !this.measured) {
      this.measured = true
      const sizes = new Map<string, number>()
      for (const { inline } of images) {
        if (inline && !sizes.has(inline))
          sizes.set(inline, await longestSide(inline))
      }
      const oversized = images.filter(
        s => s.inline && sizes.get(s.inline)! > Number(limit[1]),
      )
      if (oversized.length) return oversized
    }
    const address =
      /((?:messages|input)\.\d+\.(?:content|output)\.\d+)(\.content\.\d+)?\.(?:image|input_image|image_url)\b/i.exec(
        normalize(message),
      )
    if (address) {
      const parent = address[1]!
      const count = this.nested.get(parent) ?? 0
      const nested = address[2] && count < 3
      const hits = images.filter(s =>
        nested
          ? s.path === parent + address[2]
          : s.path === parent || s.path.startsWith(`${parent}.content.`),
      )
      if (hits.length) {
        if (nested) this.nested.set(parent, count + 1)
        return hits
      }
    } else if (
      !/image dimensions exceed|image exceeds|could not process image|invalid[_ ]image|image[_ ]too[_ ]large/i.test(
        message,
      ) &&
      details?.error_code !== 'image_dimensions_too_large'
    ) {
      return /(?:pdf|document|media) (?:is )?too large/i.test(message)
        ? all
        : []
    }
    const inline = images.filter(s => s.inline)
    if (inline.length && this.recent++ < 3) {
      return inline.filter(s => s.carrier === inline.at(-1)!.carrier)
    }
    return all
  }
}

export const fetchWithSummaryMediaRetry: typeof fetch = async (input, init) => {
  let response = await fetch(input, init)
  if (
    !summary.getStore() ||
    typeof init?.body !== 'string' ||
    ![400, 413, 422].includes(response.status)
  )
    return response
  let body: Body
  try {
    body = JSON.parse(init.body)
  } catch {
    return response
  }
  const retry = new MediaRetry()
  while ([400, 413, 422].includes(response.status) && !init.signal?.aborted) {
    const candidates = slots(body)
    if (!candidates.length) break
    const rejected = await retry.targets(candidates, response)
    if (!rejected.length) break
    for (const slot of rejected) slot.replace()
    await response.body?.cancel()
    response = await fetch(input, { ...init, body: JSON.stringify(body) })
  }
  return response
}
