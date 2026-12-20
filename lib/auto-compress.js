/**
 * Automatic fallback compression using ordinary depth rules.
 *
 * When the request (after the model's own rules) is still above the model
 * window trigger, planAutoCompression selects old text blocks from the oldest
 * messages and emits normal literal rules `from: <old block text> -> to:
 * <marker>` at the next depth. Nothing about these rules is special: they are
 * written to the session's rules/depth<N>.json and processed by the same text
 * engine, context_replace and context_delete_rule as model-authored rules.
 *
 * Each rule covers one text unit, so deleting one auto rule returns one block,
 * not the whole compressed prefix. A new generation is added at the next depth
 * only when the request crosses the trigger again. This module is pure: it
 * never reads or writes files and never mutates options or rules.
 */
import {
  MAX_DEPTH,
  extractContextUnits,
  findRuleMatches,
  rewriteRequest,
} from './replace.js'

export const DEFAULT_AUTO_MARKER = '更早的上下文'
export const MAX_MARKER_LENGTH = 200

export const DEFAULT_AUTO_CONFIG = Object.freeze({
  enabled: false,
  triggerRatio: 0.8,
  targetRatio: 0.5,
  marker: DEFAULT_AUTO_MARKER,
  minKeptMessages: 2,
  contextWindow: undefined,
})

function assertPositiveRatio(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new TypeError(`autoCompress.${name} 必须是 (0, 1] 之间的数字`)
  }
}

/**
 * Validate and normalize the plugin's optional `autoCompress` config block.
 * Undefined means disabled. Ratios are fractions of the resolved model window.
 */
export function normalizeAutoConfig(input) {
  if (input === undefined) return { ...DEFAULT_AUTO_CONFIG }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('autoCompress 必须是一个对象')
  }
  const known = new Set(['enabled', 'triggerRatio', 'targetRatio', 'marker', 'minKeptMessages', 'contextWindow'])
  for (const key of Object.keys(input)) {
    if (!known.has(key)) throw new TypeError(`autoCompress 含有未知字段 ${key}`)
  }
  const enabled = input.enabled ?? DEFAULT_AUTO_CONFIG.enabled
  if (typeof enabled !== 'boolean') throw new TypeError('autoCompress.enabled 必须是布尔值')
  const triggerRatio = input.triggerRatio ?? DEFAULT_AUTO_CONFIG.triggerRatio
  const targetRatio = input.targetRatio ?? DEFAULT_AUTO_CONFIG.targetRatio
  assertPositiveRatio(triggerRatio, 'triggerRatio')
  assertPositiveRatio(targetRatio, 'targetRatio')
  if (targetRatio >= triggerRatio) {
    throw new TypeError('autoCompress.targetRatio 必须严格小于 triggerRatio，才能形成压缩回差')
  }
  const marker = input.marker ?? DEFAULT_AUTO_CONFIG.marker
  if (typeof marker !== 'string' || marker.length === 0 || marker.length > MAX_MARKER_LENGTH) {
    throw new TypeError(`autoCompress.marker 必须是 1–${MAX_MARKER_LENGTH} 个字符的字符串`)
  }
  const minKeptMessages = input.minKeptMessages ?? DEFAULT_AUTO_CONFIG.minKeptMessages
  if (!Number.isInteger(minKeptMessages) || minKeptMessages < 1 || minKeptMessages > MAX_DEPTH) {
    throw new TypeError('autoCompress.minKeptMessages 必须是正整数')
  }
  const contextWindow = input.contextWindow
  if (contextWindow !== undefined && (!Number.isInteger(contextWindow) || contextWindow <= 0)) {
    throw new TypeError('autoCompress.contextWindow 必须是正整数（可选，覆盖模型窗口）')
  }
  return { enabled, triggerRatio, targetRatio, marker, minKeptMessages, contextWindow }
}

/**
 * Conservative, deterministic token estimate. ASCII is priced at four
 * characters per token (the token-meter heuristic); non-ASCII is priced at
 * one token per code point so CJK-heavy contexts are not underpriced.
 * This drives only trigger decisions; it is not a billing measurement.
 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let ascii = 0
  let nonAscii = 0
  for (const character of text) {
    if (character.codePointAt(0) <= 0x7f) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(ascii / 4) + nonAscii
}

/**
 * Estimate one content block the way an adapter serializes it to the model.
 * Only model-visible block text is priced. Bookkeeping around a message
 * (ids, source, provider replay state, thinking signatures) is never sent to
 * the provider and must not be counted here: pricing the JSON of a whole
 * message used to add hundreds of thousands of phantom tokens once old text
 * blocks were replaced with short markers, so the planner kept believing a
 * compressed request was still above the trigger.
 */
export function estimateBlockTokens(block) {
  if (block === null || typeof block !== 'object') return 0
  if (block.type === 'text' || block.type === 'reasoning') {
    return 4 + estimateTextTokens(typeof block.text === 'string' ? block.text : '')
  }
  if (block.type === 'tool-call') {
    const name = typeof block.name === 'string' ? block.name : ''
    const args = typeof block.arguments === 'string'
      ? block.arguments
      : (JSON.stringify(block.arguments ?? '') ?? '')
    return 4 + estimateTextTokens(name) + estimateTextTokens(args)
  }
  let encoded = ''
  try { encoded = JSON.stringify(block) ?? '' } catch {}
  return 4 + estimateTextTokens(encoded)
}

/** Estimate one message: role framing plus its content blocks only. */
export function estimateMessageTokens(message) {
  if (message === null || typeof message !== 'object') return 0
  let total = 4
  const content = message.content
  if (typeof content === 'string') total += estimateTextTokens(content)
  else if (Array.isArray(content)) {
    for (const block of content) total += estimateBlockTokens(block)
  }
  return total
}

/** Estimate the token weight of a whole GenerateOptions request. */
export function estimateRequestTokens(options) {
  if (options === null || typeof options !== 'object') return 0
  let total = 16
  if (typeof options.system === 'string' && options.system.length > 0) {
    total += 8 + estimateTextTokens(options.system)
  }
  if (Array.isArray(options.tools)) {
    total += 8 + estimateTextTokens(JSON.stringify(options.tools))
  }
  if (Array.isArray(options.messages)) {
    for (const message of options.messages) total += estimateMessageTokens(message)
  }
  return total
}

/** Leading system/developer messages are never compressed. */
function leadingPinnedCount(messages) {
  let index = 0
  while (index < messages.length) {
    const role = messages[index]?.role
    if (role !== 'system' && role !== 'developer') break
    index += 1
  }
  return index
}

function messageIndexFromLocation(location) {
  const match = /^messages\[(\d+)\]/.exec(location)
  return match === null ? -1 : Number(match[1])
}

/** Tool-result messages that rewriteRequest passes through untouched. */
function exemptMessageIndices(options, control) {
  const result = new Set()
  if (!Array.isArray(options.messages)) return result
  const names = control?.exemptToolNames instanceof Set ? control.exemptToolNames : new Set(control?.exemptToolNames ?? [])
  const idsFromNames = new Set()
  for (const message of options.messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block !== null && typeof block === 'object' && block.type === 'tool-call' && typeof block.id === 'string' && names.has(block.name)) {
        idsFromNames.add(block.id)
      }
    }
  }
  const extraIds = control?.exemptToolCallIds instanceof Set ? control.exemptToolCallIds : new Set(control?.exemptToolCallIds ?? [])
  for (let index = 0; index < options.messages.length; index++) {
    const message = options.messages[index]
    if (message === null || typeof message !== 'object' || message.role !== 'tool') continue
    if (typeof message.toolCallId === 'string' && (idsFromNames.has(message.toolCallId) || extraIds.has(message.toolCallId))) {
      result.add(index)
    }
  }
  return result
}

function highestDepth(rules) {
  let depth = 0
  for (const rule of rules) {
    if (Number.isInteger(rule?.depth) && rule.depth > depth) depth = rule.depth
  }
  return depth
}

/**
 * Plan ordinary auto-compression rules for one main-model request.
 *
 * @param {object} options Original GenerateOptions (before any rules).
 * @param {object[]} existingRules Current rules for the session, as loaded by
 *   loadRulesSync. Entries flagged with legacy `auto:true` are ignored.
 * @param {{windowTokens?: number, config: ReturnType<typeof normalizeAutoConfig>, control?: {exemptToolNames?: Iterable<string>, exemptToolCallIds?: Iterable<string>}, currentCandidate?: object, now?: number}} context
 * @returns {{
 *   options: object, rules: object[], newRules: {from: string, to: string, depth: number}[],
 *   compressed: boolean, applied: boolean, reason: string,
 *   tokensBefore?: number, tokensAfter?: number, triggerTokens?: number, targetTokens?: number,
 *   windowTokens?: number, depthBefore?: number, nextDepth?: number,
 *   generation?: {depth: number, at: number, ruleCount: number, coveredUnits: number, restoredTokens: number, tokensBefore: number, tokensAfter: number, windowTokens: number, triggerTokens: number, targetTokens: number, fitsTarget: boolean},
 * }}
 */
export function planAutoCompression(options, existingRules = [], context = {}) {
  const { windowTokens, config, control = {}, now = Date.now(), measuredTokens } = context
  const baseRules = Array.isArray(existingRules)
    ? existingRules.filter((rule) => rule !== null && typeof rule === 'object' && rule.auto !== true)
    : []
  const invalid = {
    options,
    rules: baseRules,
    newRules: [],
    compressed: false,
    applied: false,
    reason: 'invalid-request',
  }
  if (!config?.enabled || options === null || typeof options !== 'object' || !Array.isArray(options.messages)) return invalid

  const currentCandidate = context.currentCandidate ?? rewriteRequest(options, baseRules, control)
  const estimatedBefore = estimateRequestTokens(currentCandidate)
  // Anchor on provider-reported usage when the caller supplies it: the last
  // prompt the provider actually billed is the most faithful pressure reading.
  // Savings from additional rules are then applied as deltas relative to that
  // anchor (measuredTokens + estimatedAfter - estimatedBefore).
  const anchored = Number.isFinite(measuredTokens) && measuredTokens > 0
  const currentTokens = anchored ? measuredTokens : estimatedBefore
  const effective = (estimatedAfter) => anchored ? measuredTokens + (estimatedAfter - estimatedBefore) : estimatedAfter
  const unchanged = (reason, extra = {}) => ({
    options: currentCandidate,
    rules: baseRules,
    newRules: [],
    compressed: false,
    applied: false,
    reason,
    tokensBefore: currentTokens,
    tokensAfter: currentTokens,
    ...extra,
  })
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return unchanged('no-window')

  const triggerTokens = Math.floor(windowTokens * config.triggerRatio)
  const targetTokens = Math.floor(windowTokens * config.targetRatio)
  if (currentTokens <= triggerTokens) return unchanged('below-trigger', { triggerTokens, targetTokens, windowTokens })

  const depthBefore = highestDepth(baseRules)
  if (depthBefore >= MAX_DEPTH) return unchanged('max-depth', { triggerTokens, targetTokens, windowTokens })
  const nextDepth = depthBefore + 1

  // Plain layer text after existing rules: this is exactly the input that a
  // new rule at nextDepth will match (tags are only added in the final view).
  const plainOptions = rewriteRequest(options, baseRules, { ...control, plain: true })
  const originalUnits = extractContextUnits(options)
  const plainUnits = extractContextUnits(plainOptions)
  const plainByLocation = new Map(plainUnits.map((unit) => [unit.location, unit.text]))
  const finalUnits = extractContextUnits(currentCandidate)
  const finalByLocation = new Map(finalUnits.map((unit) => [unit.location, unit.text]))
  const messages = options.messages
  const keepFrom = messages.length - config.minKeptMessages
  const pinnedEnd = leadingPinnedCount(messages)
  const exempt = exemptMessageIndices(options, control)

  const eligible = []
  const byText = new Map()
  // Tool-call arguments are JSON text and must stay a JSON object: their
  // whole-block replacement is this compact object instead of the plain
  // marker, and it is never wrapped in <replaced> tags.
  const argumentMarker = JSON.stringify({ replaced: config.marker })
  for (const unit of originalUnits) {
    if (unit.location === 'system') continue
    const messageIndex = messageIndexFromLocation(unit.location)
    if (messageIndex < 0 || messageIndex < pinnedEnd || messageIndex >= keepFrom) continue
    const message = messages[messageIndex]
    if (message === null || typeof message !== 'object' || message.role === 'system' || message.role === 'developer') continue
    if (exempt.has(messageIndex)) continue
    const plainText = plainByLocation.get(unit.location)
    if (typeof plainText !== 'string' || plainText.length === 0) continue
    if (plainText === config.marker) continue
    const kind = unit.location.endsWith('tool-call.arguments') ? 'arguments' : 'text'
    if (kind === 'arguments' && plainText === argumentMarker) continue
    const finalText = finalByLocation.get(unit.location) ?? ''
    const item = { location: unit.location, plainText, finalText, order: eligible.length, kind }
    eligible.push(item)
    let group = byText.get(plainText)
    if (group === undefined) {
      group = { units: [], kind, mixed: false }
      byText.set(plainText, group)
    }
    if (group.kind !== kind) group.mixed = true
    group.units.push(item)
  }
  if (eligible.length === 0) return unchanged('no-candidate', { triggerTokens, targetTokens, windowTokens, depthBefore })

  // A mixed group (the same text as a text block and as tool-call arguments)
  // would need two different replacement texts for one literal rule; skip it.
  const groups = [...byText.entries()]
    .map(([text, group]) => ({ text, units: group.units, kind: group.kind, mixed: group.mixed, firstOrder: group.units[0].order }))
    .filter((group) => !group.mixed)
  const candidateRules = groups.map((group) => ({
    from: group.text,
    to: group.kind === 'arguments' ? argumentMarker : config.marker,
    depth: 1,
  }))
  const eligibleLocations = new Set(eligible.map((item) => item.location))
  const unsafe = new Set()
  // A literal rule replaces every occurrence. Only allow a generated rule
  // when every occurrence is a whole eligible text unit; otherwise it could
  // corrupt unrelated messages or pinned/exempt content.
  for (const unit of plainUnits) {
    if (typeof unit.text !== 'string' || unit.text.length === 0) continue
    const hits = findRuleMatches(unit.text, candidateRules, 1, { turn: unit.turn })
    for (const hit of hits) {
      const wholeEligible = hit.start === 0 && hit.end === unit.text.length && eligibleLocations.has(unit.location)
      if (!wholeEligible) unsafe.add(hit.rule.from)
    }
  }

  const markerDisplay = `<replaced>${config.marker}</replaced>`
  const textMarkerCost = estimateTextTokens(JSON.stringify(markerDisplay))
  const argumentMarkerCost = estimateTextTokens(JSON.stringify(argumentMarker))
  const available = []
  for (const group of groups) {
    if (unsafe.has(group.text)) continue
    let saving = 0
    let restoredTokens = 0
    for (const unit of group.units) {
      const encodedFinal = JSON.stringify(unit.finalText ?? '')
      const markerCost = unit.kind === 'arguments' ? argumentMarkerCost : textMarkerCost
      saving += estimateTextTokens(encodedFinal) - markerCost
      restoredTokens += estimateTextTokens(group.text)
    }
    if (saving > 0) available.push({ ...group, saving, restoredTokens })
  }
  if (available.length === 0) return unchanged('no-candidate', { triggerTokens, targetTokens, windowTokens, depthBefore, nextDepth })

  const newRules = []
  let predicted = currentTokens
  let actualOptions = currentCandidate
  let actualRaw = estimatedBefore
  let actualTokens = currentTokens
  let cursor = 0
  let selectedUnits = 0
  let restoredTokens = 0
  let actualKnown = false

  while (cursor < available.length) {
    // Greedily take the earliest remaining blocks until the estimate reaches
    // the target. Each group is one literal rule: all identical old blocks (in
    // separately eligible units) are replaced by the same rule at once.
    let added = false
    while (predicted > targetTokens && cursor < available.length) {
      const group = available[cursor]
      cursor += 1
      newRules.push({
        from: group.text,
        to: group.kind === 'arguments' ? argumentMarker : config.marker,
        depth: nextDepth,
      })
      predicted -= group.saving
      selectedUnits += group.units.length
      restoredTokens += group.restoredTokens
      added = true
    }
    if (!added) break
    actualOptions = rewriteRequest(options, [...baseRules, ...newRules], control)
    actualRaw = estimateRequestTokens(actualOptions)
    actualTokens = effective(actualRaw)
    actualKnown = true
    if (actualTokens <= targetTokens) break
    // The estimator can be off a little; keep adding from where we stopped.
    predicted = actualTokens
  }
  if (newRules.length === 0) return unchanged('no-candidate', { triggerTokens, targetTokens, windowTokens, depthBefore, nextDepth })

  const fitsTarget = actualKnown ? actualTokens <= targetTokens : false
  const generation = {
    depth: nextDepth,
    at: now,
    ruleCount: newRules.length,
    coveredUnits: selectedUnits,
    restoredTokens,
    tokensBefore: currentTokens,
    tokensAfter: actualTokens,
    windowTokens,
    triggerTokens,
    targetTokens,
    fitsTarget,
  }
  return {
    options: actualOptions,
    rules: [...baseRules, ...newRules],
    newRules,
    compressed: true,
    applied: true,
    reason: fitsTarget ? 'compressed' : 'insufficient',
    tokensBefore: currentTokens,
    tokensAfter: actualTokens,
    triggerTokens,
    targetTokens,
    windowTokens,
    depthBefore,
    nextDepth,
    generation,
  }
}
