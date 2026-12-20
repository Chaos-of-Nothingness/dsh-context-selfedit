/**
 * Shared bookkeeping for tools whose results must survive the replacement
 * pipeline untouched.
 *
 * A run_code (PTC) program dispatches nested tools with call ids shaped
 * `<outer call id>:ptc:<n>`; the nested output travels back to the model inside
 * the outer run_code tool result. When a protected tool runs nested, remember
 * the outer id so that result is not rewritten either. Plain direct calls need
 * no bookkeeping: their exemption is derived from the assistant tool-call block
 * in the request itself.
 */

/** How many outer PTC call ids to remember per session. */
const MAX_PROTECTED_CALLS_PER_SESSION = 512

export function noteNestedCall(sessionId, exec, protectedCallIds) {
  if (!(protectedCallIds instanceof Map)) return
  const callId = typeof exec?.callId === 'string' ? exec.callId : String(exec?.callId ?? '')
  if (!/:ptc:\d+$/.test(callId)) return
  const outerCallId = callId.replace(/(?::ptc:\d+)+$/, '')
  if (outerCallId.length === 0 || outerCallId === callId) return
  let ids = protectedCallIds.get(sessionId)
  if (ids === undefined) {
    ids = new Set()
    protectedCallIds.set(sessionId, ids)
  }
  ids.add(outerCallId)
  while (ids.size > MAX_PROTECTED_CALLS_PER_SESSION) ids.delete(ids.values().next().value)
}
