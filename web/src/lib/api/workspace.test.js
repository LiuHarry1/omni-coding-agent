import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAuthenticatedResourceBlobUrl } from './workspace.js'

afterEach(() => vi.unstubAllGlobals())

describe('workspace preview URLs', () => {
  it('uses an opaque data URL for SVG, including MIME parameters', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(svg, {
          headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' },
        }),
    )
    vi.stubGlobal(
      'FileReader',
      class {
        async readAsDataURL(blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer())
          this.result = `data:${blob.type};base64,${btoa(String.fromCharCode(...bytes))}`
          this.onload()
        }
      },
    )
    const url = await fetchAuthenticatedResourceBlobUrl(
      '/workspace/preview?path=a.svg',
    )
    expect(url).toMatch(/^data:image\/svg\+xml;/)
    expect(atob(url.split(',')[1])).toBe(svg)
  })

  it('keeps object URLs for raster images', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(new Blob([], { type: 'image/png' })),
    )
    const url = await fetchAuthenticatedResourceBlobUrl(
      '/workspace/preview?path=a.png',
    )
    expect(url).toMatch(/^blob:/)
    URL.revokeObjectURL(url)
  })

  it('includes the server explanation for a rejected preview', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: 'Unsupported format' }, { status: 400 }),
    )
    await expect(
      fetchAuthenticatedResourceBlobUrl('/workspace/preview?path=a.txt'),
    ).rejects.toMatchObject({
      status: 400,
      message: 'HTTP 400: Unsupported format',
    })
  })
})
