import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  openFolderLabel,
  openProjectFolder,
  unavailableFolders,
} from '../web/src/lib/project-folders.js'
import { projectFolderPath } from './project-folders.mjs'

test('only real directories can be handed to the file manager', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-folders-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'project.asar')
  await fs.writeFile(file, '')
  assert.equal(
    await projectFolderPath(root, fs),
    (await fs.realpath(root)) + path.sep,
  )
  for (const value of [null, '.', 'file:///tmp', file, path.join(root, 'gone')])
    await assert.rejects(projectFolderPath(value, fs))
  if (process.platform !== 'win32') {
    const link = path.join(root, 'link')
    await fs.symlink(file, link)
    await assert.rejects(projectFolderPath(link, fs), /Not a project folder/)
  }
})

test('opening a folder has no browser fallback', async () => {
  assert.equal(openFolderLabel, null)
  await assert.rejects(openProjectFolder('/tmp'), /desktop app/)
})

test('only definite local stat failures and non-directories are unavailable', async t => {
  const responses = new Map([
    ['/dir', Response.json({ type: 'dir' })],
    ['/file', Response.json({ type: 'file' })],
    ['/pipe', Response.json({ type: 'other' })],
    ['/missing #&?', Response.json({ code: 'ENOENT' }, { status: 404 })],
    ['C:\\file\\child', Response.json({ code: 'ENOTDIR' }, { status: 404 })],
    [
      '/hidden',
      Response.json({ error: 'Environment not found' }, { status: 404 }),
    ],
    ['/denied', Response.json({ code: 'EACCES' }, { status: 403 })],
    ['/unknown', Response.json({})],
    ['/offline', null],
  ])
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    const { searchParams } = new URL(url, 'http://localhost')
    const response = responses.get(searchParams.get('path'))
    if (!response) throw new Error('offline')
    return response
  })
  const missing = await unavailableFolders([...responses.keys(), '/dir', ''])
  assert.deepEqual(
    missing,
    new Set(['/file', '/pipe', '/missing #&?', 'C:\\file\\child']),
  )
  assert.equal(fetch.mock.callCount(), responses.size)
  for (const {
    arguments: [url],
  } of fetch.mock.calls)
    assert.match(url, /^\/environments\/fs\/stat\?environmentId=local&path=/)
})
