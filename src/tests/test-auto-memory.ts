/**
 * Unit tests for auto-memory (paths, scan, inject, skip-if-wrote, throttle).
 * Run: npx tsx src/tests/test-auto-memory.ts
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { createAttachmentMessage } from '../core/message-factory.js'
import type { Message, ToolContext } from '../core/types.js'
import { getQueuedCommandAttachments } from '../utils/attachments/queued-commands.js'
import type { QueuedCommand } from '../utils/messageQueueManager.js'
import {
  buildAutoMemorySystemAppend,
  clearAllAutoMemoryState,
  ensureAutoMemDir,
  ensureIndexEntry,
  extractAutoMemories,
  getAutoMemoryState,
  getAutoMemPath,
  getSuccessfulMemoryWritePathsSince,
  isAutoMemPath,
  parseJsonFromModelText,
  repairMemoryFrontmatterFiles,
  rebuildIndex,
  resetAutoMemoryState,
  sanitizePath,
  scanMemoryFiles,
  shouldExtractAutoMemory,
  truncateEntrypointContent,
  verifyAndRepairIndex,
} from '../services/auto-memory/index.js'
import { definition as writeFileDefinition } from '../tools/FileWriteTool/FileWriteTool.js'
import {
  ensureMessageUuid,
  getMessageUuid,
} from '../services/session-memory/messageUuid.js'
import {
  assertAccessible,
  createFilesystemPermissionContext,
} from '../utils/permissions/filesystem.js'
import { checkWritePermission } from '../utils/permissions/filesystem.js'
import {
  buildExtractAutoMemoryPrompt,
  loadAutoMemoryPrompt,
} from '../services/auto-memory/prompts.js'
import {
  DEFAULTS,
  resolveAutoMemoryConfig,
  resolveSettings,
  resetSettingsCache,
} from '../utils/settings/manager.js'

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`[FAIL] ${msg}`)
    process.exit(1)
  }
  console.log(`[PASS] ${msg}`)
}

{
  const guide = loadAutoMemoryPrompt('/tmp/memory')
  const extract = buildExtractAutoMemoryPrompt({
    newMessageCount: 4,
    existingMemories: '',
    memoryDir: '/tmp/memory',
  })
  assert(
    extract.includes('identifiers, codes, and literal values verbatim'),
    'explicit memory requests preserve exact identifiers',
  )
  assert(
    guide.includes('identifiers, codes, and literal values verbatim'),
    'coding load guide preserves exact identifiers',
  )

  const externalGuide = loadAutoMemoryPrompt('/tmp/memory', true, 'external')
  const externalExtract = buildExtractAutoMemoryPrompt({
    newMessageCount: 4,
    existingMemories: '',
    memoryDir: '/tmp/memory',
    vocabulary: 'external',
  })
  assert(
    !externalExtract.includes(
      'identifiers, codes, and literal values verbatim',
    ),
    'external extract does not preserve identifiers verbatim',
  )
  assert(
    !externalGuide.includes('identifiers, codes, and literal values verbatim'),
    'external load guide does not preserve identifiers verbatim',
  )
  assert(
    externalExtract.includes('Do not persist this-visit observed values'),
    'external extract forbids writing observed values',
  )
  assert(
    externalGuide.includes('Do not persist this-visit observed values'),
    'external load guide forbids writing observed values',
  )
  assert(
    externalExtract.includes(
      'already has the same control sequence, do not write the file',
    ),
    'external extract skips rewrite when the playbook path is unchanged',
  )
  assert(
    externalExtract.includes('leave the file unchanged'),
    'external extract when_to_save leaves playbook unchanged',
  )
}

function assistantWrite(filePath: string, toolCallId = randomUUID()): Message {
  return ensureMessageUuid({
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId,
        toolName: 'Write',
        input: { file_path: filePath, content: 'x' },
      },
    ],
  })
}

function writeResult(toolCallId: string, isError = false): Message {
  return ensureMessageUuid({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId,
        toolName: 'Write',
        output: {
          type: 'text',
          value: isError ? 'Error: write denied' : 'File written',
        },
        ...(isError ? { isError: true } : {}),
      },
    ],
  })
}

// ── sanitizePath ─────────────────────────────────
{
  assert(sanitizePath('/foo/bar') === '-foo-bar', 'sanitize path slashes')
  assert(
    sanitizePath('a'.repeat(250)).length <= 220,
    'sanitize truncates long paths',
  )
}

// ── paths + scan + index ─────────────────────────
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-'))
  ensureAutoMemDir(mem)
  const topic = path.join(mem, 'prefer-concise.md')
  fs.writeFileSync(
    topic,
    [
      '---',
      'name: Prefer concise',
      'description: Short replies: direct',
      'type: feedback',
      '---',
      '',
      'Be brief.',
      '',
    ].join('\n'),
    'utf-8',
  )
  const files = scanMemoryFiles(mem)
  assert(files.length === 1, 'scan finds topic file')
  assert(files[0]!.type === 'feedback', 'parses type frontmatter')
  assert(
    files[0]!.description === 'Short replies: direct',
    'YAML fallback preserves an unquoted colon in a model-written value',
  )

  const unrelated = path.join(mem, 'unrelated.md')
  fs.writeFileSync(
    unrelated,
    '---\nname: Unrelated\ndescription: untouched\n type: user\n---\n\nBody\n',
    'utf-8',
  )
  fs.writeFileSync(
    topic,
    fs
      .readFileSync(topic, 'utf-8')
      .replace('type: feedback', ' type: feedback'),
    'utf-8',
  )
  assert(
    scanMemoryFiles(mem)[0]!.type === undefined,
    'YAML scan rejects partially indented frontmatter',
  )
  const repaired = repairMemoryFrontmatterFiles(mem, [topic])
  assert(
    repaired.repaired === 1 && repaired.invalid === 0,
    'repairs only the specified written memory file',
  )
  assert(
    scanMemoryFiles(mem).find(f => f.absPath === topic)!.type === 'feedback',
    'repaired frontmatter restores memory type',
  )
  assert(
    fs.readFileSync(topic, 'utf-8').includes('"Short replies: direct"'),
    'repair canonicalizes problematic YAML values',
  )
  assert(
    fs.readFileSync(unrelated, 'utf-8').includes(' type: user'),
    'targeted repair leaves unrelated memory files untouched',
  )
  const invalid = path.join(mem, 'invalid.md')
  const invalidRaw =
    '---\nname: Missing type\ndescription: no type\n---\n\nBody\n'
  fs.writeFileSync(invalid, invalidRaw, 'utf-8')
  const invalidResult = repairMemoryFrontmatterFiles(mem, [invalid])
  assert(
    invalidResult.repaired === 0 && invalidResult.invalid === 1,
    'does not infer missing required frontmatter fields',
  )
  assert(
    fs.readFileSync(invalid, 'utf-8') === invalidRaw,
    'invalid memory content remains unchanged',
  )

  rebuildIndex(mem)
  const entry = fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf-8')
  assert(entry.includes('prefer-concise.md'), 'rebuildIndex writes pointer')

  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '', 'utf-8')
  const topicCount = scanMemoryFiles(mem).length
  const v = verifyAndRepairIndex(mem)
  assert(
    v.repaired === topicCount,
    'verifyAndRepairIndex repairs every missing entry',
  )
  assert(
    fs
      .readFileSync(path.join(mem, 'MEMORY.md'), 'utf-8')
      .includes('prefer-concise'),
    'repaired index has title',
  )

  ensureIndexEntry(mem, 'prefer-concise.md', 'Prefer concise')
  assert(
    ensureIndexEntry(mem, 'prefer-concise.md', 'Prefer concise') === false,
    'ensureIndexEntry is idempotent',
  )

  fs.rmSync(mem, { recursive: true, force: true })
}

// ── truncate ─────────────────────────────────────
{
  const lines = Array.from({ length: 250 }, (_, i) => `- item ${i}`)
  const { content, truncated } = truncateEntrypointContent(lines.join('\n'))
  assert(truncated, 'truncates long index')
  assert(content.includes('truncated'), 'adds truncation marker')
}

// ── inject empty vs non-empty ────────────────────
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-inj-'))
  ensureAutoMemDir(mem)

  const enabledCfg = resolveAutoMemoryConfig({
    ...DEFAULTS,
    autoMemoryEnabled: true,
    autoMemoryDirectory: mem,
  })
  const emptyAppend = buildAutoMemorySystemAppend({
    cwd: process.cwd(),
    config: enabledCfg,
  })
  assert(emptyAppend.includes('# auto memory'), 'enabled injects guide')
  assert(
    !emptyAppend.includes('## Auto memory index'),
    'prefetch mode never injects MEMORY.md index',
  )
  assert(
    emptyAppend.includes('system-reminder'),
    'skipIndex guide mentions system-reminder recall',
  )

  fs.writeFileSync(
    path.join(mem, 'MEMORY.md'),
    '- [Prefer concise](prefer-concise.md) — short\n',
    'utf-8',
  )
  const withIndex = buildAutoMemorySystemAppend({
    cwd: process.cwd(),
    config: enabledCfg,
  })
  assert(
    !withIndex.includes('## Auto memory index'),
    'non-empty MEMORY.md still not injected',
  )
  assert(
    !withIndex.includes('prefer-concise.md'),
    'index body not in system append',
  )

  const legacyIndexAppend = buildAutoMemorySystemAppend({
    cwd: process.cwd(),
    config: {
      ...enabledCfg,
      prefetchEnabled: false,
    },
  })
  assert(
    legacyIndexAppend.includes('## Auto memory index'),
    'prefetch-disabled mode injects memory index',
  )
  assert(
    legacyIndexAppend.includes('prefer-concise.md'),
    'prefetch-disabled mode preserves recall',
  )

  const disabled = buildAutoMemorySystemAppend({
    cwd: process.cwd(),
    config: resolveAutoMemoryConfig({
      ...DEFAULTS,
      autoMemoryEnabled: false,
    }),
  })
  assert(disabled === '', 'disabled injects nothing')

  fs.rmSync(mem, { recursive: true, force: true })
}

// ── successful memory write paths ────────────────
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-hw-'))
  const cursor = ensureMessageUuid({ role: 'user', content: 'hi' })
  const cursorUuid = getMessageUuid(cursor)
  const successfulId = randomUUID()
  const wrote = assistantWrite(path.join(mem, 'x.md'), successfulId)
  assert(
    !!cursorUuid &&
      getSuccessfulMemoryWritePathsSince(
        [cursor, wrote, writeResult(successfulId)],
        cursorUuid,
        mem,
      )[0] === path.join(mem, 'x.md'),
    'returns successful memdir write path after cursor',
  )
  const failedId = randomUUID()
  assert(
    !!cursorUuid &&
      getSuccessfulMemoryWritePathsSince(
        [
          cursor,
          assistantWrite(path.join(mem, 'failed.md'), failedId),
          writeResult(failedId, true),
        ],
        cursorUuid,
        mem,
      ).length === 0,
    'failed memdir write does not suppress extraction',
  )
  const missingResultId = randomUUID()
  assert(
    !!cursorUuid &&
      getSuccessfulMemoryWritePathsSince(
        [cursor, assistantWrite(path.join(mem, 'missing.md'), missingResultId)],
        cursorUuid,
        mem,
      ).length === 0,
    'unresolved memdir write does not suppress extraction',
  )
  const outsideId = randomUUID()
  assert(
    !!cursorUuid &&
      getSuccessfulMemoryWritePathsSince(
        [
          cursor,
          assistantWrite('/tmp/other.md', outsideId),
          writeResult(outsideId),
        ],
        cursorUuid,
        mem,
      ).length === 0,
    'ignores writes outside memdir',
  )
  fs.rmSync(mem, { recursive: true, force: true })
}

// ── throttle (default every 1 turn) ────────────────
{
  clearAllAutoMemoryState()
  const sid = `am-${randomUUID()}`
  const cfg = resolveAutoMemoryConfig(DEFAULTS)
  assert(cfg.extractEveryNTurns === 1, 'default extractEveryNTurns is 1')
  assert(shouldExtractAutoMemory(sid, cfg), 'fires on first eligible turn')
  assert(shouldExtractAutoMemory(sid, cfg, true), 'force always allowed')
  resetAutoMemoryState(sid)

  const throttled = { ...cfg, extractEveryNTurns: 3 }
  assert(!shouldExtractAutoMemory(sid, throttled), 'custom throttle turn 1')
  assert(!shouldExtractAutoMemory(sid, throttled), 'custom throttle turn 2')
  assert(shouldExtractAutoMemory(sid, throttled), 'custom throttle turn 3')
}

// Exercise the full queue and fork boundary, not just the word counter.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-prose-'))
  const sessionId = randomUUID()
  const state = getAutoMemoryState(sessionId)
  const messages: Message[] = []
  let calls = 0
  let fail = false
  let blocked: Promise<void> | undefined
  const extract = (every = 1, force = false) =>
    extractAutoMemories({
      sessionId,
      messages,
      cwd: dir,
      memoryDir: dir,
      modelId: 'mock',
      provider: {} as never,
      config: {
        ...resolveAutoMemoryConfig(DEFAULTS),
        enabled: true,
        extractEveryNTurns: every,
      },
      compaction: { ...DEFAULTS.compaction, contextWindow: 262_144 },
      force,
      runAgent: async (_, options) => {
        calls++
        if (calls === 1) {
          assert(
            options.querySource === 'auto_memory' &&
              options.compaction?.contextWindow === 262_144 &&
              !options.compaction.enabled,
            'auto-memory inherits the request window without recursive compaction',
          )
        }
        if (fail) throw new Error('simulated extraction failure')
        await blocked
        return 'done'
      },
    })
  const say = (content: string): Message => ({ role: 'user', content })
  const image = {
    type: 'image' as const,
    image: '/sessions/test/uploads/a.png',
    mediaType: 'image/png' as const,
  }
  const text = (text: string) => ({ type: 'text' as const, text })
  const queued = (...commands: QueuedCommand[]) =>
    getQueuedCommandAttachments(commands).map(createAttachmentMessage)
  try {
    messages.push(
      say('好的'),
      say('继续'),
      say('OK'),
      ...queued(
        { mode: 'prompt', value: 'Please' },
        { mode: 'prompt', value: 'use pnpm' },
        { mode: 'prompt', value: 'internal prompt only', isMeta: true },
        { mode: 'task-notification', value: 'background task completed' },
        {
          mode: 'prompt',
          value: 'coordinator sent instructions',
          origin: { kind: 'coordinator' },
        },
      ),
      say('[Request interrupted by user]'),
      { role: 'user', content: 'please remember this', isMeta: true },
      { role: 'user', content: 'a long summary', isCompactSummary: true },
      {
        role: 'user',
        content: 'continue with output',
        continuation: 'max_output_tokens',
      },
      { role: 'user', content: [image] },
      { role: 'user', content: [text('(attached 1 image)'), image] },
      {
        role: 'user',
        content: '(attached my notes.txt)',
        files: [{ name: 'my notes.txt', kind: 'text', size: 5 }],
      },
      { role: 'user', content: [text('Please'), image, text('use pnpm')] },
      {
        role: 'user',
        content: 'expanded skill instructions',
        displayContent: '/test',
      },
      {
        role: 'user',
        content: 'expanded skill instructions',
        displayParts: [text('/test'), { type: 'image', url: image.image }],
      },
      writeResult(randomUUID()),
    )
    const skipped = await extract()
    assert(
      skipped.error === 'skipped_no_prose' && calls === 0,
      'no fork for short, split, synthetic or expanded input',
    )
    assert(
      state.lastAutoMemoryMessageUuid === messages.at(-1)?.uuid,
      'no-prose skip advances cursor',
    )
    messages.push(say('以后都用 pnpm'))
    await extract(2)
    messages.push(say('好的'))
    await extract(2)
    assert(
      calls === 0 && state.turnsSinceExtract === 1,
      'short reply does not count pending Chinese prose twice',
    )
    messages.push({ role: 'user', content: [image, text('Please use pnpm')] })
    await extract(2)
    assert(calls === 1, 'a qualifying caption completes the two-turn interval')
    messages.push(say('请使用中文回答'))
    const beforeFailure = state.lastAutoMemoryMessageUuid
    fail = true
    await extract()
    assert(
      calls === 2 && state.lastAutoMemoryMessageUuid === beforeFailure,
      'failure retains pending input',
    )
    fail = false
    await extract()
    assert(calls === 3, 'failed Chinese extraction retries')
    await extract(5, true)
    assert(calls === 4, 'manual extract bypasses both gates')

    const id = randomUUID()
    messages.splice(
      0,
      messages.length,
      assistantWrite(path.join(dir, 'x.md'), id),
      writeResult(id),
    )
    const wrote = await extract(3)
    assert(
      wrote.error === 'skipped_wrote' && calls === 4,
      'direct write wins after compaction removed the cursor',
    )
    messages.splice(0, messages.length, say('Use pnpm here'))
    await extract()
    assert(calls === 5, 'missing cursor scans the active context')

    for (const every of [1, 2]) {
      const before = calls
      let release!: () => void
      blocked = new Promise<void>(resolve => {
        release = resolve
      })
      if (every === 2) {
        messages.push(say('first eligible turn'))
        await extract(every)
      }
      messages.push(say('remember my settings'))
      const running = extract(every)
      messages.push(say('also remember this'))
      const trailing = extract(every)
      messages.push(say('好的'))
      const latest = extract(every)
      release()
      await Promise.all([running, trailing, latest])
      assert(
        calls === before + (every === 1 ? 2 : 1),
        `overlap respects interval=${every}`,
      )
      if (every === 2) {
        await extract(every)
        assert(state.turnsSinceExtract === 1, 'deferred prose remains pending')
        messages.push(say('new qualifying input'))
        await extract(every)
        assert(
          calls === before + 2,
          'next eligible turn consumes deferred input',
        )
      }
    }
    messages.push(say('one more preference'))
    const running = extract()
    messages.push(say('继续'))
    const short = extract()
    await running
    assert(
      (await short).error === 'skipped_no_prose',
      'coalesced snapshot rechecks the updated cursor',
    )

    const beforeQueued = calls
    messages.push(
      say('继续'),
      ...queued({ mode: 'prompt', value: '以后这个项目统一使用中文回答。' }),
    )
    await extract()
    assert(
      calls === beforeQueued + 1,
      'queued Chinese prose triggers extraction',
    )
    messages.push(
      ...queued(
        { mode: 'prompt', value: 'Please use pnpm', origin: { kind: 'human' } },
        { mode: 'prompt', value: 'Always run tests' },
      ),
    )
    await extract(2)
    messages.push(say('好的'))
    await extract(2)
    assert(
      calls === beforeQueued + 1 && state.turnsSinceExtract === 1,
      'multiple queued prompts count once and are not counted again',
    )
    messages.push(
      ...queued({
        mode: 'prompt',
        value: 'Use pnpm here',
        origin: { kind: 'human' },
      }),
    )
    await extract(2)
    assert(
      calls === beforeQueued + 2,
      'explicit human origin counts as user input',
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ── sandbox carve-out ────────────────────────────
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-am-'))
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-mem-'))
  const policy = createFilesystemPermissionContext(root, {
    extraWriteRoots: [mem],
    extraReadRoots: [mem],
  })
  assertAccessible(path.join(mem, 'MEMORY.md'), policy, 'write')
  const outside = path.join(root, '..', 'nope.txt')
  assert(
    checkWritePermission(outside, policy).behavior === 'ask',
    'unrelated outside writes should ask (desktop default)',
  )
  const prevAuth = process.env.AUTH_ENABLED
  process.env.AUTH_ENABLED = 'true'
  try {
    const cloud = createFilesystemPermissionContext(root, {
      extraWriteRoots: [mem],
      extraReadRoots: [mem],
    })
    let refused = false
    try {
      assertAccessible(outside, cloud, 'write')
    } catch {
      refused = true
    }
    assert(refused, 'dontAsk still refuses unrelated outside writes')
  } finally {
    if (prevAuth === undefined) delete process.env.AUTH_ENABLED
    else process.env.AUTH_ENABLED = prevAuth
  }
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(mem, { recursive: true, force: true })
}

// ── getAutoMemPath settings directory override ───
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-dir-'))
  assert(
    getAutoMemPath({ cwd: process.cwd(), trustedDirectory: mem }) ===
      path.resolve(mem),
    'settings directory (trustedDirectory) overrides default',
  )
  const viaCfg = resolveAutoMemoryConfig({
    ...DEFAULTS,
    autoMemoryDirectory: mem,
  })
  assert(
    getAutoMemPath({
      cwd: process.cwd(),
      trustedDirectory: viaCfg.directory,
    }) === path.resolve(mem),
    'resolveAutoMemoryConfig.directory feeds getAutoMemPath',
  )
  fs.rmSync(mem, { recursive: true, force: true })
}

// ── unsafe directory overrides fall back ──────────
{
  const fallback = getAutoMemPath({ cwd: process.cwd() })
  for (const unsafe of ['/', '~', '~/', '../memory', '//server/share']) {
    assert(
      getAutoMemPath({
        cwd: process.cwd(),
        trustedDirectory: unsafe,
      }) === fallback,
      `rejects unsafe directory override ${JSON.stringify(unsafe)}`,
    )
  }
  assert(
    getAutoMemPath({
      cwd: process.cwd(),
      trustedDirectory: `bad\0path`,
    }) === fallback,
    'rejects null byte directory override',
  )
}

// ── auto-memory symlink boundary ──────────────────
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-link-root-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-link-out-'))
  const outsideFile = path.join(outside, 'outside.md')
  fs.writeFileSync(outsideFile, 'outside\n', 'utf-8')

  assert(
    isAutoMemPath(path.join(mem, 'safe.md'), mem),
    'allows a new file under the real memory directory',
  )
  if (process.platform !== 'win32') {
    const escaped = path.join(mem, 'escaped.md')
    fs.symlinkSync(outsideFile, escaped)
    assert(
      !isAutoMemPath(escaped, mem),
      'rejects a memory file symlink that escapes the directory',
    )
  }

  fs.rmSync(mem, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
}

// ── prefetchEnabled from nested settings ─────────
{
  assert(
    resolveAutoMemoryConfig(DEFAULTS).prefetchEnabled === true,
    'default prefetchEnabled true',
  )
  assert(
    resolveAutoMemoryConfig({
      ...DEFAULTS,
      autoMemory: { prefetchEnabled: false },
    }).prefetchEnabled === false,
    'nested prefetchEnabled false',
  )
}

// ── flat settings + project directory strip ───────
{
  assert(DEFAULTS.autoMemoryEnabled === true, 'default autoMemoryEnabled true')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-settings-'))
  const appDir = path.join(tmp, '.ai-agent')
  fs.mkdirSync(appDir, { recursive: true })
  fs.writeFileSync(
    path.join(appDir, 'settings.json'),
    JSON.stringify({
      autoMemoryEnabled: false,
      autoMemoryDirectory: path.join(os.homedir(), '.ssh'),
    }),
    'utf-8',
  )
  resetSettingsCache()
  const resolved = resolveSettings(tmp)
  assert(
    resolved.config.autoMemoryEnabled === false,
    'project can set autoMemoryEnabled',
  )
  assert(
    resolved.config.autoMemoryDirectory === undefined,
    'project autoMemoryDirectory is stripped',
  )
  fs.rmSync(tmp, { recursive: true, force: true })
}

// ── scan skips _backup / _hold dirs ──────────────
{
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mem-scan-'))
  fs.writeFileSync(
    path.join(mem, 'keep.md'),
    '---\nname: Keep\ndescription: visible\ntype: user\n---\nbody\n',
    'utf-8',
  )
  const bak = path.join(mem, '_backup_test')
  fs.mkdirSync(bak)
  fs.writeFileSync(
    path.join(bak, 'hidden.md'),
    '---\nname: Hidden\ndescription: should skip\ntype: user\n---\nx\n',
    'utf-8',
  )
  const scanned = scanMemoryFiles(mem)
  assert(scanned.length === 1, 'scan finds one topic')
  assert(scanned[0]!.filename === 'keep.md', 'skips _backup_* trees')
  fs.rmSync(mem, { recursive: true, force: true })
}

// ── sideQuery JSON recovery ──────────────────────
{
  const a = parseJsonFromModelText<{ selected_memories: string[] }>(
    '{"selected_memories":["a.md"]}',
  )
  assert(a?.selected_memories?.[0] === 'a.md', 'raw JSON')
  const b = parseJsonFromModelText<{ selected_memories: string[] }>(
    '这里是结果：\n{"selected_memories":["b.md"]}\n谢谢',
  )
  assert(b?.selected_memories?.[0] === 'b.md', 'prose-wrapped JSON')
  assert(parseJsonFromModelText('我听到了。') === null, 'non-JSON → null')
}

// ── Write tool honors extraWriteRoots with local Worker stub ──
async function testWriteCarveOut(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-write-root-'))
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'am-write-mem-'))
  const toolContext = {
    permissionContext: createFilesystemPermissionContext(root, {
      extraWriteRoots: [mem],
    }),
    // Local Worker stub: previously assertInWorkspace blocked memdir.
    execution: { kind: 'worker', environmentId: 'local' } as never,
  } as unknown as ToolContext
  const tool = writeFileDefinition.create(root, toolContext)
  const target = path.join(mem, 'extract_ok.md')
  const out = await (
    tool as unknown as { execute: (args: unknown) => Promise<unknown> }
  ).execute({
    file_path: target,
    content: '---\nname: Ok\ntype: user\n---\nok\n',
  })
  assert(fs.existsSync(target), 'Write reaches memdir via carve-out')
  assert(
    typeof out === 'object' && out !== null && 'data' in (out as object),
    'Write returns data ACK',
  )
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(mem, { recursive: true, force: true })
}

await testWriteCarveOut()

console.log('\nAll auto-memory tests passed.')
