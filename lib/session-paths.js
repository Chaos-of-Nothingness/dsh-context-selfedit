/**
 * Per-session workspace storage layout (v0.9):
 *
 *   <workspace>/.dsh/context-manager/<sessionId>/rules/depth<N>.json
 *   <workspace>/.dsh/context-manager/<sessionId>/rules/depth<N>.json (auto:true rule)
 *
 * A workspace can host several sessions at once; neither model-written rules
 * nor automatic-compression rules/state may leak from one session into another.
 * `<sessionId>/auto.json` is a legacy pre-rule state file, read only once for
 * migration.
 */
import path from 'node:path'

export const CONTEXT_MANAGER_SUBDIR = path.join('.dsh', 'context-manager')

// DSH session ids look like `session-<uuid>`. Restrict to a portable folder
// component so a session id can never escape `.dsh/context-manager/`.
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** Throw a readable error unless `sessionId` is a safe folder component. */
export function assertValidSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error('sessionId 不是可用的会话文件夹名（只接受字母、数字、点、下划线、连字符，且以字母或数字开头，最长 200 字符）')
  }
  return sessionId
}

/** Absolute per-session context-selfedit directory. */
export function sessionDirFor(cwd, sessionId) {
  return path.join(cwd, CONTEXT_MANAGER_SUBDIR, assertValidSessionId(sessionId))
}

/** Absolute per-session rule directory: `<sessionDir>/rules`. */
export function rulesDirFor(cwd, sessionId) {
  return path.join(sessionDirFor(cwd, sessionId), 'rules')
}

/** Workspace-relative rule directory for tool confirmations. */
export function rulesSubdirFor(sessionId) {
  return path.join(CONTEXT_MANAGER_SUBDIR, assertValidSessionId(sessionId), 'rules')
}

/**
 * Legacy v0.9 state-file path (`<sessionDir>/auto.json`). Active auto
 * compression now lives as an `auto:true` rule under `<sessionDir>/rules/`;
 * this path is only read once and removed after migrating to a rule.
 */
export function legacyAutoStateFileFor(cwd, sessionId) {
  return path.join(sessionDirFor(cwd, sessionId), 'auto.json')
}
