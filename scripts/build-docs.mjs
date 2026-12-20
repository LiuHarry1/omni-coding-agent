#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
)
const vitepressBin = path.join(
  repoRoot,
  'node_modules',
  'vitepress',
  'bin',
  'vitepress.js',
)

execFileSync(process.execPath, [vitepressBin, 'build', 'docs'], {
  cwd: repoRoot,
  stdio: 'inherit',
})

// VitePress leaves Markdown video links intact without copying the file.
const tutorial = 'readme/assets/brickwing-setup.mp4'
const target = path.join(repoRoot, 'docs/.vitepress/dist', tutorial)
mkdirSync(path.dirname(target), { recursive: true })
copyFileSync(path.join(repoRoot, 'docs', tutorial), target)

console.log('Documentation site built successfully.')
