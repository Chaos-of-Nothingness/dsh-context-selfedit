/**
 * Ephemeral context-usage reminders (v0.14).
 *
 * The reminder is appended only to the request copy handed to ctx.llm.stream.
 * It is never written to the session log or workspace rules, so it disappears
 * from history on the next original request. Putting it at the end of the
 * message list (rather than in system) keeps the provider's prefix cache
 * reusable.
 */

/** Normalize the optional contextStatus config block. */
export function normalizeContextStatusConfig(raw) {
  if (raw === undefined) return { enabled: true }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('contextStatus 必须是对象')
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'enabled') throw new TypeError(`contextStatus.${key} 不是支持的配置项`)
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new TypeError('contextStatus.enabled 必须是布尔值')
  }
  return { enabled: raw.enabled !== false }
}

function groupedInteger(value) {
  return String(Math.max(0, Math.round(value))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** Plain-text payload placed in a transient user message. */
export function formatContextStatus(currentTokens, windowTokens) {
  const window = Math.max(0, Math.round(windowTokens))
  const current = Math.max(0, Math.round(currentTokens))
  const percent = window > 0 ? (current / window) * 100 : 0
  return [
    '<context_status>',
    `总共上下文：${groupedInteger(window)} tokens`,
    `当前上下文：${groupedInteger(current)} tokens`,
    `占用百分比：${percent.toFixed(1)}%`,
    '提醒：你必须主动管理上下文、优化上下文占用，尽可能使上下文用量小于百分之二十五。使用context_replace 替换那些你不需要的上下文，使用context_delete_rule 找回你需要的上下文。到达80%时将触发自动压缩。',
    '</context_status>',
  ].join('\n')
}

/** Build the non-persisted message object for one request. */
export function createContextStatusMessage(currentTokens, windowTokens) {
  return { role: 'user', content: [{ type: 'text', text: formatContextStatus(currentTokens, windowTokens) }] }
}

/**
 * Return a copied request with a transient status message appended. The
 * displayed current total includes this message's own estimated token cost;
 * a couple of fixed-point rounds settle the digits (the text changes by at
 * most a few characters when the count crosses a digit boundary).
 *
 * @param {object} options LLM request options
 * @param {{ pressureTokens: number, windowTokens: number, estimateMessage?: (message: object) => number }} measurements
 * @returns {object} the original options when no message list is available
 */
export function injectContextStatus(options, measurements) {
  if (options === null || typeof options !== 'object' || !Array.isArray(options.messages)) return options
  const { pressureTokens, windowTokens, estimateMessage } = measurements ?? {}
  if (!Number.isFinite(pressureTokens) || !Number.isFinite(windowTokens) || windowTokens <= 0) return options
  const base = Math.max(0, pressureTokens)
  let message = createContextStatusMessage(base, windowTokens)
  for (let round = 0; round < 3 && typeof estimateMessage === 'function'; round++) {
    const shown = base + Math.max(0, estimateMessage(message))
    const next = createContextStatusMessage(shown, windowTokens)
    if (next.content[0].text === message.content[0].text) break
    message = next
  }
  return { ...options, messages: [...options.messages, message] }
}
