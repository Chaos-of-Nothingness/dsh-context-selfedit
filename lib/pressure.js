/**
 * Provider-anchored context pressure (v0.12).
 *
 * Auto compression should trigger on the prompt size the provider actually
 * reported, not on a local heuristic alone. After every assistant response
 * DSH records the provider usage in the session log (`assistant/message` with
 * `data.usage`). That prompt count covers everything up to and including the
 * assistant reply; messages appended afterwards (tool results, the next user
 * message, ...) are priced with the local heuristic.
 *
 * Two readings are produced:
 *
 *  - usage-tail: usage total + heuristic of the candidate messages after the
 *    anchor message. Used when no record of the previous dispatch exists
 *    (plugin just loaded, or the usage anchor came from an unrelated call).
 *  - usage-delta: usage total + (estimate of the candidate we are about to
 *    send - estimate of the request that produced this usage). Also correct
 *    when the model edited or deleted rules between two requests, because
 *    the delta sees the rule change through the local estimator.
 *
 * The usage total includes input, cache read, cache write and the assistant's
 * own output (that output is context on the following request).
 */

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Prompt tokens reported in a usage object (all input-side counters). */
export function promptTokensFromUsage(usage) {
  if (usage === null || typeof usage !== 'object') return 0
  return numberOrZero(usage.inputTokens) + numberOrZero(usage.cacheReadTokens) + numberOrZero(usage.cacheWriteTokens)
}

/** Whether a usage object actually carries a provider prompt count. */
export function hasUsage(usage) {
  return usage !== null && typeof usage === 'object'
    && (numberOrZero(usage.inputTokens) > 0 || numberOrZero(usage.cacheReadTokens) > 0 || numberOrZero(usage.cacheWriteTokens) > 0)
}

/**
 * Token pressure of an assistant message's usage: all input-side counters plus
 * that message's output (which is context on the following call).
 */
export function anchoredUsageTokens(usage) {
  return promptTokensFromUsage(usage) + numberOrZero(usage?.outputTokens)
}

/**
 * Fold a batch of session events into the newest provider usage anchor.
 * Only settled `assistant/message` events carry the usage of the request the
 * model actually answered; `assistant/attempt` records failed/streaming
 * attempts and is ignored on purpose.
 *
 * @param {readonly object[]} events session events in log order
 * @param {{ messageId: string, usage: object, seq?: number } | undefined} previous
 * @returns {{ messageId: string, usage: object, seq?: number } | undefined}
 */
export function nextUsageAnchor(events, previous) {
  let anchor = previous
  if (!Array.isArray(events)) return anchor
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    const usage = event.data?.usage
    if (!hasUsage(usage)) continue
    const messageId = event.data?.message?.id
    if (typeof messageId !== 'string' || messageId.length === 0) continue
    anchor = { messageId, usage, seq: event.seq }
  }
  return anchor
}

/**
 * Index in the request messages of the assistant message an anchor belongs to.
 * Request messages keep the durable message id; a message that derives to no
 * wire message (an empty assistant settlement) simply is not found.
 */
export function anchorMessageIndex(messages, anchor) {
  if (!Array.isArray(messages) || anchor === null || typeof anchor !== 'object') return -1
  if (typeof anchor.messageId !== 'string') return -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index] !== null && typeof messages[index] === 'object' && messages[index].id === anchor.messageId) return index
  }
  return -1
}

/**
 * Reconcile a provider-anchored reading with the current visible-content
 * estimate. Usage anchors describe the history representation of the request
 * that produced them; after switching context managers (for example from an
 * external compressor to this plugin's raw view) the newest settled usage can
 * be dramatically stale until a new response lands. A stale LOW anchor would
 * otherwise suppress the automatic-compression safety net; a stale HIGH
 * anchor would compress a request that is already small.
 *
 * Only a gross disagreement (more than 2x in either direction) discards the
 * anchor. Small differences are expected estimator error and the provider
 * count wins. Both inputs are finite non-negative token counts.
 *
 * @param {number|undefined} anchoredTokens provider-anchored pressure
 * @param {number|undefined} localTokens visible-content estimate of the same request
 * @returns {number|undefined}
 */
export function reconcilePressure(anchoredTokens, localTokens) {
  const hasAnchored = typeof anchoredTokens === 'number' && Number.isFinite(anchoredTokens) && anchoredTokens >= 0
  const hasLocal = typeof localTokens === 'number' && Number.isFinite(localTokens) && localTokens > 0
  if (!hasAnchored) return hasLocal ? localTokens : undefined
  if (!hasLocal) return anchoredTokens
  if (anchoredTokens < localTokens * 0.5 || anchoredTokens > localTokens * 2) return localTokens
  return anchoredTokens
}

/**
 * Anchored request pressure for a candidate request.
 *
 * @param {{ messageId?: string, usage?: object } | undefined} anchor newest usage anchor
 * @param {{
 *   messages?: object[], anchorIndex?: number,
 *   currentEstimate?: number, previousEstimate?: number,
 *   estimateMessage?: (message: object) => number,
 * }} context
 * @returns {{ tokens: number, source: 'usage-delta' | 'usage-tail', anchorMessageId?: string, appendedTokens?: number } | undefined}
 */
export function anchoredPressure(anchor, context = {}) {
  if (anchor === null || typeof anchor !== 'object' || !hasUsage(anchor.usage)) return undefined
  const base = anchoredUsageTokens(anchor.usage)
  const { messages, anchorIndex, currentEstimate, previousEstimate, estimateMessage } = context
  if (Number.isFinite(previousEstimate) && Number.isFinite(currentEstimate)) {
    return {
      tokens: Math.max(0, base + currentEstimate - previousEstimate),
      source: 'usage-delta',
      anchorMessageId: anchor.messageId,
    }
  }
  if (!Array.isArray(messages) || typeof estimateMessage !== 'function') return undefined
  if (!Number.isInteger(anchorIndex) || anchorIndex < 0 || anchorIndex >= messages.length) return undefined
  let appendedTokens = 0
  for (let index = anchorIndex + 1; index < messages.length; index++) appendedTokens += estimateMessage(messages[index])
  return {
    tokens: base + appendedTokens,
    source: 'usage-tail',
    anchorMessageId: anchor.messageId,
    appendedTokens,
  }
}
