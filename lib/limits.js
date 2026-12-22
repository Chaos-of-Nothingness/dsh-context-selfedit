/**
 * Tool text budgets derived from the resolved model context window.
 *
 * Known positive integer windows allow a single rule side or search query to
 * use at most 10% of the window (as estimated by estimateTextTokens). When the
 * window is unknown, callers fall back to the historical character limits.
 */
import { estimateTextTokens } from './auto-compress.js'

export const WINDOW_TEXT_BUDGET_RATIO = 0.10
export const MAX_RULE_TEXT_LENGTH = 20000
export const MAX_QUERY_LENGTH = 400
export const MIN_SEARCH_OUTPUT_CHARS = 6000

/** Accept only a resolved positive integer window. */
export function normalizeWindowTokens(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Token budget for one rule side or search query; undefined when unknown. */
export function tokenBudgetForWindow(windowTokens) {
  const window = normalizeWindowTokens(windowTokens)
  return window === undefined ? undefined : Math.floor(window * WINDOW_TEXT_BUDGET_RATIO)
}

/** Output-character allowance for context_read_original. */
export function searchOutputLimit(windowTokens) {
  const window = normalizeWindowTokens(windowTokens)
  return window === undefined ? MIN_SEARCH_OUTPUT_CHARS : Math.max(MIN_SEARCH_OUTPUT_CHARS, Math.floor(window * WINDOW_TEXT_BUDGET_RATIO))
}

/**
 * Return a user-facing error for a rule from/to or query over budget, or
 * undefined when allowed. Known windows use estimated tokens; unknown windows
 * keep the legacy character caps.
 */
export function textBudgetError(text, windowTokens, label, fallbackChars = MAX_RULE_TEXT_LENGTH, tail = '') {
  const window = normalizeWindowTokens(windowTokens)
  if (window === undefined) {
    if (text.length > fallbackChars) return `${label} 过长（最多 ${fallbackChars} 个字符）${tail}`
    return undefined
  }
  const budget = tokenBudgetForWindow(window)
  const tokens = estimateTextTokens(text)
  if (tokens > budget) {
    return `${label} 过长：估算 ${tokens} tokens，超过当前模型窗口 ${window} tokens 的 10% 预算（最多 ${budget} tokens）`
  }
  return undefined
}
