/**
 * dsh-context-selfedit — let the model's own context be managed.
 *
 * Three cooperating pieces:
 *  1. Rule-driven replacement: on every main `llm/stream` request for a
 *     session, read `.dsh/context-manager/<sessionId>/rules/depth<N>.json`
 *     from its workspace and send a rewritten copy of the request through
 *     `ctx.llm.stream()`. Higher depths apply later and can rewrite text
 *     produced by lower depths. Matching can be literal or regex (flags i/m/s,
 *     whole word) and limited with `turns` / `lines` scopes. Different rules
 *     at one depth may not overlap: overlap is a `RuleOverlapError`, never a
 *     concatenation. In the final model view contiguous replaced runs are
 *     wrapped in <replaced>…</replaced>. The original request object is never
 *     mutated and the session log / UI keep the original text.
 *  2. `context_replace`: a tool that adds or updates one rule in the calling
 *     session's workspace depth file, with same-depth overlap and
 *     allow_multiple preflight; the rule takes effect on the next model
 *     request. `context_delete_rule` removes one rule by line or unique from.
 *  3. `context_read_original`: a read-only tool that searches the latest
 *     pre-replacement snapshot of the calling session, so the model can look
 *     up what was replaced (by original, final-visible, or intermediate-layer
 *     literal text), optionally limited to one depth. Hits report the layer
 *     file and line that produced them.
 *
 * The management tools' own results bypass replacement, otherwise a
 * confirmation or returned original text would immediately be rewritten again
 * on the next model call.
 */
import { collectExemptToolCallIds, extractContextUnits, iterateContextUnits, loadRulesSync, rewriteRequest } from './lib/replace.js'
import { createReadOriginalTool, READ_ORIGINAL_TOOL_NAME } from './lib/original-tool.js'
import { createReplaceTool, REPLACE_TOOL_NAME, appendRulesToDepthSync, stripLegacyAutoRulesSync } from './lib/replace-tool.js'
import { createDeleteRuleTool, DELETE_RULE_TOOL_NAME } from './lib/delete-tool.js'
import { createCheckTool, CHECK_TOOL_NAME } from './lib/check-tool.js'
import { planAutoCompression, normalizeAutoConfig, estimateMessageTokens, estimateRequestTokens } from './lib/auto-compress.js'
import { reconcilePressure, anchorMessageIndex, anchoredPressure, nextUsageAnchor } from './lib/pressure.js'
import { injectContextStatus, normalizeContextStatusConfig } from './lib/context-status.js'
import { registerContextGuidance } from './lib/guidance.js'
import { normalizeImageGuardConfig, guardOversizedImages, formatImageGuardNotice } from './lib/image-guard.js'

export const name = 'context-selfedit'
export const inject = ['llm', 'sessions', 'tools', 'systemPrompt']

/** Rewritten requests this plugin handed to ctx.llm.stream(); avoids re-entry. */
const rewrittenRequests = new WeakSet()

/** Tool results that must be passed to the model without applying rules. */
const EXEMPT_TOOL_NAMES = new Set([READ_ORIGINAL_TOOL_NAME, REPLACE_TOOL_NAME, DELETE_RULE_TOOL_NAME, CHECK_TOOL_NAME])

/** How many sessions keep an original snapshot in memory (oldest evicted first). */
const MAX_SNAPSHOTS = 32

function formatManagerError(title, error, advice) {
  const message = error instanceof Error ? error.message : String(error)
  return `<context_manager_warning>\n${title}：${message.slice(0, 1000)}\n${advice}\n</context_manager_warning>`
}

/** Ephemeral, non-persisted warnings appended after rewritten/status messages. */
function appendContextNotices(options, notices) {
  if (!Array.isArray(notices) || notices.length === 0 || !Array.isArray(options?.messages)) return options
  return {
    ...options,
    messages: [
      ...options.messages,
      ...notices.map((text) => ({ role: 'user', content: [{ type: 'text', text }] })),
    ],
  }
}

/**
 * Pair every original text-bearing unit of a request with the text that was
 * actually sent after rewriting.
 */
function buildSnapshot(originalOptions, visibleOptions, rules) {
  const originalUnits = [...iterateContextUnits(originalOptions)]
  const visibleUnits = visibleOptions === originalOptions ? originalUnits : [...iterateContextUnits(visibleOptions)]
  const visibleByLocation = new Map(visibleUnits.map((unit) => [unit.location, unit.text]))
  const messages = Array.isArray(originalOptions?.messages) ? originalOptions.messages : []
  const exemptByToolName = collectExemptToolCallIds(messages, EXEMPT_TOOL_NAMES)
  let latestTurn = 0
  for (const message of messages) if (message?.role === 'user') latestTurn += 1
  return {
    latestTurn,
    units: originalUnits.map((unit) => {
      const message = unit.messageIndex === undefined ? undefined : messages[unit.messageIndex]
      const toolCallId = unit.role === 'tool' && typeof message?.toolCallId === 'string' ? message.toolCallId : undefined
      return {
        location: unit.location,
        original: unit.text,
        visible: visibleByLocation.get(unit.location) ?? unit.text,
        turn: unit.turn,
        step: unit.step,
        source: unit.source,
        ...(unit.role === undefined ? {} : { role: unit.role }),
        contentKind: unit.contentKind,
        ...(unit.messageIndex === undefined ? {} : { messageIndex: unit.messageIndex }),
        ...(unit.blockIndex === undefined ? {} : { blockIndex: unit.blockIndex }),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(toolCallId !== undefined && exemptByToolName?.has(toolCallId) ? { exemptByToolName: true } : {}),
      }
    }),
    rules: rules.map((rule) => ({
      from: rule.from,
      to: rule.to,
      depth: rule.depth,
      file: rule.file,
      ...(rule.line === undefined ? {} : { line: rule.line }),
      ...(rule.mode === undefined || rule.mode === 'literal' ? {} : { mode: rule.mode }),
      ...(rule.flags === undefined || rule.flags === '' ? {} : { flags: rule.flags }),
      ...(rule.whole_word === true ? { whole_word: true } : {}),
      ...(Array.isArray(rule.turns) && rule.turns.length > 0 ? { turns: [...rule.turns] } : {}),
      ...(Array.isArray(rule.steps) && rule.steps.length > 0 ? { steps: [...rule.steps] } : {}),
      ...(Array.isArray(rule.lines) && rule.lines.length > 0 ? { lines: [...rule.lines] } : {}),
    })),
  }
}

/**
 * Register the request listener and the three context-management tools
 * (context_read_original, context_replace, context_delete_rule).
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx, config = {}) {
  registerContextGuidance(ctx)
  const autoConfig = normalizeAutoConfig(config?.autoCompress)
  const contextStatusConfig = normalizeContextStatusConfig(config?.contextStatus)
  const imageGuardConfig = normalizeImageGuardConfig(config?.imageGuard)
  /** Oversized images already reported to the model in this plugin instance. */
  const notifiedOversizedImages = new Set()
  /** @type {Map<string, ReturnType<typeof buildSnapshot>>} */
  const snapshots = new Map()
  /** Successfully resolved model windows by session, last write wins. */
  const sessionWindows = new Map()
  /** Resolved model windows, keyed by provider and model. */
  const windowPromises = new Map()
  /**
   * Incremental scan state per session for the newest provider-usage anchor:
   * `{ seq, anchor }` where seq is the last session event index folded in.
   * @type {Map<string, { seq: number, anchor?: { messageId: string, usage: object, seq?: number } }>}
   */
  const usageAnchors = new Map()
  /**
   * Estimate of the last main request dispatched per session, together with
   * the usage anchor its context contained. Used to price rule edits made
   * between two requests: `usage + (current estimate - dispatched estimate)`.
   * @type {Map<string, { anchorId?: string, estimate: number }>}
   */
  const lastDispatches = new Map()
  /**
   * Sessions whose last auto generation still left pressure above the trigger
   * (the remaining context cannot be reduced further by text rules). They are
   * not compressed again until pressure falls back under the trigger.
   * @type {Set<string>}
   */
  const saturatedSessions = new Set()

  /**
   * Read the newest provider usage anchor from the session log. Only new
   * events are read on every call (session.readEvents is async). Sessions
   * without the event API (unit-test doubles) simply yield no anchor.
   * @returns {Promise<{ messageId: string, usage: object, seq?: number } | undefined>}
   */
  async function readUsageAnchor(sessionId) {
    let session
    try { session = ctx.sessions.get(sessionId) } catch { return undefined }
    if (session === null || typeof session !== 'object') return undefined
    if (typeof session.readEvents !== 'function' || typeof session.seq !== 'number') return undefined
    const end = session.seq
    let state = usageAnchors.get(sessionId)
    if (state === undefined || state.seq > end) {
      state = { seq: 0, anchor: undefined }
      usageAnchors.set(sessionId, state)
    }
    if (state.seq < end) {
      const events = await session.readEvents(state.seq, end)
      state.anchor = nextUsageAnchor(events, state.anchor)
      state.seq = end
    }
    return state.anchor
  }

  async function resolveAutoWindow(options) {
    const sessionId = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : undefined
    const remember = (window) => {
      if (Number.isInteger(window) && window > 0 && sessionId !== undefined) sessionWindows.set(sessionId, window)
      return window
    }
    const forget = () => {
      if (sessionId !== undefined) sessionWindows.delete(sessionId)
      return undefined
    }
    if (autoConfig.contextWindow !== undefined) return remember(autoConfig.contextWindow)
    if (typeof ctx.llm.resolveModelInfo !== 'function') return forget()
    if (typeof options.provider !== 'string' || typeof options.model !== 'string') return forget()
    const key = `${options.provider}\u0000${options.model}`
    let pending = windowPromises.get(key)
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => ctx.llm.resolveModelInfo(options.provider, options.model))
        .then((info) => {
          const window = info?.context?.contextWindow ?? info?.contextWindow
          if (Number.isInteger(window) && window > 0) return window
          throw new Error('model metadata has no context window')
        })
      windowPromises.set(key, pending)
    }
    try {
      return remember(await pending)
    } catch {
      windowPromises.delete(key)
      return forget()
    }
  }

  /**
   * Provider-anchored token pressure for a request view, or the content-only
   * estimate when no usable provider usage anchor exists. Shared by automatic
   * compression and the ephemeral context-status reminder.
   */
  function requestPressure(requestOptions, sessionId, anchor) {
    let localTokens
    try { localTokens = estimateRequestTokens(requestOptions) } catch { localTokens = undefined }
    if (anchor !== undefined && typeof sessionId === 'string') {
      try {
        const anchorIndex = anchorMessageIndex(requestOptions.messages, anchor)
        const remembered = lastDispatches.get(sessionId)
        const useDelta = remembered !== undefined && remembered.anchorId !== anchor.messageId
        const live = anchoredPressure(anchor, {
          messages: requestOptions.messages,
          anchorIndex,
          currentEstimate: localTokens,
          previousEstimate: useDelta ? remembered.estimate : undefined,
          estimateMessage: estimateMessageTokens,
        })
        if (live !== undefined) {
          // v0.14.3: switching context managers can leave a low usage anchor
          // from the old (externally compressed) view. Do not let that stale
          // anchor suppress the automatic-compression safety net.
          return reconcilePressure(live.tokens, localTokens)
        }
      } catch {}
    }
    return localTokens
  }

  /**
   * Append the context-status reminder to an ALREADY rewritten request copy.
   * It stays ephemeral: nothing is written to the session, snapshot or rules,
   * and ctx.llm.stream receives the WeakSet-marked copy.
   */
  async function attachContextStatus(requestOptions, sessionId, anchor, knownWindow) {
    if (!contextStatusConfig.enabled) return requestOptions
    try {
      const windowTokens = Number.isFinite(knownWindow) ? knownWindow : await resolveAutoWindow(requestOptions)
      if (!Number.isFinite(windowTokens) || windowTokens <= 0) return requestOptions
      const pressureTokens = requestPressure(requestOptions, sessionId, anchor)
      if (pressureTokens === undefined) return requestOptions
      return injectContextStatus(requestOptions, {
        pressureTokens,
        windowTokens,
        estimateMessage: estimateMessageTokens,
      })
    } catch {
      return requestOptions
    }
  }
  /**
   * Outer run_code call ids, per session, whose PTC program called a
   * context-management tool. Their tool results carry original excerpts,
   * rule confirmations or rule file paths and must bypass replacement as
   * well. Bounded inside noteNestedCall.
   * @type {Map<string, Set<string>>}
   */
  const protectedCallIds = new Map()

  /** Workspace directory of a session, when it has one. */
  const resolveWorkspace = (sessionId) => {
    const cwd = ctx.sessions.get(sessionId)?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
  }

  const resolveWindowTokens = (sessionId) => sessionWindows.get(sessionId)
  ctx.tools.register(createReadOriginalTool(snapshots, protectedCallIds, resolveWindowTokens))
  ctx.tools.register(createReplaceTool({ resolveWorkspace, protectedCallIds, snapshots, resolveWindowTokens }))
  ctx.tools.register(createDeleteRuleTool({ resolveWorkspace, protectedCallIds, resolveWindowTokens }))
  ctx.tools.register(createCheckTool({ resolveWorkspace, protectedCallIds, snapshots, resolveWindowTokens }))

  ctx.on('llm/stream', function contextManager(options, next) {
    if (options === null || typeof options !== 'object' || rewrittenRequests.has(options)) return next()

    let sessionId
    let cwd
    let rules = []
    let candidate = options
    const notices = []
    const ruleErrors = []
    // Request-copy-only guard: provider-oversized images are replaced by a
    // short text placeholder so the outgoing request stays acceptable. The
    // session log and the attachment files are never modified.
    const applyImageGuard = (requestOptions) => {
      if (!imageGuardConfig.enabled) return requestOptions
      const guarded = guardOversizedImages(requestOptions, imageGuardConfig)
      if (guarded.options === requestOptions) return requestOptions
      const fresh = guarded.dropped.filter((item) => {
        const key = `${item.attachmentId ?? item.name ?? ''}:${item.bytes}`
        if (notifiedOversizedImages.has(key)) return false
        notifiedOversizedImages.add(key)
        return true
      })
      if (fresh.length > 0 && options.purpose === undefined) {
        notices.push(formatImageGuardNotice(fresh, imageGuardConfig.maxImageBytes))
      }
      return guarded.options
    }
    try {
      sessionId = options.sessionId
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        cwd = resolveWorkspace(sessionId)
        rules = cwd === undefined ? [] : loadRulesSync(cwd, sessionId)
        if (cwd !== undefined && rules.some((rule) => rule.auto === true)) {
          // v0.10 legacy special auto rules: remove once; active auto
          // compression now emits ordinary literal rules.
          try {
            if (stripLegacyAutoRulesSync(cwd, sessionId) > 0) rules = loadRulesSync(cwd, sessionId)
          } catch {}
        }
        if (rules.length > 0) {
          const maybe = rewriteRequest(options, rules, {
            exemptToolNames: EXEMPT_TOOL_NAMES,
            exemptToolCallIds: protectedCallIds.get(sessionId),
            errors: ruleErrors,
          })
          if (maybe !== options) candidate = maybe
        }

        // Only the main agent-loop request (ordinary conversation requests
        // carry no `purpose`) defines the original snapshot. Auxiliary calls
        // such as titles or summaries still receive the rule-rewritten text
        // when they carry a session id, but never replace this snapshot.
        if (options.purpose === undefined) {
          const snapshot = buildSnapshot(options, candidate, rules)
          snapshots.delete(sessionId)
          snapshots.set(sessionId, snapshot)
          while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value)
        }
      }
    } catch (error) {
      // A rule/loading/snapshot problem must never silently drop all context
      // management or disable the automatic fallback. Keep cwd/session so the
      // fallback can still run, and tell the model what failed.
      rules = []
      candidate = options
      notices.push(formatManagerError('上下文规则加载或应用失败', error, '本轮已按原文继续，自动压缩兜底仍会尝试运行；请检查或修正规则文件。'))
    }
    if (ruleErrors.length > 0) {
      const lines = ruleErrors.slice(0, 3).map((item) => {
        const message = item.error instanceof Error ? item.error.message : String(item.error)
        return `- ${item.location}: ${message.slice(0, 600)}`
      })
      notices.push(`<context_manager_warning>\n有 ${ruleErrors.length} 个文本块因规则冲突或规则错误未能替换，已保留这些块的原文；其余规则正常生效，自动压缩兜底仍会运行：\n${lines.join('\n')}${ruleErrors.length > 3 ? `\n…另有 ${ruleErrors.length - 3} 个` : ''}\n请用 context_delete_rule 删除或修正冲突规则，不能忽略本提示。\n</context_manager_warning>`)
    }

    candidate = applyImageGuard(candidate)

    const autoManaged = autoConfig.enabled
      && typeof sessionId === 'string' && sessionId.length > 0
      && typeof cwd === 'string' && cwd.length > 0
      && options.purpose === undefined

    if (autoManaged) {
      return (async function* contextManagerAutoStream() {
        let finalOptions = candidate
        let windowTokens
        let anchor
        try {
          windowTokens = await resolveAutoWindow(options)
          const control = {
            exemptToolNames: EXEMPT_TOOL_NAMES,
            exemptToolCallIds: protectedCallIds.get(sessionId),
          }
          // v0.12: anchor on provider-reported usage. The newest settled
          // assistant message carries the prompt the provider really billed;
          // messages appended since are priced locally, and rule edits made
          // between two requests are priced as a delta against the request
          // that was actually dispatched. Without an anchor the local
          // content-only estimate is used.
          try {
            anchor = await readUsageAnchor(sessionId)
          } catch {
            anchor = undefined
          }
          const pressureNow = requestPressure(candidate, sessionId, anchor) ?? estimateRequestTokens(candidate)
          const measuredTokens = anchor === undefined ? undefined : pressureNow
          const triggerTokens = Number.isFinite(windowTokens) && windowTokens > 0
            ? Math.floor(windowTokens * autoConfig.triggerRatio)
            : undefined
          if (triggerTokens !== undefined && pressureNow <= triggerTokens) saturatedSessions.delete(sessionId)
          // After a generation that could not bring pressure back under the
          // trigger (tool-call arguments and recent messages cannot be
          // replaced), do not add another depth on every following request.
          // Wait until pressure first falls back under the trigger.
          const saturated = triggerTokens !== undefined && saturatedSessions.has(sessionId) && pressureNow > triggerTokens
          if (!saturated) {
            const result = planAutoCompression(options, rules, {
              windowTokens,
              config: autoConfig,
              control,
              currentCandidate: candidate,
              measuredTokens,
              now: Date.now(),
            })
            finalOptions = applyImageGuard(result.options)
            if (result.compressed && result.newRules.length > 0) {
              let saved = false
              try {
                appendRulesToDepthSync(cwd, sessionId, result.nextDepth, result.newRules)
                saved = true
              } catch (error) {
                notices.push(formatManagerError('自动压缩规则写入失败', error, '本轮只能按已有规则继续；请检查规则目录权限或手动压缩上下文。'))
              }
              if (saved) {
                const savedRules = loadRulesSync(cwd, sessionId)
                const snapshot = buildSnapshot(options, finalOptions, savedRules)
                snapshots.delete(sessionId)
                snapshots.set(sessionId, snapshot)
                while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value)
              }
            }
            if (result.compressed) {
              if (result.tokensAfter > result.triggerTokens) saturatedSessions.add(sessionId)
              else saturatedSessions.delete(sessionId)
            } else if (result.reason === 'no-candidate' || result.reason === 'max-depth') {
              if (triggerTokens !== undefined && pressureNow > triggerTokens) saturatedSessions.add(sessionId)
            }
          }
        } catch (error) {
          finalOptions = candidate
          notices.push(formatManagerError('自动压缩兜底执行失败', error, '本轮尚未释放上下文；请立即用 context_replace 压缩旧内容，并检查报错原因。'))
        }
        let dispatched = finalOptions
        if (contextStatusConfig.enabled) {
          dispatched = await attachContextStatus(finalOptions, sessionId, anchor, windowTokens)
        }
        if (notices.length > 0) dispatched = appendContextNotices(dispatched, notices)
        try {
          lastDispatches.set(sessionId, {
            anchorId: anchor === undefined ? undefined : anchor.messageId,
            estimate: estimateRequestTokens(dispatched),
          })
        } catch {}
        if (dispatched === options) {
          yield* next()
          return
        }
        rewrittenRequests.add(dispatched)
        yield* ctx.llm.stream(dispatched)
      })()
    }

    if (contextStatusConfig.enabled && options.purpose === undefined) {
      return (async function* contextManagerStatusStream() {
        let finalOptions = candidate
        let anchor
        try {
          if (typeof sessionId === 'string' && sessionId.length > 0) anchor = await readUsageAnchor(sessionId)
        } catch {
          anchor = undefined
        }
        finalOptions = await attachContextStatus(candidate, sessionId, anchor)
        if (notices.length > 0) finalOptions = appendContextNotices(finalOptions, notices)
        try {
          if (typeof sessionId === 'string' && sessionId.length > 0) {
            lastDispatches.set(sessionId, {
              anchorId: anchor === undefined ? undefined : anchor.messageId,
              estimate: estimateRequestTokens(finalOptions),
            })
          }
        } catch {}
        if (finalOptions === options) {
          yield* next()
          return
        }
        rewrittenRequests.add(finalOptions)
        yield* ctx.llm.stream(finalOptions)
      })()
    }

    if (notices.length > 0) candidate = appendContextNotices(candidate, notices)
    if (candidate === options) return next()
    rewrittenRequests.add(candidate)
    return ctx.llm.stream(candidate)
  })
}
