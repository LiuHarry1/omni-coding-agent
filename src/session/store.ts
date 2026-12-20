import * as fs from 'fs'
import { randomUUID } from 'crypto'
import type {
  Session,
  SessionInfo,
  Message,
  MCPServerHTTP,
  ToolResultPart,
} from '../core/types.js'
import { isAttachmentMessage, isRoleMessage } from '../core/types.js'
import { isCompactBoundaryMessage } from '../core/messages/compact-boundary.js'
import { parseCloudEnvironmentId } from '../execution/providers/cloud/cloud-provider.js'
import { isValidWorkspaceId } from '../execution/providers/cloud/containers.js'
import type { WorkspaceHandle } from '../execution/types.js'
import type { ExternalMode } from '../utils/permissions/permission-mode.js'
import { createDefaultPermissionMode } from '../utils/permissions/permission-mode.js'
import { resetSessionMemoryState } from '../services/session-memory/state.js'
import {
  sessionExtractsPaused,
  withSessionExtractsPaused,
} from '../services/session-memory/extractQueue.js'
import {
  resetAutoMemoryState,
  resetMemorySelector,
} from '../services/auto-memory/state.js'
import { resetMicroCompactState } from '../services/compact/microCompact.js'
import { setToolResultsHostOnly } from '../services/tool-storage/index.js'
import { removeTasksForSession } from '../services/cron/store.js'
import { removeRunsForSession } from '../services/runs/run-store.js'
import {
  computeProjectKey,
  getCachedSessionLocation,
  getChatUploadsSessionDir,
  getProjectSessionDir,
  getSessionDataDir,
  getSessionJsonlPath,
  getToolResultFilePath,
  registerSessionLocation,
  sessionDataDir,
  sessionJsonlPath,
  unregisterSessionLocation,
  type SessionLocation,
} from './paths.js'
import { getDefaultWorkspace } from '../utils/workspace/workspace.js'
import { normalizeWorkspacePath } from '../utils/workspace/path.js'
import { resolveAgentHome } from '../utils/workspace/request-scope.js'
import {
  findSessionLocation,
  listSessionAgentHomes,
  readSessionIndex,
  removeSessionIndexEntry,
  upsertSessionIndexEntry,
  writeSessionIndex,
  type SessionIndexEntry,
} from './session-index.js'
import {
  parseSessionJsonLine,
  stringifySessionJsonLine,
} from './json-serialize.js'
import { projectMessageForDisk } from './persist-project.js'
import { replayTranscriptMessages } from './compact-replay.js'
import { restoreInvokedSkillsFromMessages } from '../skills/invoked-skills.js'
import { restoreTodosFromMessages } from '../tools/TodoWriteTool/todo-state.js'
import { clearPromptSections } from '../prompts/section-cache.js'
import { clearReadFileState } from '../utils/read/read-file-state.js'

const sessions = new Map<string, Session>()
// Validate the actual binding event, before legacy runtime normalization can
// turn a malformed relative path into an absolute path on the server.
const desktopBindings = new WeakMap<Session, WorkspaceHandle | undefined>()
/** UUID of the last message row written per session: the next row's parent. */
const chainTips = new Map<string, string | null>()

/**
 * Continue the transcript from `uuid` (null: from the start). Rows written
 * after this hang off it, so later loads drop whatever followed it before.
 */
export function setChainTip(sessionId: string, uuid: string | null): void {
  chainTips.set(sessionId, uuid)
}

export { getToolResultFilePath }

/** Resolve location from cache or index; never invent. */
function locationFor(sessionId: string): SessionLocation {
  const cached = getCachedSessionLocation(sessionId)
  if (cached) return cached
  const found = findSessionLocation(sessionId)
  if (found) {
    registerSessionLocation(sessionId, found)
    return found
  }
  throw new Error(
    `No session location for ${sessionId}; create/getSession first`,
  )
}

function sessionPath(id: string): string {
  const loc = locationFor(id)
  return getSessionJsonlPath(id, loc.projectKey, loc.agentHome)
}

function ensureProjectDir(loc: SessionLocation): void {
  fs.mkdirSync(getProjectSessionDir(loc.projectKey, loc.agentHome), {
    recursive: true,
  })
}

// ── In-flight turn mutex ────────────────────────

const activeTurns = new Map<string, string>()
const turnEndListeners = new Set<(sessionId: string) => void>()

/** Don't start a turn while another turn or a deletion owns this session. */
export function tryBeginTurn(sessionId: string, agentHome?: string): boolean {
  if (activeTurns.has(sessionId) || sessionExtractsPaused(sessionId))
    return false
  activeTurns.set(sessionId, resolveAgentHome(agentHome))
  return true
}

export function endTurn(sessionId: string): void {
  if (!activeTurns.delete(sessionId)) return
  for (const listener of [...turnEndListeners]) {
    try {
      listener(sessionId)
    } catch (err) {
      console.warn(
        `[session] turn-end listener failed: ${err instanceof Error ? err.message : err}`,
      )
    }
  }
}

export function isTurnActive(sessionId: string): boolean {
  return activeTurns.has(sessionId)
}

/** Called with the session id each time a running turn releases the session. */
export function onTurnEnd(listener: (sessionId: string) => void): () => void {
  turnEndListeners.add(listener)
  return () => {
    turnEndListeners.delete(listener)
  }
}

export function listActiveTurnSessionIds(): string[] {
  return [...activeTurns.keys()]
}

export function getActiveTurnAgentHome(sessionId: string): string | undefined {
  return activeTurns.get(sessionId)
}

export type CreateSessionOptions = {
  ownerEmail?: string
  /** Override agent home (cron / tests). Default: getAgentHome(). */
  agentHome?: string
  /** Initial project key cwd (before workspace_bound). */
  cwd?: string
}

export function createSession(
  ownerEmailOrOpts?: string | CreateSessionOptions,
): Session {
  const opts: CreateSessionOptions =
    typeof ownerEmailOrOpts === 'string' || ownerEmailOrOpts === undefined
      ? { ownerEmail: ownerEmailOrOpts }
      : ownerEmailOrOpts

  const id = randomUUID()
  const agentHome = resolveAgentHome(opts.agentHome)
  const projectKey = computeProjectKey(
    undefined,
    opts.cwd ?? getDefaultWorkspace(),
  )
  const loc: SessionLocation = { projectKey, agentHome }
  registerSessionLocation(id, loc)

  const session: Session = {
    id,
    messages: [],
    createdAt: Date.now(),
    ownerEmail: opts.ownerEmail,
    readFileState: new Map(),
    permissionMode: createDefaultPermissionMode(),
    additionalWorkingDirectories: [],
    agentType: null,
    hasExitedPlanMode: false,
    needsPlanModeExitAttachment: false,
  }
  sessions.set(id, session)
  ensureProjectDir(loc)
  upsertSessionIndexEntry(
    id,
    {
      projectKey,
      createdAt: session.createdAt,
      ownerEmail: opts.ownerEmail,
    },
    agentHome,
  )
  appendLine(id, {
    type: 'session_created',
    id,
    createdAt: session.createdAt,
    ownerEmail: opts.ownerEmail ?? null,
    permissionMode: session.permissionMode,
    agentType: session.agentType,
  })
  return session
}

export type GetSessionOptions = {
  agentHome?: string
}

export function getSession(
  id: string,
  opts?: GetSessionOptions,
): Session | null {
  if (sessions.has(id)) return sessions.get(id)!

  const found = opts?.agentHome
    ? findSessionLocation(id, opts.agentHome)
    : (getCachedSessionLocation(id) ?? findSessionLocation(id))
  if (!found) return null
  registerSessionLocation(id, found)

  const filePath = getSessionJsonlPath(id, found.projectKey, found.agentHome)
  if (!fs.existsSync(filePath)) return null

  const session = restoreFromDisk(id)
  sessions.set(id, session)
  return session
}

function extractPreview(session: Session | null): string | undefined {
  if (!session) return undefined
  if (session.title?.trim()) return session.title.trim()
  const firstUser = session.messages.find(
    m => isRoleMessage(m) && m.role === 'user',
  )
  if (!firstUser) return undefined
  const text =
    typeof firstUser.content === 'string'
      ? firstUser.content
      : (firstUser.content as Array<{ type: string; text?: string }>)
          .filter(p => p.type === 'text')
          .map(p => p.text)
          .join('')
  return text.slice(0, 80) || undefined
}

/** Persist an LLM-generated session title (append-only jsonl + in-memory). */
export function setSessionTitle(sessionId: string, title: string): void {
  const session = getSession(sessionId)
  if (!session) return
  const cleaned = title.trim()
  if (!cleaned) return
  session.title = cleaned
  appendLine(sessionId, {
    type: 'session_title',
    title: cleaned,
    timestamp: Date.now(),
  })
}

/** Bind a WorkspaceHandle to the session (persisted in jsonl). */
export function setSessionWorkspace(
  sessionId: string,
  workspace: WorkspaceHandle,
): void {
  const session = getSession(sessionId)
  if (!session) return

  const bound = {
    environmentId: workspace.environmentId,
    cwd: normalizeWorkspacePath(workspace.cwd),
  }
  const desktop = desktopHandle(bound)

  const from = locationFor(sessionId)
  const to = { ...from, projectKey: computeProjectKey(bound) }
  // Index recovery scans transcripts, so read it before moving anything.
  const index = readSessionIndex(from.agentHome)
  index.sessions[sessionId] = {
    ...index.sessions[sessionId],
    projectKey: to.projectKey,
    createdAt: session.createdAt,
    ...(session.ownerEmail !== undefined && { ownerEmail: session.ownerEmail }),
    cloudWorkspaceId: parseCloudEnvironmentId(bound.environmentId),
  }

  const undo: Array<() => void> = []
  function move(src: string, dest: string) {
    fs.renameSync(src, dest)
    undo.push(() => fs.renameSync(dest, src))
  }

  const transcript = sessionJsonlPath(to, sessionId)
  try {
    if (from.projectKey !== to.projectKey) {
      ensureProjectDir(to)
      move(sessionJsonlPath(from, sessionId), transcript)
      const data = sessionDataDir(from, sessionId)
      if (fs.existsSync(data)) move(data, sessionDataDir(to, sessionId))
    }

    // Even a throwing append can write a partial row, including on same-key binds.
    const size = fs.statSync(transcript).size
    // Commit the pointer with the binding, including clearing it on rebind.
    index.sessions[sessionId].desktopWorkspaceOffset = desktop
      ? size
      : undefined
    undo.push(() => fs.truncateSync(transcript, size))
    appendLine(
      sessionId,
      { type: 'workspace_bound', workspace: bound, timestamp: Date.now() },
      to,
    )
    writeSessionIndex(index, to.agentHome)
  } catch (error) {
    for (const rollback of undo.reverse()) {
      try {
        rollback()
      } catch (rollbackError) {
        console.warn(
          `[session] workspace rollback failed for ${sessionId}`,
          rollbackError,
        )
      }
    }
    throw error
  }

  // Publish the new location and binding only after the index commits.
  registerSessionLocation(sessionId, to)
  session.workspace = bound
  desktopBindings.set(session, desktop)
}

/**
 * Bytes of jsonl to skim for list rows. Full restoreFromDisk would JSON.parse
 * every line (including base64 image buffers) and pin the Session in RAM —
 * super's GET /sessions was doing that for every tenant transcript.
 */
const LIST_JSONL_HEAD_BYTES = 64 * 1024

function isExternalMode(value: unknown): value is ExternalMode {
  return value === 'agent' || value === 'ask' || value === 'plan'
}

function modeFromIndexLine(
  line: Record<string, unknown>,
): ExternalMode | undefined {
  const pm = line.permissionMode
  if (isExternalMode(pm)) return pm
  if (
    pm &&
    typeof pm === 'object' &&
    isExternalMode((pm as { mode?: unknown }).mode)
  ) {
    return (pm as { mode: ExternalMode }).mode
  }
  return undefined
}

function previewFromUserContent(content: unknown): string | undefined {
  if (typeof content === 'string') {
    const text = content.trim()
    return text ? text.slice(0, 80) : undefined
  }
  if (!Array.isArray(content)) return undefined
  const text = content
    .filter(
      (p): p is { type: string; text?: string } =>
        Boolean(p) &&
        typeof p === 'object' &&
        (p as { type?: unknown }).type === 'text',
    )
    .map(p => p.text ?? '')
    .join('')
    .trim()
  return text ? text.slice(0, 80) : undefined
}

function isWorkspaceHandle(value: unknown): value is WorkspaceHandle {
  return (
    !!value &&
    typeof value === 'object' &&
    'environmentId' in value &&
    typeof value.environmentId === 'string' &&
    'cwd' in value &&
    typeof value.cwd === 'string'
  )
}

/** Project only known handles; never resolve a relative path against the host. */
function desktopHandle(value: unknown): WorkspaceHandle | undefined {
  if (!isWorkspaceHandle(value)) return
  const { environmentId, cwd } = value
  if (!cwd || cwd !== cwd.trim() || /[\r\n\0]/.test(cwd)) return
  if (cwd.split(/[\\/]/).includes('..')) return
  if (environmentId === 'local') {
    if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(cwd)) return
  } else {
    if (!/^ssh:\w[\w.@-]*$/.test(environmentId)) return
    if (cwd.includes('\\') || !/^(?:\/|~(?:\/|$))/.test(cwd)) return
  }
  return { environmentId, cwd }
}

type DesktopViewer = { ownerEmail?: string; pinnedCwd?: string }

function addDesktopWorkspace(
  info: SessionInfo,
  viewer: DesktopViewer,
  workspace?: WorkspaceHandle,
): void {
  if (
    !workspace ||
    info.ownerEmail !== viewer.ownerEmail ||
    info.cloudWorkspaceId
  )
    return
  if (
    viewer.pinnedCwd !== undefined &&
    (workspace.environmentId !== 'local' || workspace.cwd !== viewer.pinnedCwd)
  )
    return
  info.desktopWorkspace = { ...workspace }
}

/** Only an index pointer, not an arbitrary early binding, confirms a partial head. */
function readIndexedDesktopHandle(
  fd: number,
  head: Buffer,
  offset: number,
  size: number,
): WorkspaceHandle | undefined {
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= size) return
  // Include the preceding newline so a damaged pointer cannot select a
  // nested JSON object inside a different event.
  const start = offset - 1
  let row = head.subarray(start)
  if (row.indexOf('\n', 1) < 0) {
    const buf = Buffer.alloc(Math.min(size - start, LIST_JSONL_HEAD_BYTES))
    row = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, start))
  }
  const end = row.indexOf('\n', 1)
  if (row[0] !== 10 || end < 0) return
  const line = JSON.parse(row.toString('utf8', 1, end))
  if (line?.type === 'workspace_bound') return desktopHandle(line.workspace)
}

function applyJsonlHeadToListInfo(
  info: SessionInfo,
  lines: string[],
  wholeFile: boolean,
): WorkspaceHandle | undefined {
  let messageCount = 0
  let binding: WorkspaceHandle | undefined
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    let line: Record<string, unknown>
    try {
      line = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      binding = undefined
      continue
    }
    if (line.type === 'session_created') {
      if (typeof line.createdAt === 'number') info.createdAt = line.createdAt
      info.ownerEmail =
        typeof line.ownerEmail === 'string' ? line.ownerEmail : undefined
      const mode = modeFromIndexLine(line)
      if (mode) info.permissionMode = mode
      if (line.agentType === null || typeof line.agentType === 'string') {
        info.agentType = line.agentType
      }
    } else if (line.type === 'workspace_bound' && wholeFile) {
      // A partial head could predate a later rebind, even to local.
      binding = isWorkspaceHandle(line.workspace) ? line.workspace : undefined
    } else if (line.type === 'session_title') {
      if (typeof line.title === 'string' && line.title.trim()) {
        info.preview = line.title.trim()
      }
    } else if (line.type === 'mode_changed' || line.type === 'agent_changed') {
      const mode = modeFromIndexLine(line)
      if (mode) info.permissionMode = mode
      if (line.agentType === null || typeof line.agentType === 'string') {
        info.agentType = line.agentType
      }
    } else if (line.type === 'message') {
      messageCount++
      if (!info.preview && line.role === 'user') {
        const preview = previewFromUserContent(line.content)
        if (preview) info.preview = preview
      }
    } else if (line.type === 'compacted' && Array.isArray(line.messages)) {
      messageCount = line.messages.length
      if (!info.preview) {
        const firstUser = line.messages.find(
          (m): m is Record<string, unknown> =>
            Boolean(m) &&
            typeof m === 'object' &&
            (m as { role?: unknown }).role === 'user',
        )
        if (firstUser) {
          const preview = previewFromUserContent(firstUser.content)
          if (preview) info.preview = preview
        }
      }
    }
  }
  // Truncated reads are a lower bound; keep a higher index cache if present.
  info.messageCount = wholeFile
    ? messageCount
    : Math.max(info.messageCount, messageCount)
  return binding
}

function readSessionListMeta(
  id: string,
  entry: SessionIndexEntry,
  filePath: string,
  size: number | undefined,
  lastActivityAt: number,
  desktopViewer?: DesktopViewer,
): SessionInfo {
  const info: SessionInfo = {
    id,
    createdAt: entry.createdAt,
    lastActivityAt,
    messageCount:
      typeof entry.messageCount === 'number' && entry.messageCount >= 0
        ? entry.messageCount
        : 0,
    ownerEmail: entry.ownerEmail,
    agentType: null,
  }
  if (
    typeof entry.cloudWorkspaceId === 'string' &&
    isValidWorkspaceId(entry.cloudWorkspaceId)
  ) {
    info.cloudWorkspaceId = entry.cloudWorkspaceId
  }
  if (!size) return info
  try {
    const n = Math.min(size, LIST_JSONL_HEAD_BYTES)
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(n)
      const bytes = fs.readSync(fd, buf, 0, n, 0)
      const text = buf.toString('utf8', 0, bytes)
      const lines = text.split('\n')
      const wholeFile = bytes === size
      if (!wholeFile) lines.pop()
      const binding = applyJsonlHeadToListInfo(info, lines, wholeFile)
      if (entry.cloudWorkspaceId === undefined) {
        const cloudId = parseCloudEnvironmentId(binding?.environmentId)
        if (cloudId) info.cloudWorkspaceId = cloudId
      }
      if (desktopViewer && entry.cloudWorkspaceId == null) {
        let workspace = desktopHandle(binding)
        if (
          !wholeFile &&
          entry.cloudWorkspaceId === null &&
          entry.desktopWorkspaceOffset !== undefined
        ) {
          workspace = readIndexedDesktopHandle(
            fd,
            buf.subarray(0, bytes),
            entry.desktopWorkspaceOffset,
            size,
          )
        }
        addDesktopWorkspace(info, desktopViewer, workspace)
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // Keep index fields.
  }
  return info
}

function toSessionInfo(session: Session, lastActivityAt: number): SessionInfo {
  const cloudWorkspaceId = parseCloudEnvironmentId(
    session.workspace?.environmentId,
  )
  return {
    id: session.id,
    createdAt: session.createdAt,
    lastActivityAt,
    messageCount: session.messages.length,
    preview: extractPreview(session),
    permissionMode: session.permissionMode.mode,
    agentType: session.agentType ?? null,
    ownerEmail: session.ownerEmail,
    ...(cloudWorkspaceId && { cloudWorkspaceId }),
  }
}

/**
 * List sessions. In SSO mode pass the requester's email to return only that
 * user's sessions; omit it (or run without auth) to list everything.
 * Desktop paths are opt-in, independently of the history filter.
 *
 * Super (no owner filter) must not restoreFromDisk — that JSON.parse's every
 * tenant jsonl (hundreds of MB) on the HTTP event loop and stalls /health.
 */
export function listSessions(
  ownerEmail?: string,
  desktopViewer?: DesktopViewer,
): SessionInfo[] {
  const currentHome = resolveAgentHome()
  const homes =
    ownerEmail !== undefined ? [currentHome] : listSessionAgentHomes()

  const infos: SessionInfo[] = []
  for (const home of homes) {
    const index = readSessionIndex(home)
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (ownerEmail !== undefined && entry.ownerEmail !== ownerEmail) continue
      registerSessionLocation(id, {
        projectKey: entry.projectKey,
        agentHome: home,
      })
      const live = sessions.get(id)
      if (live && ownerEmail !== undefined && live.ownerEmail !== ownerEmail)
        continue
      const viewer =
        home === currentHome && entry.ownerEmail === desktopViewer?.ownerEmail
          ? desktopViewer
          : undefined
      const filePath = getSessionJsonlPath(id, entry.projectKey, home)
      let stat: fs.Stats | undefined
      try {
        stat = fs.statSync(filePath)
      } catch {
        // The transcript may have been removed; retain the index row.
      }
      const createdAt = live?.createdAt ?? entry.createdAt
      const lastActivityAt = Math.max(
        Number.isFinite(createdAt) ? createdAt : 0,
        Math.trunc(stat?.mtimeMs || 0),
      )
      const info = live
        ? toSessionInfo(live, lastActivityAt)
        : readSessionListMeta(
            id,
            entry,
            filePath,
            stat?.size,
            lastActivityAt,
            viewer,
          )
      if (ownerEmail !== undefined && info.ownerEmail !== ownerEmail) continue
      if (viewer && live)
        addDesktopWorkspace(info, viewer, desktopBindings.get(live))
      infos.push(info)
    }
  }

  return infos.sort(
    (a: SessionInfo, b: SessionInfo) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  )
}

/** False means busy: keep every file intact until a retry can safely delete it. */
export async function deleteSession(id: string): Promise<boolean> {
  if (isTurnActive(id)) return false
  return withSessionExtractsPaused(id, () => removeSessionData(id))
}

function removeSessionData(id: string): void {
  const loc = getCachedSessionLocation(id) ?? findSessionLocation(id)
  sessions.delete(id)
  chainTips.delete(id)

  if (loc) {
    removeRunsForSession(id, loc.agentHome)
    const filePath = getSessionJsonlPath(id, loc.projectKey, loc.agentHome)
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
    const memoryDir = getSessionDataDir(id, loc.projectKey, loc.agentHome)
    if (fs.existsSync(memoryDir)) {
      fs.rmSync(memoryDir, { recursive: true, force: true })
    }
    const uploadsDir = getChatUploadsSessionDir(id, loc.agentHome)
    if (fs.existsSync(uploadsDir)) {
      fs.rmSync(uploadsDir, { recursive: true, force: true })
    }
    removeSessionIndexEntry(id, loc.agentHome)
  }
  unregisterSessionLocation(id)
  resetSessionMemoryState(id)
  resetAutoMemoryState(id)
  resetMicroCompactState(id)
  clearPromptSections(id)
  setToolResultsHostOnly(id, false)
  try {
    removeTasksForSession(id)
  } catch (err) {
    console.warn(
      `[session] failed to drop scheduled tasks for ${id}: ${err instanceof Error ? err.message : err}`,
    )
  }
}

/**
 * Drop process-local state for a session without touching its files.
 * Factory reset uses this after activity has stopped and before atomically
 * replacing the whole agent home.
 */
export function forgetSession(id: string): void {
  sessions.delete(id)
  chainTips.delete(id)
  clearPromptSections(id)
  unregisterSessionLocation(id)
  resetSessionMemoryState(id)
  resetAutoMemoryState(id)
  resetMicroCompactState(id)
  setToolResultsHostOnly(id, false)
}

export function appendMessage(sessionId: string, message: Message): void {
  const timestamp = Date.now()
  if (!message.uuid) message.uuid = randomUUID()
  const parentUuid = chainTipFor(sessionId, message)
  chainTips.set(sessionId, message.uuid)
  if (isAttachmentMessage(message)) {
    const { timestamp: messageTimestamp, ...rest } = message
    appendLine(sessionId, { ...rest, parentUuid, messageTimestamp, timestamp })
    return
  }
  const forDisk = projectMessageForDisk(message)
  if (isCompactBoundaryMessage(forDisk)) {
    const { type: messageType, timestamp: messageTimestamp, ...rest } = forDisk
    appendLine(sessionId, {
      type: 'message',
      messageType,
      ...rest,
      parentUuid,
      messageTimestamp,
      timestamp,
    })
    return
  }
  appendLine(sessionId, { type: 'message', ...forDisk, parentUuid, timestamp })
}

function chainTipFor(sessionId: string, message: Message): string | null {
  const tip = chainTips.get(sessionId)
  if (tip !== undefined) return tip
  // Not written to or loaded by this process yet: the message before it.
  const history = sessions.get(sessionId)?.messages ?? []
  const index = history.lastIndexOf(message)
  const before = index >= 0 ? history.slice(0, index) : history
  for (let i = before.length - 1; i >= 0; i--) {
    const uuid = before[i]!.uuid
    if (uuid) return uuid
  }
  return null
}

/**
 * Make `leafUuid` (null: nothing) the end of the conversation. Later loads
 * drop what followed it; the next message written continues from it.
 */
export function appendRewind(sessionId: string, leafUuid: string | null): void {
  appendLine(sessionId, { type: 'rewind', leafUuid, timestamp: Date.now() })
  chainTips.set(sessionId, leafUuid)
}

/**
 * After the transcript was shortened (rewind), drop what described the
 * dropped turns: the record of files read (a later Read would answer
 * "unchanged" for content no longer in the conversation), the todo list, and
 * whether the skill listing was shown.
 *
 * Invoked skills and discovered tools are kept. Neither can be rebuilt from
 * the transcript, and one too many is harmless where one too few is not.
 */
export function resyncDerivedSessionState(session: Session): void {
  clearReadFileState(session.readFileState)
  resetMemorySelector(session.id)
  session.todos = restoreTodosFromMessages(session.messages)
  session.skillListingAnnounced = session.messages.some(
    message =>
      isAttachmentMessage(message) &&
      message.attachment.type === 'skill_listing',
  )
}

/** Append-only enrichment for an opening user message already checkpointed. */
export function appendTurnTiming(
  sessionId: string,
  messageUuid: string,
  startTime: number,
  endTime: number,
): void {
  appendLine(sessionId, {
    type: 'turn_timing',
    messageUuid,
    startTime,
    endTime,
    timestamp: Date.now(),
  })
}

/** Durable repair for tool calls whose Worker outcome was lost on restart. */
export function appendUnknownToolResults(
  sessionId: string,
  assistantMessageUuid: string,
  toolMessageUuid: string,
  results: ToolResultPart[],
): void {
  appendLine(sessionId, {
    type: 'tool_outcome_unknown',
    assistantMessageUuid,
    toolMessageUuid,
    results,
    timestamp: Date.now(),
  })
}

/**
 * Compatibility helper for callers outside the turn host. New compactions are
 * ordinary append-only message/attachment rows; `compacted` is read-only
 * legacy format.
 */
export function appendCompaction(sessionId: string, messages: Message[]): void {
  for (const message of messages) appendMessage(sessionId, message)
}

export function appendModeChange(sessionId: string, session: Session): void {
  appendLine(sessionId, {
    type: 'mode_changed',
    permissionMode: session.permissionMode,
    agentType: session.agentType ?? null,
    hasExitedPlanMode: session.hasExitedPlanMode ?? false,
    needsPlanModeExitAttachment: session.needsPlanModeExitAttachment ?? false,
    timestamp: Date.now(),
  })
}

/** Persist main-thread agent profile changes. */
export function appendAgentChange(sessionId: string, session: Session): void {
  appendLine(sessionId, {
    type: 'agent_changed',
    agentType: session.agentType ?? null,
    permissionMode: session.permissionMode,
    timestamp: Date.now(),
  })
}

/** Persist the caller-attached MCP servers; an empty set clears them. */
export function setInjectedMcpServers(
  sessionId: string,
  session: Session,
  servers: Record<string, MCPServerHTTP>,
): void {
  const next = Object.keys(servers).length > 0 ? servers : undefined
  if (
    JSON.stringify(next ?? null) ===
    JSON.stringify(session.injectedMcpServers ?? null)
  ) {
    return
  }
  session.injectedMcpServers = next
  appendLine(sessionId, {
    type: 'mcp_injected',
    servers: next ?? {},
    timestamp: Date.now(),
  })
}

/** Persist the caller-attached instructions; an empty string clears them. */
export function setInjectedInstructions(
  sessionId: string,
  session: Session,
  instructions: string,
): void {
  const next = instructions.trim() || undefined
  if (next === session.injectedInstructions) return
  session.injectedInstructions = next
  appendLine(sessionId, {
    type: 'instructions_injected',
    instructions: next ?? '',
    timestamp: Date.now(),
  })
}

export type SessionModeState = Pick<
  Session,
  | 'permissionMode'
  | 'agentType'
  | 'hasExitedPlanMode'
  | 'needsPlanModeExitAttachment'
>

const MODE_ROW_TYPES = ['session_created', 'mode_changed', 'agent_changed']

/** What a session_created, mode_changed or agent_changed row says. */
function applyModeRow(
  state: SessionModeState,
  line: Record<string, unknown>,
): void {
  if (line.permissionMode) {
    state.permissionMode = line.permissionMode as Session['permissionMode']
  }
  if (line.agentType === null || typeof line.agentType === 'string') {
    state.agentType = line.agentType
  }
  if (line.type !== 'mode_changed') return
  if (typeof line.hasExitedPlanMode === 'boolean') {
    state.hasExitedPlanMode = line.hasExitedPlanMode
  }
  if (typeof line.needsPlanModeExitAttachment === 'boolean') {
    state.needsPlanModeExitAttachment = line.needsPlanModeExitAttachment
  }
}

/**
 * The mode and main-thread agent the session was in when `messageUuid` was
 * written, or null when the transcript has no such row.
 */
export function sessionModeAsOf(
  sessionId: string,
  messageUuid: string,
): SessionModeState | null {
  let raw: string
  try {
    raw = fs.readFileSync(sessionPath(sessionId), 'utf-8')
  } catch {
    return null
  }
  const state: SessionModeState = {
    permissionMode: createDefaultPermissionMode(),
    agentType: null,
    hasExitedPlanMode: false,
    needsPlanModeExitAttachment: false,
  }
  for (const row of raw.split('\n')) {
    // Most rows are messages, some of them large: parse only what matters.
    const names = row.includes(messageUuid)
    if (!names && !MODE_ROW_TYPES.some(type => row.includes(type))) continue
    let line: Record<string, unknown>
    try {
      line = parseSessionJsonLine(row)
    } catch {
      continue
    }
    if (names && line.uuid === messageUuid) return state
    if (MODE_ROW_TYPES.includes(line.type as string)) applyModeRow(state, line)
  }
  return null
}

function appendLine(
  sessionId: string,
  data: Record<string, unknown>,
  loc = locationFor(sessionId),
): void {
  ensureProjectDir(loc)
  fs.appendFileSync(
    sessionJsonlPath(loc, sessionId),
    stringifySessionJsonLine(data) + '\n',
  )
}

/**
 * appendLine writes straight after the current EOF, so a torn row left in
 * place would be glued to the next event and become intermediate corruption.
 */
function truncateTornTail(id: string, raw: string): void {
  const keep = Buffer.byteLength(raw.slice(0, raw.lastIndexOf('\n') + 1))
  try {
    fs.truncateSync(sessionPath(id), keep)
  } catch (error) {
    console.warn(
      `[session] failed to truncate torn JSONL row for ${id}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

// Old, long transcripts have no binding pointer. A normal open has already
// replayed the whole file, so cache its final binding for future list reads.
function rememberDesktopBinding(session: Session, rows: string[], row: number) {
  const workspace = desktopBindings.get(session)
  if (!workspace || row <= 0) return
  try {
    const { agentHome, projectKey } = locationFor(session.id)
    const index = readSessionIndex(agentHome)
    const entry = index.sessions[session.id]
    if (
      !entry ||
      entry.desktopWorkspaceOffset !== undefined ||
      entry.cloudWorkspaceId != null ||
      entry.ownerEmail !== session.ownerEmail ||
      entry.projectKey !== projectKey ||
      computeProjectKey(workspace) !== projectKey
    )
      return
    let offset = 0
    for (let i = 0; i < row; i++) offset += Buffer.byteLength(rows[i]!) + 1
    entry.desktopWorkspaceOffset = offset
    entry.cloudWorkspaceId = null
    writeSessionIndex(index, agentHome)
  } catch (error) {
    // The index hint is optional; a read-only volume must not block restore.
    console.warn(`[session] could not cache workspace for ${session.id}`, error)
  }
}

function restoreFromDisk(id: string): Session {
  const raw = fs.readFileSync(sessionPath(id), 'utf-8')
  const rows = raw.split('\n')
  const lines: ReturnType<typeof parseSessionJsonLine>[] = []
  let lastBindingRow = -1
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (!row.trim()) continue
    try {
      const line = parseSessionJsonLine(row)
      if (line.type === 'workspace_bound') lastBindingRow = index
      lines.push(line)
    } catch (error) {
      const tornTail = index === rows.length - 1 && !raw.endsWith('\n')
      if (tornTail) {
        console.warn(
          `[session] ignored torn final JSONL row for ${id} at line ${index + 1}`,
        )
        truncateTornTail(id, raw)
        break
      }
      throw new Error(
        `Corrupt session transcript ${id} at line ${index + 1}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      )
    }
  }

  const session: Session = {
    id,
    messages: [],
    createdAt: Date.now(),
    readFileState: new Map(),
    permissionMode: createDefaultPermissionMode(),
    additionalWorkingDirectories: [],
    agentType: null,
    hasExitedPlanMode: false,
    needsPlanModeExitAttachment: false,
  }

  const replayed = replayTranscriptMessages(lines)
  session.messages = replayed.messages
  chainTips.set(id, replayed.leafUuid)
  restoreInvokedSkillsFromMessages(session, session.messages)
  session.todos = restoreTodosFromMessages(session.messages)

  for (const line of lines) {
    if (line.type === 'session_created') {
      if (typeof line.createdAt === 'number') {
        session.createdAt = line.createdAt
      }
      if (typeof line.ownerEmail === 'string') {
        session.ownerEmail = line.ownerEmail
      }
      applyModeRow(session, line)
    } else if (line.type === 'mode_changed' || line.type === 'agent_changed') {
      applyModeRow(session, line)
    } else if (line.type === 'session_title') {
      if (typeof line.title === 'string' && line.title.trim()) {
        session.title = line.title.trim()
      }
    } else if (line.type === 'mcp_injected') {
      const servers = line.servers as Record<string, MCPServerHTTP> | undefined
      session.injectedMcpServers =
        servers &&
        typeof servers === 'object' &&
        Object.keys(servers).length > 0
          ? servers
          : undefined
    } else if (line.type === 'instructions_injected') {
      session.injectedInstructions =
        typeof line.instructions === 'string' && line.instructions.trim()
          ? line.instructions
          : undefined
    } else if (line.type === 'workspace_bound') {
      const w = line.workspace
      desktopBindings.set(session, desktopHandle(w))
      if (isWorkspaceHandle(w)) {
        // The session index already located this file; older events may also
        // carry a projectKey, which is ignored like any other diagnostic.
        session.workspace = {
          environmentId: w.environmentId,
          cwd: normalizeWorkspacePath(w.cwd),
        }
      }
    }
  }

  if (lastBindingRow >= 0 && Buffer.byteLength(raw) > LIST_JSONL_HEAD_BYTES) {
    rememberDesktopBinding(session, rows, lastBindingRow)
  }
  for (const migration of replayed.migrations) {
    appendLine(id, {
      type: 'message_uuid_migrated',
      eventIndex: migration.eventIndex,
      uuid: migration.uuid,
      timestamp: Date.now(),
    })
  }

  return session
}

/** Absolute jsonl path for UI / tests (resolves via index). */
export function getSessionTranscriptPath(sessionId: string): string | null {
  const loc =
    getCachedSessionLocation(sessionId) ?? findSessionLocation(sessionId)
  if (!loc) return null
  registerSessionLocation(sessionId, loc)
  return getSessionJsonlPath(sessionId, loc.projectKey, loc.agentHome)
}

export function getSessionDataDirFor(sessionId: string): string {
  return getSessionDataDir(sessionId)
}
