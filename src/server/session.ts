/**
 * HTTP-facing session helpers. Persistence lives in `src/session/`;
 * access control stays here because it depends on server auth.
 */
import type { Session } from '../core/types.js'
import { listSessions } from '../session/index.js'
import {
  isSuperRole,
  isSuperUser,
  type AuthedRequest,
} from './auth/identity.js'
import type { RuntimeProfile } from './routes/capabilities.js'
import { isAuthEnabled } from '../utils/env.js'
import { normalizeWorkspacePath } from '../utils/workspace/path.js'

export {
  getToolResultFilePath,
  tryBeginTurn,
  endTurn,
  listActiveTurnSessionIds,
  getActiveTurnAgentHome,
  createSession,
  getSession,
  setSessionTitle,
  setSessionWorkspace,
  listSessions,
  deleteSession,
  forgetSession,
  appendMessage,
  appendCompaction,
  appendModeChange,
  appendAgentChange,
  setInjectedMcpServers,
  setInjectedInstructions,
  getSessionTranscriptPath,
} from '../session/index.js'

/** The super view widens history access, never access to desktop paths. */
export function sessionListForRequest(
  req: AuthedRequest,
  profile: RuntimeProfile,
) {
  if (!isAuthEnabled()) {
    const viewer = profile === 'desktop' ? {} : undefined
    return { sessions: listSessions(undefined, viewer), view_all: false }
  }
  if (!req.user?.email || !req.userWorkspace) {
    return { sessions: [], view_all: false }
  }
  const viewAll = isSuperUser(req.user)
  const email = req.user.email
  const desktopViewer =
    profile === 'desktop'
      ? {
          ownerEmail: email,
          pinnedCwd: viewAll
            ? undefined
            : normalizeWorkspacePath(req.userWorkspace),
        }
      : undefined
  return {
    sessions: listSessions(viewAll ? undefined : email, desktopViewer),
    view_all: viewAll,
  }
}

/**
 * Whether `requesterEmail` may read `session`.
 *
 * - Auth off (legacy / local / password mode): always true.
 * - Auth on: the requester must match the session's recorded owner, unless
 *   their JWT role is `super` (may read any session). Sessions with no owner
 *   are denied to non-super users so UUID guessing cannot leak history.
 */
export function canAccessSession(
  session: Session,
  requesterEmail: string | undefined,
  requesterRole?: string,
): boolean {
  if (!isAuthEnabled()) return true
  if (isSuperRole(requesterRole)) return true
  return Boolean(requesterEmail) && session.ownerEmail === requesterEmail
}

/**
 * Whether the requester may change or delete `session`.
 *
 * Super may view any session ({@link canAccessSession}) but may only mutate
 * their own — same rule as DELETE /sessions/:id.
 */
export function canMutateSession(
  session: Session,
  requesterEmail: string | undefined,
  requesterRole?: string,
): boolean {
  if (!canAccessSession(session, requesterEmail, requesterRole)) return false
  if (!isAuthEnabled()) return true
  if (
    isSuperRole(requesterRole) &&
    session.ownerEmail &&
    session.ownerEmail !== requesterEmail
  ) {
    return false
  }
  return true
}
