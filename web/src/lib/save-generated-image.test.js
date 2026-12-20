import { beforeEach, expect, it, vi } from 'vitest'
import { saveGeneratedImage } from './save-generated-image.js'

const mocks = vi.hoisted(() => ({
  getState: vi.fn(),
  fetchJSON: vi.fn(),
  fetchImageBlob: vi.fn(),
  uploadFiles: vi.fn(),
}))
vi.mock('./api/_http.js', () => ({ fetchJSON: mocks.fetchJSON }))
vi.mock('../hooks/useAuthedImage.js', () => ({
  fetchImageBlob: mocks.fetchImageBlob,
}))
vi.mock('./environment-fs.js', () => ({
  createEnvironmentFsClient: () => ({ uploadFiles: mocks.uploadFiles }),
}))
vi.mock('../stores/workspace-context-store.js', () => ({
  useWorkspaceContextStore: { getState: mocks.getState },
  sameWorkspaceHandle: (a, b) =>
    a?.environmentId === b?.environmentId && a?.cwd === b?.cwd,
}))

const workspace = { environmentId: 'cloud:one', cwd: '/app' }
const image = { url: '/sessions/s/uploads/original.png', filename: 'wing.png' }
const signal = new AbortController().signal

beforeEach(() => {
  vi.resetAllMocks()
  mocks.getState.mockReturnValue({ handle: workspace })
  mocks.fetchJSON.mockResolvedValue({ workspace })
  mocks.fetchImageBlob.mockResolvedValue(
    new Blob(['original'], { type: 'image/png' }),
  )
  mocks.uploadFiles.mockResolvedValue({
    uploaded: [{ path: '/app/wing-1.png' }],
  })
})

it('saves the original in the bound workspace and reports the actual collision-safe path', async () => {
  expect(await saveGeneratedImage(image, 's', signal)).toBe('/app/wing-1.png')
  expect(mocks.fetchImageBlob).toHaveBeenCalledWith(image.url, signal)
  const [dir, [file]] = mocks.uploadFiles.mock.calls[0]
  expect(dir).toBe('/app')
  expect(file.name).toBe('wing.png')
  expect(await file.text()).toBe('original')
})

it('does not upload after a session or project switch', async () => {
  await expect(saveGeneratedImage(image, 'other', signal)).rejects.toThrow()
  mocks.getState.mockReturnValueOnce({ handle: workspace })
  mocks.getState.mockReturnValue({
    handle: { ...workspace, environmentId: 'cloud:two' },
  })
  await expect(saveGeneratedImage(image, 's', signal)).rejects.toThrow(
    'Project changed',
  )
  expect(mocks.uploadFiles).not.toHaveBeenCalled()
})
