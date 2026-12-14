import * as fs from 'fs'
import * as path from 'path'
import type { IncomingMessage, ServerResponse } from 'http'
import { createWorkspaceRouter } from './workspace/router.js'
import { createSkillsApi } from './skills-api.js'
import { canUseEnvironment, createExecutionRouter } from './routes/execution.js'
import { createCloudWorkspacesRouter } from './routes/cloud-workspaces.js'
import { createCapabilitiesRouter } from './routes/capabilities.js'
import { createMarketplaceRouter } from './marketplace/router.js'
import {
  createExtensionConfigRouter,
  createUserConfigRouter,
} from './user-config/router.js'
import { getDefaultWorkspace } from '../utils/workspace/workspace.js'
import { getCachedSessionLocation } from '../session/paths.js'
import { defaultRegistry } from '../tools.js'
import { registerBuiltinSubagents } from '../tools/AgentTool/index.js'
import { listSlashCommands } from '../commands/dispatcher.js'
import { loadPluginsOverview } from '../commands/slashRegistry.js'
import { answerQuestion } from '../core/brokers/question-broker.js'
import { answerPermission } from '../core/brokers/permission-broker.js'
import { answerPlanApproval } from '../core/brokers/plan-approval-broker.js'
import { getPlanFilePath } from '../utils/plans.js'
import { readBody, sendJSON, setCORS } from './http.js'
import { isBrowserLive } from '../browser/manager.js'
import {
  anyUserHasControl,
  getUserHasControl,
  setUserHasControl,
  setUserHasControlEverywhere,
} from '../browser/session-flags.js'
import { findPrimaryAgent } from '../tools/AgentTool/mergeAgents.js'
import {
  applyPickerDefaultsToSession,
  loadAgentPickerWorkspace,
  loadResolvedAgentPickerForWorkspace,
  pickerAgentTypeError,
  pickerModeError,
} from './agent-picker-workspace.js'
import {
  handlePlanModeTransition,
  isValidExternalMode,
  transitionPermissionMode,
} from '../utils/permissions/permission-mode.js'
import {
  authenticateRequest,
  getUsersRoot,
  isSuperUser,
  AuthError,
  type AuthedRequest,
} from './auth/identity.js'
import {
  resolveAgentHome,
  runWithRequestScope,
} from '../utils/workspace/request-scope.js'
import {
  clearMcpCredentials,
  mcpCredentialsPath,
} from '../services/mcp/oauth.js'
import { isHttpServerConfig } from '../services/mcp/transport.js'
import { serveStaticFile } from './static.js'
import { stripMountPath } from './public-base.js'
import {
  getMCPManagerForServers,
  initMcpLifecycle,
  invalidateMCPManagersForCwd,
} from '../services/mcp/lifecycle.js'
import {
  filterHttpMCPServers,
  getSafeMCPServerMetadata,
} from '../services/mcp/policy.js'
import { getLspStatusForCwd } from '../services/lsp/manager.js'
import { getExecutionPlane } from '../execution/bootstrap.js'
import { ShellFsPort } from '../execution/shell-fs.js'
import { isCloudWorkspacesEnabled } from '../execution/providers/cloud/config.js'
import { WorkerExecutionBackend } from '../execution/worker-execution-backend.js'
import { resolveWorkspaceContext } from '../services/cloud-workspaces/turn-scope.js'
import { initCodePlugins } from '../services/plugins/index.js'
import { bumpUserConfigGeneration } from '../services/user-config-generation.js'
import { handleChat } from './routes/chat.js'
import { handleScheduledTasks } from './routes/scheduled-tasks.js'
import {
  handleWorkspaceReset,
  isWorkspaceResetting,
} from './routes/workspace-reset.js'
import { handleSessionLive } from './session-live.js'
import { handleSessionQueue } from './routes/session-queue.js'
import { handleSessionRewind } from './routes/session-rewind.js'
import { handleSessionSubagents } from './routes/session-subagents.js'
import {
  handleMcpActions,
  handleMcpOAuthCallback,
  listMcpPromptEntries,
} from './routes/mcp.js'
import { runAgent } from '../core/agent.js'
import { abortTool } from '../core/tool-abort-registry.js'
import {
  attachDurableRunStream,
  cancelActiveRunForSession,
  cancelDurableRun,
  getActiveRunForSession,
  getDurableRunState,
} from '../services/runs/run-manager.js'
import {
  getSafeSettings,
  getScopedMCPServer,
  mergeMCPServerEdit,
  parseWritableScope,
  patchSettings,
  resolveEffectiveSettings,
  setMCPServer,
  validateMCPRemoval,
} from '../utils/settings/manager.js'
import {
  resolveSettingsRequestCwd,
  resolveStatusWorkspaceHandle,
} from './request-cwd.js'
import {
  createSession,
  getSession,
  listSessions,
  deleteSession,
  appendModeChange,
  appendAgentChange,
  canAccessSession,
  canMutateSession,
} from './session.js'
import { sessionHistoryForUI } from './session-ui.js'
import type {
  RouterOptions,
  MCPServerConfig,
  AppConfig,
} from '../core/types.js'
import { isAuthEnabled } from '../utils/env.js'
import { desktopRequestGate } from './auth/desktop.js'

registerBuiltinSubagents(defaultRegistry)
initCodePlugins(defaultRegistry).catch(err => {
  console.error(`[plugins] code plugin init failed: ${err.message}`)
})
initMcpLifecycle()

async function getMCPStatusForCwd(
  cwd: string,
  mcpServers: Record<string, import('../core/types.js').MCPServerConfig>,
) {
  const manager = await getMCPManagerForServers(cwd, mcpServers)
  return manager.getStatus()
}

export function createRouter({ staticDir }: RouterOptions) {
  const allowDesktopRequest = desktopRequestGate(process.env)
  const workspaceRouter = createWorkspaceRouter({
    root: getDefaultWorkspace(),
    resolveRoot: req => {
      const authed = req as AuthedRequest
      if (isSuperUser(authed.user)) return getUsersRoot()
      return authed.userWorkspace
    },
    resolveRemotePreview: async (req, environmentId) => {
      if (!canUseEnvironment(req, environmentId)) return null
      const plane = getExecutionPlane()
      const environment = await plane.registry
        .resolve(environmentId)
        .catch(() => null)
      if (!environment || environment.kind === 'local') return null
      const port = await plane.workspaces.ensureFs(environmentId)
      if (!(port instanceof ShellFsPort)) return null
      return {
        port,
        workspaceRoot: environment.defaultCwd || '~',
      }
    },
  })
  const skillsApi = createSkillsApi({ runAgent })
  const executionRouter = createExecutionRouter()
  const cloudWorkspacesRouter = createCloudWorkspacesRouter()
  const capabilitiesRouter = createCapabilitiesRouter()
  const marketplaceRouter = createMarketplaceRouter()
  const userConfigRouter = createUserConfigRouter()
  const extensionConfigRouter = createExtensionConfigRouter()

  return async (req: IncomingMessage, res: ServerResponse) => {
    setCORS(res, req)

    req.url = stripMountPath(req.url)
    const { method, url } = req
    if (method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (method === 'GET' && url === '/health') {
      sendJSON(res, 200, { status: 'ok' })
      return
    }

    // The OAuth provider sends the user's browser here without our token.
    if (await handleMcpOAuthCallback(req, res)) return

    if (allowDesktopRequest && !allowDesktopRequest(req.headers)) {
      sendJSON(res, 401, { error: 'Desktop session required' })
      return
    }

    // ── Auth gate (only when AUTH_ENABLED=true) ──────────────────────────
    // Verifies the bearer token and pins `req.userWorkspace`. Everything
    // below this line is protected; `/health` and OPTIONS above are not.
    // Under AUTH, bind logical agent HOME (ALS) once for the whole request.
    const authed = req as AuthedRequest
    if (isAuthEnabled()) {
      try {
        authenticateRequest(authed)
      } catch (e) {
        const err = e as AuthError
        sendJSON(res, err.statusCode ?? 401, { error: err.message })
        return
      }
      if (!authed.userWorkspace) {
        sendJSON(res, 500, { error: 'Auth succeeded without user workspace' })
        return
      }
      if (
        url !== '/workspace/reset' &&
        isWorkspaceResetting(authed.userWorkspace)
      ) {
        sendJSON(res, 423, { error: 'Workspace reset in progress' })
        return
      }
      return runWithRequestScope(
        {
          agentHome: authed.userWorkspace,
          cwd: authed.userWorkspace,
        },
        () => handleProtected(),
      )
    }

    return handleProtected()

    async function handleProtected() {
      if (capabilitiesRouter(req, res)) return

      if (method === 'GET' && url?.startsWith('/slash-commands')) {
        const query = new URLSearchParams(url.split('?')[1] ?? '')
        const workspace = query.get('workspace')
        const cwd =
          authed.userWorkspace ??
          (workspace && fs.existsSync(workspace)
            ? path.resolve(workspace)
            : getDefaultWorkspace())
        try {
          const [entries, mcpPrompts] = await Promise.all([
            listSlashCommands(cwd),
            listMcpPromptEntries(cwd),
          ])
          sendJSON(res, 200, {
            workspace: cwd,
            entries: [...entries, ...mcpPrompts],
          })
        } catch (e) {
          sendJSON(res, 500, { error: (e as Error).message })
        }
        return
      }

      if (method === 'GET' && url?.startsWith('/plugins')) {
        const query = new URLSearchParams(url.split('?')[1] ?? '')
        const workspace = query.get('workspace')
        const cwd =
          authed.userWorkspace ??
          (workspace && fs.existsSync(workspace)
            ? path.resolve(workspace)
            : getDefaultWorkspace())
        try {
          const overview = await loadPluginsOverview(cwd)
          sendJSON(res, 200, { workspace: cwd, ...overview })
        } catch (e) {
          sendJSON(res, 500, { error: (e as Error).message })
        }
        return
      }

      if (
        method === 'GET' &&
        (url === '/browser/lock' || url?.startsWith('/browser/lock?'))
      ) {
        const query = new URLSearchParams((url ?? '').split('?')[1] ?? '')
        const sessionId = query.get('session_id') ?? undefined
        sendJSON(res, 200, {
          live: isBrowserLive(sessionId),
          userHasControl: sessionId
            ? getUserHasControl(sessionId)
            : anyUserHasControl(),
        })
        return
      }

      if (
        method === 'POST' &&
        (url === '/browser/lock' || url?.startsWith('/browser/lock?'))
      ) {
        const body = await readBody(req)
        if (typeof body.userHasControl !== 'boolean') {
          sendJSON(res, 400, { error: 'userHasControl must be a boolean' })
          return
        }
        const sessionId =
          (typeof body.session_id === 'string' && body.session_id) ||
          new URLSearchParams((url ?? '').split('?')[1] ?? '').get(
            'session_id',
          ) ||
          undefined
        if (sessionId) setUserHasControl(body.userHasControl, sessionId)
        else setUserHasControlEverywhere(body.userHasControl)
        sendJSON(res, 200, {
          live: isBrowserLive(sessionId),
          userHasControl: sessionId
            ? getUserHasControl(sessionId)
            : anyUserHasControl(),
        })
        return
      }

      if (await handleWorkspaceReset(req, res)) return
      if (await handleScheduledTasks(req, res)) return
      // Before workspaceRouter: its `/workspace` prefix also matches `/workspaces`.
      if (await cloudWorkspacesRouter(req, res)) return
      if (await workspaceRouter(req, res)) return
      if (await userConfigRouter(req, res)) return
      if (await extensionConfigRouter(req, res)) return
      if (await marketplaceRouter(req, res)) return
      if (await skillsApi(req, res)) return
      if (await executionRouter(req, res)) return

      if (method === 'POST' && url === '/sessions') {
        let workspace: string | undefined
        try {
          const body = await readBody(req)
          if (typeof body.workspace === 'string' && body.workspace.length > 0) {
            workspace = body.workspace
          }
        } catch {
          // empty body ok
        }
        const session = createSession(authed.user?.email)
        const cwd =
          authed.userWorkspace ??
          (workspace && fs.existsSync(workspace)
            ? path.resolve(workspace)
            : getDefaultWorkspace())
        try {
          const picker = await loadResolvedAgentPickerForWorkspace(
            session.workspace,
            cwd,
          )
          applyPickerDefaultsToSession(session, picker)
        } catch (e) {
          console.warn(
            `[server] apply picker defaults failed: ${(e as Error).message}`,
          )
        }
        console.log(`[server] new session: ${session.id}`)
        sendJSON(res, 200, {
          session_id: session.id,
          mode: session.permissionMode.mode,
          agentType: session.agentType ?? null,
        })
        return
      }
      if (method === 'GET' && url === '/sessions') {
        // SSO: regular users see only their sessions; super see all.
        const owner =
          isAuthEnabled() && !isSuperUser(authed.user)
            ? authed.user?.email
            : undefined
        sendJSON(res, 200, {
          sessions: listSessions(owner),
          view_all: isSuperUser(authed.user),
        })
        return
      }
      if (method === 'DELETE' && url?.startsWith('/sessions/')) {
        const id = url.split('/sessions/')[1]
        const session = getSession(id)
        // 404 (not 403) when the caller can't see it — don't leak existence.
        // Super may view any session but may only delete their own.
        if (
          session &&
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        if (
          session &&
          !canMutateSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 403, { error: "Cannot delete another user's session" })
          return
        }
        const activeRun = session
          ? getActiveRunForSession(
              session.id,
              getCachedSessionLocation(session.id)?.agentHome ??
                authed.userWorkspace,
            )
          : null
        if (activeRun) {
          sendJSON(res, 409, {
            error: 'Cancel the active Run before deleting this Session',
            run_id: activeRun.runId,
            status: activeRun.status,
          })
          return
        }
        if (!(await deleteSession(id))) {
          sendJSON(res, 409, {
            error: 'Session is still busy. Retry deletion shortly.',
            retryable: true,
          })
          return
        }
        sendJSON(res, 200, { deleted: id })
        return
      }
      if (handleSessionLive(req, res)) return
      if (await handleSessionQueue(req, res)) return
      if (await handleSessionRewind(req, res)) return
      if (handleSessionSubagents(req, res)) return
      if (method === 'GET' && url?.match(/^\/sessions\/[^/]+\/messages$/)) {
        const id = url.split('/sessions/')[1].split('/messages')[0]
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        const activeRun = getActiveRunForSession(
          id,
          getCachedSessionLocation(id)?.agentHome ?? authed.userWorkspace,
        )
        sendJSON(res, 200, {
          messages: sessionHistoryForUI(session, !!activeRun),
          mode: session.permissionMode?.mode ?? 'agent',
          agentType: session.agentType ?? null,
          active_run: activeRun
            ? {
                run_id: activeRun.runId,
                status: activeRun.status,
                last_seq: activeRun.lastSeq,
                checkpoint_seq: activeRun.checkpointSeq,
              }
            : null,
        })
        return
      }

      // Browser screenshots written by the browser_* tools. The filename pattern
      // is the whole defence against traversal — it admits nothing but the
      // `<toolCallId>.<ext>` names attachScreenshot writes.
      const shotMatch = url?.match(/^\/sessions\/([^/]+)\/browser\/([^/]+)$/)
      if (method === 'GET' && shotMatch) {
        const id = decodeURIComponent(shotMatch[1]!)
        const file = decodeURIComponent(shotMatch[2]!)
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role) ||
          !/^[A-Za-z0-9_-]+\.(png|jpeg)$/.test(file)
        ) {
          sendJSON(res, 404, { error: 'Not found' })
          return
        }
        const { getBrowserLogsSessionDir, requireSessionLocation } =
          await import('../session/paths.js')
        const fsp = await import('fs/promises')
        try {
          const location = requireSessionLocation(id)
          const buf = await fsp.readFile(
            path.join(getBrowserLogsSessionDir(id, location.agentHome), file),
          )
          res.writeHead(200, {
            'content-type': file.endsWith('.png') ? 'image/png' : 'image/jpeg',
            'cache-control': 'private, max-age=31536000, immutable',
          })
          res.end(buf)
        } catch {
          sendJSON(res, 404, { error: 'Not found' })
        }
        return
      }

      // User chat attachments (claim-check; see utils/chat-uploads.ts).
      const uploadGetMatch = url?.match(
        /^\/sessions\/([^/]+)\/uploads\/([^/?]+)(?:\?.*)?$/,
      )
      if (method === 'GET' && uploadGetMatch) {
        const id = decodeURIComponent(uploadGetMatch[1]!)
        const file = decodeURIComponent(uploadGetMatch[2]!)
        const {
          CHAT_UPLOAD_ANY_FILE_RE,
          CHAT_UPLOAD_FILE_RE,
          mimeFromUploadFileName,
          resolveChatUploadFileAbs,
        } = await import('../utils/chat-uploads.js')
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role) ||
          !CHAT_UPLOAD_ANY_FILE_RE.test(file)
        ) {
          sendJSON(res, 404, { error: 'Not found' })
          return
        }
        const uploadPath = resolveChatUploadFileAbs(id, file)
        if (!uploadPath) {
          sendJSON(res, 404, { error: 'Not found' })
          return
        }
        try {
          const stat = await fs.promises.stat(uploadPath)
          if (!stat.isFile()) throw new Error('Not a file')
          // Only images render inline. Anything else (html, svg, pdf) is a
          // stored-XSS vector when served from the app origin, so force a
          // download with an opaque type.
          const isImage = CHAT_UPLOAD_FILE_RE.test(file)
          const headers: Record<string, string> = {
            'content-type': isImage
              ? mimeFromUploadFileName(file)
              : 'application/octet-stream',
            'cache-control': 'private, max-age=31536000, immutable',
            'x-content-type-options': 'nosniff',
            'content-length': String(stat.size),
          }
          if (!isImage) {
            headers['content-disposition'] =
              `attachment; filename="${file.replace(/"/g, '')}"`
          }
          res.writeHead(200, headers)
          const stream = fs.createReadStream(uploadPath)
          stream.on('error', () => res.destroy())
          res.on('close', () => stream.destroy())
          stream.pipe(res)
        } catch {
          sendJSON(res, 404, { error: 'Not found' })
        }
        return
      }

      const uploadPostMatch = url?.match(/^\/sessions\/([^/]+)\/uploads$/)
      if (method === 'POST' && uploadPostMatch) {
        const id = decodeURIComponent(uploadPostMatch[1]!)
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        const { handleSessionChatUploads } =
          await import('./routes/chat-uploads.js')
        await handleSessionChatUploads(req, res, id)
        return
      }

      // Create session (optional) + upload images in one shot for first message.
      // Client may pass ?session_id= — compare pathname only (same as /chat).
      if (method === 'POST' && url?.split('?')[0] === '/chat/uploads') {
        let sessionIdBody: string | undefined
        // Content-Type is multipart — session_id may arrive as a form field after
        // multer parses. Prefer query ?session_id= for early binding.
        try {
          const u = new URL(req.url || '', 'http://localhost')
          const q = u.searchParams.get('session_id')
          if (q) sessionIdBody = q
        } catch {
          /* ignore */
        }
        let session =
          sessionIdBody && getSession(sessionIdBody)
            ? getSession(sessionIdBody)
            : null
        if (
          session &&
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        if (!session) {
          session = createSession(authed.user?.email)
          console.log(`[server] new session (chat upload): ${session.id}`)
        }
        const { handleSessionChatUploads } =
          await import('./routes/chat-uploads.js')
        await handleSessionChatUploads(req, res, session.id)
        return
      }

      // Background tasks: shells and agents
      const tasksListMatch = url?.match(/^\/sessions\/([^/]+)\/tasks$/)
      if (method === 'GET' && tasksListMatch) {
        const id = tasksListMatch[1]!
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        const { listSessionTasks } = await import('../utils/task/framework.js')
        const { isLocalAgentTask } =
          await import('../tasks/LocalAgentTask/LocalAgentTask.js')
        const tasks = listSessionTasks(id).map(t => ({
          id: t.id,
          type: t.type,
          status: t.status,
          description: t.description,
          startTime: t.startTime,
          endTime: t.endTime,
          outputFile: t.outputFile,
          command:
            'command' in t ? (t as { command?: string }).command : undefined,
          ...(isLocalAgentTask(t)
            ? {
                agentType: t.agentType,
                activity: t.progress?.lastActivity,
                toolUses: t.progress?.toolUseCount ?? 0,
              }
            : {}),
        }))
        sendJSON(res, 200, { tasks })
        return
      }
      const taskStopMatch = url?.match(
        /^\/sessions\/([^/]+)\/tasks\/([^/]+)\/stop$/,
      )
      if (method === 'POST' && taskStopMatch) {
        const id = taskStopMatch[1]!
        const taskId = taskStopMatch[2]!
        const session = getSession(id)
        if (
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Session not found' })
          return
        }
        try {
          const { resolveExecutionBackend } =
            await import('../execution/resolve-backend.js')
          const { stopTask } = await import('../tasks/stopTask.js')
          const { getTask } = await import('../utils/task/framework.js')
          // Only a shell is stopped through the worker.
          const execution =
            getTask(id, taskId)?.type === 'local_bash'
              ? await resolveExecutionBackend(session)
              : undefined
          const result = await stopTask(id, taskId, execution)
          sendJSON(res, 200, result)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          sendJSON(res, 400, { error: msg })
        }
        return
      }

      if (method === 'GET' && url?.startsWith('/settings')) {
        const cwd = resolveSettingsRequestCwd(authed, url)
        const effective = await resolveEffectiveSettings(cwd)
        const ssoMode = isAuthEnabled() && !!authed.userWorkspace
        // Hide absolute managed (policy) paths from SSO tenants — same idea as
        // not exposing enterprise policy file locations in the product UI.
        const sources = ssoMode
          ? effective.sources.map(s =>
              s.scope === 'managed' ? { ...s, path: '[managed]' } : s,
            )
          : effective.sources
        sendJSON(res, 200, {
          ...getSafeSettings(effective),
          cwd,
          sources,
          validationErrors: effective.validationErrors,
          userDir: effective.userDir,
          projectDir: effective.projectDir,
          managedDir: ssoMode ? undefined : effective.managedDir,
          settingsPath: effective.projectPath,
          mcpMetadata: getSafeMCPServerMetadata(
            effective.effectiveMcpServers,
            effective.mcpProvenance,
          ),
          mcpStatus: await getMCPStatusForCwd(
            cwd,
            effective.effectiveMcpServers,
          ),
        })
        return
      }
      if (method === 'PATCH' && url === '/settings/models') {
        try {
          const body = await readBody(req)
          const cwd = resolveSettingsRequestCwd(authed, url)
          const scope = parseWritableScope(body.scope, {
            ssoMode: isAuthEnabled() && !!authed.userWorkspace,
          })
          const modelsPatch = { ...(body as Record<string, unknown>) }
          delete modelsPatch.scope
          const resolved = patchSettings(cwd, scope, {
            models: modelsPatch as unknown as AppConfig['models'],
          })
          const safe = getSafeSettings(resolved)
          sendJSON(res, 200, {
            models: safe.models,
            scope,
            sources: resolved.sources,
          })
        } catch (e) {
          sendJSON(res, 400, { error: (e as Error).message })
        }
        return
      }
      if (method === 'PATCH' && url === '/settings/mcp') {
        try {
          const body = await readBody(req)
          const action = body.action as string
          const cwd = resolveSettingsRequestCwd(authed, url)
          const scope = parseWritableScope(body.scope, {
            ssoMode: isAuthEnabled() && !!authed.userWorkspace,
          })
          let resolved = await resolveEffectiveSettings(cwd)

          if (action === 'add') {
            const name = body.name as string
            const config = body.config as MCPServerConfig
            if (!name || !config) {
              sendJSON(res, 400, { error: "Missing 'name' and/or 'config'" })
              return
            }
            if (
              isCloudWorkspacesEnabled() &&
              filterHttpMCPServers({ [name]: config }).dropped.length > 0
            ) {
              sendJSON(res, 400, {
                error:
                  'Cloud workspaces only support HTTP or SSE MCP servers with an http(s) URL',
              })
              return
            }
            setMCPServer(cwd, scope, name, config)
          } else if (action === 'update') {
            const name = body.name as string
            const edit = body.config as Record<string, unknown> | undefined
            if (!name || !edit || typeof edit !== 'object') {
              sendJSON(res, 400, { error: "Missing 'name' and/or 'config'" })
              return
            }
            if (typeof body.scope !== 'string') {
              sendJSON(res, 400, {
                error: "Editing an MCP server requires its exact 'scope'",
              })
              return
            }
            const conflict = validateMCPRemoval(
              resolved.mcpProvenance,
              name,
              scope,
            )
            if (conflict) {
              sendJSON(res, conflict.status, { error: conflict.error })
              return
            }
            const saved = getScopedMCPServer(cwd, scope, name)
            if (!saved) {
              sendJSON(res, 404, { error: 'MCP server not found' })
              return
            }
            const next = mergeMCPServerEdit(saved, edit)
            if (
              isCloudWorkspacesEnabled() &&
              filterHttpMCPServers({ [name]: next }).dropped.length > 0
            ) {
              sendJSON(res, 400, {
                error:
                  'Cloud workspaces only support HTTP or SSE MCP servers with an http(s) URL',
              })
              return
            }
            setMCPServer(cwd, scope, name, next)
            // A sign-in belongs to the old endpoint.
            if (
              isHttpServerConfig(saved) &&
              (!isHttpServerConfig(next) || next.url !== saved.url)
            ) {
              clearMcpCredentials(
                mcpCredentialsPath(resolveAgentHome(), name, saved.url),
              )
            }
          } else if (action === 'remove') {
            const name = body.name as string
            if (!name) {
              sendJSON(res, 400, { error: "Missing 'name'" })
              return
            }
            if (typeof body.scope !== 'string') {
              sendJSON(res, 400, {
                error: "Removing an MCP server requires its exact 'scope'",
              })
              return
            }
            const conflict = validateMCPRemoval(
              resolved.mcpProvenance,
              name,
              scope,
            )
            if (conflict) {
              sendJSON(res, conflict.status, { error: conflict.error })
              return
            }
            setMCPServer(cwd, scope, name, null)
            // A removed server's sign-in goes with it.
            const removed = resolved.effectiveMcpServers[name]
            if (removed && isHttpServerConfig(removed)) {
              clearMcpCredentials(
                mcpCredentialsPath(resolveAgentHome(), name, removed.url),
              )
            }
          } else {
            sendJSON(res, 400, {
              error: "action must be 'add', 'update' or 'remove'",
            })
            return
          }

          await bumpUserConfigGeneration()
          invalidateMCPManagersForCwd(cwd)
          resolved = await resolveEffectiveSettings(cwd)
          sendJSON(res, 200, {
            configs: getSafeMCPServerMetadata(
              resolved.effectiveMcpServers,
              resolved.mcpProvenance,
            ),
            mcpStatus: await getMCPStatusForCwd(
              cwd,
              resolved.effectiveMcpServers,
            ),
            scope,
            sources: resolved.sources,
          })
        } catch (e) {
          sendJSON(res, 400, { error: (e as Error).message })
        }
        return
      }

      if (await handleMcpActions(req, res)) return

      if (method === 'GET' && url?.startsWith('/mcp')) {
        const cwd = resolveSettingsRequestCwd(authed, url)
        const effective = await resolveEffectiveSettings(cwd)
        sendJSON(res, 200, {
          servers: await getMCPStatusForCwd(cwd, effective.effectiveMcpServers),
          configs: getSafeMCPServerMetadata(
            effective.effectiveMcpServers,
            effective.mcpProvenance,
          ),
        })
        return
      }

      if (method === 'GET' && url?.startsWith('/lsp')) {
        let handle
        try {
          handle = resolveStatusWorkspaceHandle(authed, url)
        } catch (error) {
          sendJSON(res, 400, { error: (error as Error).message })
          return
        }
        if (!canUseEnvironment(authed, handle.environmentId)) {
          sendJSON(res, 404, { error: 'Environment not found' })
          return
        }
        let settingsCwd: string
        try {
          settingsCwd = resolveWorkspaceContext(handle, handle.cwd).settingsCwd
        } catch (error) {
          sendJSON(res, 500, { error: (error as Error).message })
          return
        }
        const effective = await resolveEffectiveSettings(settingsCwd)
        let servers = getLspStatusForCwd(
          settingsCwd,
          effective.config.lspServers,
        )
        // Live LSP state lives inside the Worker (not the HTTP process). Prefer
        // the exact environment + cwd runtime so identical remote paths cannot
        // leak status across Cloud workspaces or SSH hosts.
        try {
          const runtime = getExecutionPlane().runtimes.get(handle)
          if (runtime) {
            const backend = new WorkerExecutionBackend(
              handle.environmentId,
              runtime,
              handle.environmentId === 'local' ? 'local' : 'posix',
              handle.cwd,
              effective.config.lspServers,
            )
            try {
              const live = await backend.lspListStatus()
              if (live.length > 0) {
                servers = live.map(s => ({
                  name: s.name,
                  state: s.state as (typeof servers)[number]['state'],
                  command: s.command,
                  args: s.args,
                  extensions: s.extensions,
                  languages: s.languages,
                  error: s.error,
                }))
              }
            } finally {
              backend.dispose()
            }
          }
        } catch {
          // Keep control-plane peek / configured stopped rows.
        }
        sendJSON(res, 200, {
          workspace: handle.cwd,
          environmentId: handle.environmentId,
          servers,
          runningCount: servers.filter(s => s.state === 'running').length,
        })
        return
      }

      if (method === 'POST' && url === '/plan/approve') {
        try {
          const body = await readBody(req)
          const requestId = body.request_id as string
          const approved = body.approved as boolean
          const editedPlan = body.edited_plan as string | undefined
          const targetMode = body.target_mode as string | undefined
          const reason = body.reason as string | undefined

          if (!requestId || typeof approved !== 'boolean') {
            sendJSON(res, 400, { error: "Missing 'request_id' or 'approved'" })
            return
          }

          const ok = answerPlanApproval(requestId, {
            approved,
            editedPlan,
            targetMode:
              targetMode === 'ask' || targetMode === 'agent'
                ? targetMode
                : 'agent',
            reason,
          })
          sendJSON(
            res,
            ok ? 200 : 404,
            ok
              ? { ok: true }
              : { error: 'No pending plan approval with that id' },
          )
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url === '/session/mode') {
        try {
          const body = await readBody(req)
          const sessionId = body.session_id as string
          const mode = body.mode as string
          const workspace = body.workspace as string | undefined

          if (!sessionId || !isValidExternalMode(mode)) {
            sendJSON(res, 400, {
              error: "Missing 'session_id' or valid 'mode'",
            })
            return
          }

          const session = getSession(sessionId)
          if (
            !session ||
            !canAccessSession(session, authed.user?.email, authed.user?.role)
          ) {
            sendJSON(res, 404, { error: 'Session not found' })
            return
          }

          const cwd =
            session.workspace?.cwd ??
            authed.userWorkspace ??
            (workspace && fs.existsSync(workspace)
              ? path.resolve(workspace)
              : getDefaultWorkspace())

          const from = session.permissionMode.mode
          if (from !== mode) {
            const picker = await loadResolvedAgentPickerForWorkspace(
              session.workspace,
              cwd,
            )
            const modeErr = pickerModeError(picker, mode)
            if (modeErr) {
              sendJSON(res, 400, { error: modeErr })
              return
            }
            handlePlanModeTransition(from, mode, session)
            session.permissionMode = transitionPermissionMode(
              from,
              mode,
              session.permissionMode,
            )
            // Ask/Plan clear main-thread specialist (P0 UX).
            if (mode === 'ask' || mode === 'plan') {
              session.agentType = null
            }
            appendModeChange(sessionId, session)
          }

          sendJSON(res, 200, {
            mode: session.permissionMode.mode,
            agentType: session.agentType ?? null,
            planFilePath: getPlanFilePath(session, cwd),
          })
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url === '/session/agent') {
        try {
          const body = await readBody(req)
          const sessionId = body.session_id as string
          const agentTypeRaw = body.agentType
          const workspace = body.workspace as string | undefined

          if (!sessionId) {
            sendJSON(res, 400, { error: "Missing 'session_id'" })
            return
          }
          if (
            agentTypeRaw !== null &&
            agentTypeRaw !== undefined &&
            typeof agentTypeRaw !== 'string'
          ) {
            sendJSON(res, 400, {
              error: "'agentType' must be a string or null",
            })
            return
          }

          const session = getSession(sessionId)
          if (
            !session ||
            !canAccessSession(session, authed.user?.email, authed.user?.role)
          ) {
            sendJSON(res, 404, { error: 'Session not found' })
            return
          }

          const cwd =
            session.workspace?.cwd ??
            authed.userWorkspace ??
            (workspace && fs.existsSync(workspace)
              ? path.resolve(workspace)
              : getDefaultWorkspace())

          const nextType =
            agentTypeRaw === undefined ||
            agentTypeRaw === null ||
            agentTypeRaw === ''
              ? null
              : (agentTypeRaw as string)

          const pickerWorkspace = await loadAgentPickerWorkspace(
            session.workspace,
            cwd,
          )
          if (nextType !== null) {
            const profile = findPrimaryAgent(
              pickerWorkspace.contributions.agents.activeAgents,
              nextType,
            )
            if (!profile) {
              sendJSON(res, 400, {
                error: `Unknown or non-primary agentType '${nextType}'`,
              })
              return
            }
          }

          const picker = pickerWorkspace.picker
          const typeErr = pickerAgentTypeError(picker, nextType)
          if (typeErr) {
            sendJSON(res, 400, { error: typeErr })
            return
          }

          const prev = session.agentType ?? null
          const prevMode = session.permissionMode.mode
          session.agentType = nextType

          // Selecting a specialist forces Agent permission mode on the main thread.
          if (nextType !== null && session.permissionMode.mode !== 'agent') {
            const from = session.permissionMode.mode
            handlePlanModeTransition(from, 'agent', session)
            session.permissionMode = transitionPermissionMode(
              from,
              'agent',
              session.permissionMode,
            )
          }

          if (prev !== nextType || prevMode !== session.permissionMode.mode) {
            appendAgentChange(sessionId, session)
          }

          sendJSON(res, 200, {
            agentType: session.agentType ?? null,
            mode: session.permissionMode.mode,
            planFilePath: getPlanFilePath(session, cwd),
          })
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url === '/ask_user_question/answer') {
        try {
          const body = await readBody(req)
          const id = body.id as string
          const answers = body.answers as Record<string, string> | undefined
          const annotations = body.annotations as
            Record<string, { preview?: string; notes?: string }> | undefined
          if (!id || !answers || typeof answers !== 'object') {
            sendJSON(res, 400, { error: "Missing 'id' or 'answers' object" })
            return
          }
          const ok = answerQuestion(id, { answers, annotations })
          sendJSON(
            res,
            ok ? 200 : 404,
            ok ? { ok: true } : { error: 'No pending question with that id' },
          )
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url === '/can_use_tool/answer') {
        try {
          const body = await readBody(req)
          const id = body.id as string
          const raw = body.decision as string | undefined
          const decision =
            raw === 'always' || raw === 'allow' || raw === 'reject' ? raw : null
          if (!id || !decision) {
            sendJSON(res, 400, { error: "Missing 'id' or 'decision'" })
            return
          }
          const ok = answerPermission(id, {
            behavior: decision === 'reject' ? 'deny' : decision,
          })
          sendJSON(
            res,
            ok ? 200 : 404,
            ok ? { ok: true } : { error: 'No pending permission with that id' },
          )
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      const runPath = (url ?? '').split('?')[0]
      const runMatch = runPath.match(/^\/runs\/([^/]+)(?:\/(stream|cancel))?$/)
      if (runMatch) {
        const runId = decodeURIComponent(runMatch[1]!)
        const action = runMatch[2]
        const state = getDurableRunState(runId)
        const session = state
          ? getSession(state.sessionId, { agentHome: state.agentHome })
          : null
        if (
          !state ||
          !session ||
          !canAccessSession(session, authed.user?.email, authed.user?.role)
        ) {
          sendJSON(res, 404, { error: 'Run not found' })
          return
        }

        if (method === 'GET' && action === 'stream') {
          const query = new URLSearchParams((url ?? '').split('?')[1] ?? '')
          const header = req.headers['last-event-id']
          const headerValue = Array.isArray(header) ? header[0] : header
          const rawAfter = query.get('after_seq') ?? headerValue ?? '0'
          const parsedAfter = Number.parseInt(rawAfter, 10)
          const afterSeq =
            Number.isFinite(parsedAfter) && parsedAfter >= 0 ? parsedAfter : 0
          const attached = attachDurableRunStream(
            runId,
            res,
            afterSeq,
            {},
            state.agentHome,
          )
          if (!attached) sendJSON(res, 404, { error: 'Run not found' })
          return
        }

        if (method === 'POST' && action === 'cancel') {
          const ok = cancelDurableRun(runId, state.agentHome)
          sendJSON(
            res,
            ok ? 200 : 409,
            ok
              ? { ok: true, run_id: runId }
              : { error: 'Run is not active', run_id: runId },
          )
          return
        }

        if (method === 'GET' && !action) {
          const {
            agentHome: _agentHome,
            ownerEmail: _ownerEmail,
            ownerRole: _ownerRole,
            requestPayload: _requestPayload,
            cancelRequestedAt: _cancelRequestedAt,
            ...publicState
          } = state
          sendJSON(res, 200, publicState)
          return
        }
      }

      if (method === 'POST' && url === '/tool/abort') {
        try {
          const body = await readBody(req)
          const sessionId = body.session_id as string
          const toolUseId = (body.tool_use_id ?? body.toolCallId) as string
          if (!sessionId || !toolUseId) {
            sendJSON(res, 400, {
              error: "Missing 'session_id' or 'tool_use_id'",
            })
            return
          }
          const session = getSession(sessionId)
          const requesterEmail = (req as AuthedRequest).user?.email
          if (
            !session ||
            !canAccessSession(
              session,
              requesterEmail,
              (req as AuthedRequest).user?.role,
            )
          ) {
            sendJSON(res, 404, { error: `Session not found: ${sessionId}` })
            return
          }
          const ok = abortTool(sessionId, toolUseId)
          sendJSON(
            res,
            ok ? 200 : 404,
            ok ? { ok: true } : { error: 'No running tool with that id' },
          )
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url === '/chat/cancel') {
        try {
          const body = await readBody(req)
          const sessionId = body.session_id as string
          if (!sessionId) {
            sendJSON(res, 400, { error: "Missing 'session_id'" })
            return
          }
          const session = getSession(sessionId)
          const requesterEmail = (req as AuthedRequest).user?.email
          if (
            !session ||
            !canAccessSession(
              session,
              requesterEmail,
              (req as AuthedRequest).user?.role,
            )
          ) {
            sendJSON(res, 404, { error: `Session not found: ${sessionId}` })
            return
          }
          const cancelled = cancelActiveRunForSession(sessionId)
          sendJSON(res, 200, {
            ok: cancelled.ok,
            session_id: sessionId,
            ...(cancelled.runId ? { run_id: cancelled.runId } : {}),
          })
        } catch {
          sendJSON(res, 400, { error: 'Invalid JSON' })
        }
        return
      }

      if (method === 'POST' && url?.split('?')[0] === '/chat') {
        await handleChat(req, res, runAgent)
        return
      }

      if (staticDir && serveStaticFile(req, res, staticDir)) return

      sendJSON(res, 404, { error: 'Not found' })
    } // handleProtected
  }
}
