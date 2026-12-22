/**
 * Pure layered rule loading and request rewriting for dsh-context-selfedit.
 *
 * Rules live in `<workspace>/.dsh/context-manager/<sessionId>/rules/`. The canonical
 * storage is one JSON file per depth: `depth<N>.json`, with a `rules` array
 * whose entries carry `from`, `to` and their physical `line` in that file.
 * Entries may also carry matching options: `mode` ("literal" | "regex"),
 * `flags` ("i"/"m"/"s"; global and unicode matching are always enabled) and
 * `whole_word` (Unicode letter/number/underscore boundaries). Legacy v0.3
 * single-rule `*.json` files are still read as literal depth-1 rules.
 *
 * Nothing in here touches a session log: rewriting only produces a new
 * in-memory GenerateOptions object for the model call.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { rulesDirFor } from './session-paths.js'

export { rulesDirFor } from './session-paths.js'

/** Depth used when a caller/rule omits it, and the lowest layer. */
export const DEFAULT_DEPTH = 1

/** Largest accepted depth (keeps JSON-Schema bounds finite and sensible). */
export const MAX_DEPTH = 1000000

/** Default matching options for rules and searches. */
export const DEFAULT_MODE = 'literal'
export const DEFAULT_FLAGS = ''
export const DEFAULT_WHOLE_WORD = false

/** Tags wrapped around replaced text in the final model-visible view. */
export const REPLACED_OPEN_TAG = '<replaced>'
export const REPLACED_CLOSE_TAG = '</replaced>'

/** Bounds for optional line/turn/step scope filters on a rule. */
export const MAX_SCOPE_VALUES = 10000
export const MAX_SCOPE_NUMBER = 1000000

/**
 * Error raised when two rules in the same depth match overlapping intervals.
 * Overlap is never merged or concatenated; the caller must remove/change one
 * of the conflicting rules. Tools also perform this check before saving.
 */
export class RuleOverlapError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RuleOverlapError'
    this.code = 'RULE_OVERLAP'
  }
}

/** Canonical per-depth layer file name, e.g. `depth1.json`. */
export function depthFileName(depth) {
  return `depth${depth}.json`
}

/** Content block types whose `text` is offered to the model as text. */
const TEXT_BLOCK_TYPES = new Set(['text', 'reasoning'])

/** Canonical layer files: `depth<positive integer without leading zeros>.json`. */
const DEPTH_FILE_PATTERN = /^depth([1-9]\d*)\.json$/

/** Unicode word characters for whole_word matching (letters, numbers, underscore). */
const WORD_CHARACTER_PATTERN = /[\p{L}\p{N}_]/u

/** Code-unit order: deterministic across machines and locales. */
function compareNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Whether `value` is an accepted depth: an integer in [1, MAX_DEPTH]. */
export function isValidDepth(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_DEPTH
}

/**
 * Normalize/validate matching options. v0.16 retires regular-expression
 * matching: rules are literal strings only. `mode` is accepted only as the
 * explicit legacy value "literal"; `flags` may only contain `i` (and harmless
 * global/unicode aliases). `whole_word` still bounds a literal to whole words.
 * @throws {Error} with a short user-facing message for invalid options.
 */
export function normalizeRuleOptions(options = {}) {
  if (options.mode !== undefined && options.mode !== 'literal') {
    throw new Error('正则匹配已移除，只支持字面量精确匹配（不要使用 mode:"regex"）')
  }
  const rawFlags = options.flags === undefined ? '' : options.flags
  if (typeof rawFlags !== 'string') throw new Error('flags 必须是字符串（仅支持 i）')
  const set = new Set()
  for (const flag of rawFlags) {
    if (flag === 'g' || flag === 'u') continue // harmless legacy aliases; always on
    if (flag === 'i') { set.add('i'); continue }
    if (flag === 'm' || flag === 's') throw new Error('正则匹配已移除，flags 不再支持 m/s；仅支持字面量大小写选项 i')
    throw new Error(`不支持的 flags 字符 "${flag}"（仅支持 i）`)
  }
  const flags = set.has('i') ? 'i' : ''
  const wholeWord = options.whole_word === undefined ? DEFAULT_WHOLE_WORD : options.whole_word
  if (typeof wholeWord !== 'boolean') throw new Error('whole_word 必须是布尔值')
  return { mode: 'literal', flags, whole_word: wholeWord }
}

/**
 * Normalize an optional rule scope filter: `turns` (1-based conversation
 * turns), `steps` (request-local assistant-generation ordinals) or `lines`
 * (1-based physical lines of the layer input). Missing/empty-ish values are
 * omitted; arrays are deduplicated and sorted so the same selection always has
 * the same identity.
 * @returns {number[] | undefined}
 */
export function normalizeScopeFilter(value, name) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${name} 必须是非空的正整数数组`)
  if (value.length > MAX_SCOPE_VALUES) throw new Error(`${name} 最多包含 ${MAX_SCOPE_VALUES} 个取值`)
  const unique = new Set()
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 1 || item > MAX_SCOPE_NUMBER) {
      throw new Error(`${name} 的每一项都必须是 1–${MAX_SCOPE_NUMBER} 之间的整数`)
    }
    unique.add(item)
  }
  return [...unique].sort((a, b) => a - b)
}

/** Escape one literal string for embedding in a JavaScript regular expression. */
export function escapeRegExpLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Compile a literal pattern for the only remaining non-plain rule kind:
 * whole-word literal (and optional legacy ASCII case-insensitive) matching.
 * Regular-expression patterns are no longer accepted; any metacharacters are
 * escaped and matched literally.
 */
export function compilePatternRegExp(pattern, options = {}) {
  const flags = options.flags === 'i' ? 'i' : ''
  return new RegExp(escapeRegExpLiteral(pattern), `gu${flags}`)
}

function codePointBefore(text, index) {
  if (index <= 0) return undefined
  const unit = text.charCodeAt(index - 1)
  if (unit >= 0xDC00 && unit <= 0xDFFF && index >= 2) {
    const high = text.charCodeAt(index - 2)
    if (high >= 0xD800 && high <= 0xDBFF) return text.codePointAt(index - 2)
  }
  return unit
}

/** Whether [start, end) in text is bounded by non-word characters (or edges). */
export function isWholeWordMatch(text, start, end) {
  const before = codePointBefore(text, start)
  const after = end >= text.length ? undefined : text.codePointAt(end)
  if (before !== undefined && WORD_CHARACTER_PATTERN.test(String.fromCodePoint(before))) return false
  if (after !== undefined && WORD_CHARACTER_PATTERN.test(String.fromCodePoint(after))) return false
  return true
}

/**
 * Expand a JavaScript-style replacement template for one regex match.
 * Supports `$$`, `$&`, `` $` ``, `$'`, `$n` / `$nn` and `$<name>`.
 * Unmatched optional groups expand to an empty string.
 */
export function expandRegexReplacement(template, match, input) {
  const groups = match.groups
  const groupCount = match.length - 1
  const offset = match.index
  let out = ''
  let index = 0
  while (index < template.length) {
    const char = template[index]
    if (char !== '$') {
      out += char
      index++
      continue
    }
    if (index + 1 >= template.length) {
      out += '$'
      index++
      continue
    }
    const next = template[index + 1]
    if (next === '$') { out += '$'; index += 2; continue }
    if (next === '&') { out += match[0]; index += 2; continue }
    if (next === '`') { out += input.slice(0, offset); index += 2; continue }
    if (next === "'") { out += input.slice(offset + match[0].length); index += 2; continue }
    if (next === '<') {
      const close = template.indexOf('>', index + 2)
      if (close === -1) { out += '$'; index++; continue }
      const name = template.slice(index + 2, close)
      if (groups !== undefined && groups !== null && Object.prototype.hasOwnProperty.call(groups, name)) {
        out += groups[name] ?? ''
      } else {
        out += template.slice(index, close + 1)
      }
      index = close + 1
      continue
    }
    if (next >= '0' && next <= '9') {
      const second = template[index + 2]
      const twoDigits = second !== undefined && second >= '0' && second <= '9'
      const twoNumber = twoDigits ? Number(next + second) : Number(next)
      if (twoDigits && twoNumber >= 1 && twoNumber <= groupCount) {
        out += match[twoNumber] ?? ''
        index += 3
        continue
      }
      const oneNumber = Number(next)
      if (oneNumber >= 1 && oneNumber <= groupCount) {
        out += match[oneNumber] ?? ''
        index += 2
        continue
      }
      out += '$'
      index++
      continue
    }
    out += '$'
    index++
  }
  return out
}

/** True for literal rules handled together by the multi-pattern literal index. */
function isPlainLiteral(rule) {
  return rule.mode === 'literal' && rule.flags === ''
}

/**
 * Build one Aho-Corasick automaton from all plain literal rules of a depth.
 * Scanning the text once reports every occurrence of every pattern, instead
 * of calling indexOf once per rule. Rules that share the same `from` are all
 * kept in `out` because each rule can contribute its own replacement text.
 */
const LONG_LITERAL_ANCHOR = 48
const ANCHOR_SCAN_STEP = 16
const ANCHOR_SCAN_LIMIT = 512

/**
 * Positions at which a long literal may contribute an anchor window. Scanning
 * a few windows near the front plus logarithmic samples of the rest avoids
 * the hot spot created when whole auto-compressed messages share a common
 * prefix (paths, JSON envelopes, "Recalled history..." boilerplate): a fixed
 * first-48-char anchor puts hundreds of rules in one output bucket and every
 * occurrence then verifies all of them with startsWith.
 */
function longLiteralAnchorOffsets(length) {
  const max = length - LONG_LITERAL_ANCHOR
  const offsets = []
  for (let offset = 0; offset <= Math.min(max, ANCHOR_SCAN_LIMIT); offset += ANCHOR_SCAN_STEP) offsets.push(offset)
  if (max > ANCHOR_SCAN_LIMIT) {
    for (let offset = ANCHOR_SCAN_LIMIT * 2; offset < max; offset *= 2) offsets.push(offset)
    for (const fraction of [0.25, 0.5, 0.75]) offsets.push(Math.floor(max * fraction))
    offsets.push(max)
  }
  return [...new Set(offsets)]
}

/**
 * Assign each long literal an anchor window where it collides with as few
 * other rule anchors as possible. The window can start anywhere in the rule;
 * scanLiteralRules verifies the complete literal at the recovered start, so
 * this changes only speed, never matching semantics.
 */
function assignLiteralAnchors(rules) {
  const longRules = []
  for (const rule of rules) {
    if (rule.from.length <= LONG_LITERAL_ANCHOR) {
      rule.anchorOffset = 0
      rule.anchorLength = rule.from.length
      continue
    }
    const offsets = longLiteralAnchorOffsets(rule.from.length)
    const windows = offsets.map((offset) => ({ offset, text: rule.from.slice(offset, offset + LONG_LITERAL_ANCHOR) }))
    longRules.push({ rule, windows })
  }
  if (longRules.length === 0) return

  const counts = new Map()
  for (const { windows } of longRules) {
    const seen = new Set()
    for (const { text } of windows) {
      if (seen.has(text)) continue
      seen.add(text)
      counts.set(text, (counts.get(text) ?? 0) + 1)
    }
  }
  for (const { rule, windows } of longRules) {
    let best = windows[0]
    let bestCount = counts.get(best.text)
    for (let index = 1; index < windows.length; index++) {
      const count = counts.get(windows[index].text)
      if (count < bestCount) {
        best = windows[index]
        bestCount = count
      }
    }
    rule.anchorOffset = best.offset
    rule.anchorLength = LONG_LITERAL_ANCHOR
  }
}

function buildLiteralAutomaton(rules) {
  assignLiteralAnchors(rules)
  const nodes = [{ next: new Map(), fail: 0, dict: 0, out: [] }]
  for (const rule of rules) {
    // The anchor is a window somewhere inside the rule (not necessarily the
    // prefix); inserting multi-KB patterns character-by-character into the
    // trie would allocate millions of Map nodes and dominate memory.
    let node = 0
    const anchorEnd = rule.anchorOffset + rule.anchorLength
    for (let i = rule.anchorOffset; i < anchorEnd; i++) {
      const code = rule.from.charCodeAt(i)
      let child = nodes[node].next.get(code)
      if (child === undefined) {
        child = nodes.length
        nodes.push({ next: new Map(), fail: 0, dict: 0, out: [] })
        nodes[node].next.set(code, child)
      }
      node = child
    }
    nodes[node].out.push(rule)
  }
  const queue = []
  for (const child of nodes[0].next.values()) queue.push(child)
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]
    for (const [code, child] of nodes[current].next) {
      let fail = nodes[current].fail
      while (fail !== 0 && !nodes[fail].next.has(code)) fail = nodes[fail].fail
      const candidate = nodes[fail].next.get(code)
      const target = candidate !== undefined && candidate !== child ? candidate : 0
      nodes[child].fail = target
      nodes[child].dict = nodes[target].out.length > 0 ? target : nodes[target].dict
      queue.push(child)
    }
  }
  return nodes
}

/**
 * Collect all non-overlapping hits of plain literal rules in one pass over
 * `text`. Aho-Corasick may report overlapping occurrences inside one pattern;
 * `nextAllowed` reproduces the old per-rule indexOf scan (resume after the end
 * of the last considered occurrence, even when whole_word rejected it).
 */
function scanLiteralRules(text, automaton) {
  const hits = []
  if (text.length === 0) return hits
  const nextAllowed = new Map()
  let state = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    while (state !== 0 && !automaton[state].next.has(code)) state = automaton[state].fail
    const next = automaton[state].next.get(code)
    if (next !== undefined) state = next
    for (let output = state; output !== 0; output = automaton[output].dict) {
      const terminal = automaton[output].out
      if (terminal.length === 0) continue
      for (const rule of terminal) {
        const start = i - rule.anchorOffset - rule.anchorLength + 1
        if (start < 0) continue
        // The automaton indexes only a chosen window of a long rule; the hit
        // is valid only when the complete literal starts at the recovered
        // position. This also rejects lookalikes with the same anchor.
        if (rule.anchorLength < rule.from.length && !text.startsWith(rule.from, start)) continue
        const end = start + rule.from.length
        const allowed = nextAllowed.get(rule.index) ?? 0
        if (start < allowed) continue
        nextAllowed.set(rule.index, end)
        if (rule.whole_word && !isWholeWordMatch(text, start, end)) continue
        hits.push({ start, end, to: rule.to, rule })
      }
    }
  }
  return hits
}

/** Find all non-overlapping matches of one compiled non-plain rule in `text`. */
function scanRuleMatches(rule, text) {
  const hits = []
  if (text.length === 0) return hits
  const regex = rule.regex ?? compilePatternRegExp(rule.from, rule)
  regex.lastIndex = 0
  let match
  while ((match = regex.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (end === start) {
      // Zero-length regex matches are ignored; advance to avoid an infinite loop.
      if (regex.lastIndex === start) {
        const codePoint = text.codePointAt(start)
        regex.lastIndex = start + (codePoint !== undefined && codePoint > 0xFFFF ? 2 : 1)
      }
      if (regex.lastIndex > text.length) break
      continue
    }
    if (!rule.whole_word || isWholeWordMatch(text, start, end)) {
      hits.push({ start, end, to: rule.to })
    }
  }
  return hits
}

/** Whether a rule's optional turn filter admits this conversation turn. */
function scopeTurnAllows(rule, turn) {
  if (rule.turns === undefined) return true
  return Number.isInteger(turn) && rule.turns.includes(turn)
}

/** Sorted UTF-16 offsets at which each 1-based line of `text` starts. */
function lineStartsFor(text) {
  const starts = [0]
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

/** 1-based line number containing the UTF-16 offset (`offset < text.length`). */
function lineNumberAt(lineStarts, offset) {
  let low = 0
  let high = lineStarts.length
  while (low + 1 < high) {
    const middle = (low + high) >> 1
    if (lineStarts[middle] <= offset) low = middle
    else high = middle
  }
  return low + 1
}

/** Whether a rule's optional step filter admits this assistant-generation ordinal. */
function scopeStepAllows(rule, step) {
  if (rule.steps === undefined) return true
  return Number.isInteger(step) && rule.steps.includes(step)
}

/** Whether [start, end) only touches lines selected by the rule's `lines`. */
function scopeLinesAllow(rule, start, end, getLineStarts) {
  if (rule.lines === undefined) return true
  if (end <= start) return false
  const starts = getLineStarts()
  const firstLine = lineNumberAt(starts, start)
  const lastLine = lineNumberAt(starts, end - 1)
  let cursor = 0
  while (cursor < rule.lines.length && rule.lines[cursor] < firstLine) cursor++
  for (let line = firstLine; line <= lastLine; line++) {
    if (cursor >= rule.lines.length || rule.lines[cursor] !== line) return false
    cursor++
  }
  return true
}

/**
 * Collect candidate matches for one depth layer against its plain input text.
 * Optional rule scopes are applied here: `turns` selects user turns, `steps`
 * selects assistant-generation ordinals, `lines` selects 1-based lines of this
 * layer's input (before this depth's replacements, after lower depths).
 */
function collectLayerCandidates(layer, text, turn, step) {
  const candidates = []
  if (typeof text !== 'string' || text.length === 0) return candidates
  let lineStarts
  const getLineStarts = () => (lineStarts ??= lineStartsFor(text))

  if (layer.automaton !== undefined) {
    for (const hit of scanLiteralRules(text, layer.automaton)) {
      if (!scopeTurnAllows(hit.rule, turn)) continue
      if (!scopeStepAllows(hit.rule, step)) continue
      if (!scopeLinesAllow(hit.rule, hit.start, hit.end, getLineStarts)) continue
      candidates.push(hit)
    }
  }
  for (const rule of layer.regexRules) {
    if (!scopeTurnAllows(rule, turn)) continue
    if (!scopeStepAllows(rule, step)) continue
    for (const hit of scanRuleMatches(rule, text)) {
      if (!scopeLinesAllow(rule, hit.start, hit.end, getLineStarts)) continue
      candidates.push({ start: hit.start, end: hit.end, to: hit.to, rule })
    }
  }
  return candidates
}

/**
 * Raw matches of rules at one depth against a layer input (no rewriting, no
 * conflict resolution). Used by `context_replace` to preflight match counts
 * and same-depth overlaps on the latest snapshot.
 * @returns {{ start: number, end: number, to: string, rule: object }[]}
 */
export function findRuleMatches(text, rules, depth = DEFAULT_DEPTH, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return []
  const plan = prepareRules(rules)
  const layer = plan.layers.find((item) => item.depth === depth)
  if (layer === undefined) return []
  return collectLayerCandidates(layer, text, options.turn, options.step)
}

function shortenRuleText(text, maximum = 60) {
  return text.length > maximum ? `${text.slice(0, maximum)}…` : text
}

/** Human-readable identity of a compiled rule for overlap errors. */
function describeCompiledRule(rule) {
  const location = typeof rule.file === 'string'
    ? `${rule.file}${Number.isInteger(rule.line) ? `:${rule.line}` : ''} · `
    : ''
  return `${location}depth ${rule.depth} 的规则 from=${JSON.stringify(shortenRuleText(rule.from))} → to=${JSON.stringify(shortenRuleText(rule.to))}`
}

const PREPARED_RULES = Symbol('preparedRules')
const preparedRuleSets = new WeakMap()
const EMPTY_PREPARED_RULES = { [PREPARED_RULES]: true, layers: [], ruleCount: 0 }

/**
 * Compile raw rules once: validate/normalize, group by depth, precompile every
 * non-plain regex, and build one literal automaton per depth. The result is
 * cached per raw rules array and reused by every text unit of every request
 * until the loader's workspace cache is invalidated.
 */
export function prepareRules(rules) {
  if (rules !== null && typeof rules === 'object' && rules[PREPARED_RULES] === true) return rules
  if (!Array.isArray(rules) || rules.length === 0) return EMPTY_PREPARED_RULES
  const cached = preparedRuleSets.get(rules)
  if (cached !== undefined) return cached

  const indexed = []
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]
    if (rule === null || typeof rule !== 'object') continue
    // Auto-generated prefix-compression rules live in rules/depth<N>.json and
    // are managed by the auto-compression stage; the text-rewrite engine skips
    // them so their selector is never matched as literal conversation text.
    if (rule.auto === true) continue
    if (typeof rule.from !== 'string' || rule.from.length === 0) continue
    if (typeof rule.to !== 'string') continue
    let options
    try {
      options = normalizeRuleOptions(rule)
    } catch {
      continue
    }
    let turns
    let lines
    let steps
    try {
      turns = normalizeScopeFilter(rule.turns, 'turns')
      lines = normalizeScopeFilter(rule.lines, 'lines')
      steps = normalizeScopeFilter(rule.steps, 'steps')
    } catch {
      continue
    }
    if (rule.from === rule.to) continue
    const compiled = {
      index,
      depth: effectiveDepth(rule),
      from: rule.from,
      to: rule.to,
      mode: options.mode,
      flags: options.flags,
      whole_word: options.whole_word,
    }
    if (turns !== undefined) compiled.turns = turns
    if (lines !== undefined) compiled.lines = lines
    if (steps !== undefined) compiled.steps = steps
    if (typeof rule.file === 'string' && rule.file.length > 0) compiled.file = rule.file
    if (Number.isInteger(rule.line) && rule.line > 0) compiled.line = rule.line
    if (!isPlainLiteral(compiled)) compiled.regex = compilePatternRegExp(compiled.from, compiled)
    indexed.push(compiled)
  }

  const byDepth = new Map()
  for (const rule of indexed) {
    let layer = byDepth.get(rule.depth)
    if (layer === undefined) {
      layer = { depth: rule.depth, plainRules: [], regexRules: [] }
      byDepth.set(rule.depth, layer)
    }
    if (isPlainLiteral(rule)) layer.plainRules.push(rule)
    else layer.regexRules.push(rule)
  }
  const layers = [...byDepth.values()].sort((a, b) => a.depth - b.depth)
  for (const layer of layers) {
    if (layer.plainRules.length > 0) layer.automaton = buildLiteralAutomaton(layer.plainRules)
  }
  const prepared = { [PREPARED_RULES]: true, layers, ruleCount: indexed.length }
  preparedRuleSets.set(rules, prepared)
  return prepared
}

/**
 * Replace every non-overlapping literal occurrence of `from` with `to`.
 * `String.prototype.split/join` is used so `$&`-style replacement patterns are
 * treated as plain text.
 */
export function replaceAllLiteral(text, from, to) {
  if (typeof text !== 'string' || typeof from !== 'string' || typeof to !== 'string') return text
  if (from.length === 0 || text.length === 0) return text
  return text.split(from).join(to)
}

/** Parsed rule lists cached per rules directory, keyed by file stat signature. */
const RULES_CACHE = new Map()
const MAX_RULES_CACHE = 64

/**
 * Load rules from a workspace.
 *
 * Canonical `depth<N>.json` files contain `{ "depth": N, "rules": [...] }`.
 * Entries may include `mode` ("literal" default, or "regex"), `flags`
 * (i/m/s; g/u always on) and `whole_word` (boolean). Non-default options are
 * included on returned rules so the snapshot can replay the exact rewrite.
 *
 * Returned order: depth ascending, then file name (code-unit order), then
 * array position. Missing directories, unreadable files, malformed JSON,
 * mismatched depth fields, invalid patterns/options and invalid entries are
 * skipped, so a bad rule can never break a model request.
 *
 * @returns {{ depth: number, file: string, line?: number, from: string, to: string, mode?: 'regex', flags?: string, whole_word?: true }[]}
 */
export function loadRulesSync(cwd, sessionId) {
  if (typeof cwd !== 'string' || cwd.length === 0) return []
  let dir
  try { dir = rulesDirFor(cwd, sessionId) } catch { return [] }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    invalidateRulesCache(cwd, sessionId)
    return []
  }
  const names = entries
    .filter((entry) => !entry.isDirectory() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => entry.name)
    .sort(compareNames)

  // Directory listings alone do not notice edits inside an existing file, so
  // fingerprint every candidate's size and nanosecond mtime. A signature hit
  // skips all reads, JSON parsing, validation and regex compilation.
  const fingerprint = []
  for (const file of names) {
    try {
      const stats = statSync(path.join(dir, file), { bigint: true })
      fingerprint.push(`${file}\0${stats.mtimeNs}\0${stats.size}`)
    } catch {
      fingerprint.push(`${file}\0?`)
    }
  }
  const signature = fingerprint.join('\n')
  const cacheKey = path.resolve(dir)
  const cached = RULES_CACHE.get(cacheKey)
  if (cached !== undefined && cached.signature === signature) return cached.rules

  const rules = loadRulesFromDisk(dir, names)
  RULES_CACHE.delete(cacheKey)
  RULES_CACHE.set(cacheKey, { signature, rules })
  while (RULES_CACHE.size > MAX_RULES_CACHE) RULES_CACHE.delete(RULES_CACHE.keys().next().value)
  return rules
}

/**
 * Drop the cached rule list for a workspace. Called after the in-process rule
 * writer writes a depth file; external edits are picked up automatically by
 * the stat fingerprint on the next load.
 */
export function invalidateRulesCache(cwd, sessionId) {
  if (typeof cwd !== 'string' || cwd.length === 0) return
  let key
  try { key = path.resolve(rulesDirFor(cwd, sessionId)) } catch { return }
  RULES_CACHE.delete(key)
  // A new array is created on the next load; any prepared plan keyed by the
  // old array becomes unreachable with it.
}

/**
 * Parse all candidate files without caching. Kept separate from
 * loadRulesSync so the fast path stays easy to audit.
 * @param {string} dir
 * @param {string[]} names
 */
function loadRulesFromDisk(dir, names) {
  const found = []
  for (const file of names) {
    let parsed
    try {
      const raw = readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '')
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if (parsed.enabled === false) continue

    const layerMatch = DEPTH_FILE_PATTERN.exec(file)
    if (layerMatch !== null) {
      const depth = Number(layerMatch[1])
      if (!isValidDepth(depth)) continue
      if (parsed.depth !== undefined && parsed.depth !== depth) continue
      if (!Array.isArray(parsed.rules)) continue
      for (let order = 0; order < parsed.rules.length; order++) {
        const item = parsed.rules[order]
        if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
        if (item.enabled === false) continue
        // v0.16: regular-expression rules are retired. Legacy regex entries
        // stay untouched on disk but are never compiled or applied.
        if (item.mode === 'regex') continue
        if (typeof item.from !== 'string' || item.from.length === 0) continue
        if (typeof item.to !== 'string') continue
        let options
        let scopedTurns
        let scopedLines
        let scopedSteps
        try {
          options = normalizeRuleOptions(item)
          scopedTurns = normalizeScopeFilter(item.turns, 'turns')
          scopedLines = normalizeScopeFilter(item.lines, 'lines')
          scopedSteps = normalizeScopeFilter(item.steps, 'steps')
        } catch {
          continue
        }
        const auto = item.auto === true
        if (item.from === item.to && !auto) continue
        if (auto && (!Number.isInteger(item.covered) || item.covered < 0)) continue
        const rule = { depth, file, from: item.from, to: item.to }
        if (auto) {
          rule.auto = true
          rule.covered = item.covered
          if (Array.isArray(item.generations)) rule.generations = item.generations
        }
        if (Number.isInteger(item.line) && item.line > 0) rule.line = item.line
        if (options.mode !== 'literal') rule.mode = options.mode
        if (options.flags !== '') rule.flags = options.flags
        if (options.whole_word) rule.whole_word = true
        if (scopedTurns !== undefined) rule.turns = scopedTurns
        if (scopedLines !== undefined) rule.lines = scopedLines
        if (scopedSteps !== undefined) rule.steps = scopedSteps
        found.push({ ...rule, _order: order })
      }
      continue
    }

    // v0.3 compatibility: a legacy top-level { from, to } file is one literal depth-1 rule.
    if (typeof parsed.from !== 'string' || parsed.from.length === 0) continue
    if (typeof parsed.to !== 'string') continue
    if (parsed.from === parsed.to) continue
    found.push({ depth: DEFAULT_DEPTH, file, from: parsed.from, to: parsed.to, _order: 0 })
  }

  found.sort((a, b) => a.depth - b.depth || compareNames(a.file, b.file) || a._order - b._order)
  return found.map(({ _order, ...rule }) => rule)
}

/** Depth actually used for a rule object; invalid/missing depths fall back to 1. */
function effectiveDepth(rule) {
  return isValidDepth(rule?.depth) ? rule.depth : DEFAULT_DEPTH
}

/**
 * Rewrite one text through all rule layers and record provenance.
 *
 * Rules are grouped by depth and layers run in ascending depth order, so a
 * higher depth sees the plain text produced by lower depths. Within one depth
 * every rule matches the SAME layer input (no same-depth cascading). All
 * matches of all rules at that depth are collected before rewriting:
 *
 * - Non-overlapping matches are independent replacements. Adjacent intervals
 *   are allowed and produce adjacent replacement text.
 * - Strictly overlapping intervals from two rules at the same depth are an
 *   error (`RuleOverlapError`): overlap is never merged or concatenated.
 * - A zero-length regex match is ignored.
 * - A rule's optional `turns` array limits it to matching conversation turns
 *   (1-based, counted from `role:'user'` message boundaries); its optional
 *   `lines` array limits it to matches contained entirely in the selected
 *   1-based physical lines of this depth's plain input. `options.turn` supplies
 *   the turn of the text unit being rewritten; undefined/0 admits no rule that
 *   has a `turns` filter.
 *
 * For every character of the final text, `starts[i]` / `ends[i]` (exclusive)
 * are original UTF-16 offsets. Every character of replacement text carries the
 * whole original interval of the match that produced it. `ruleIds[i]` is the
 * index (in the supplied rules array) of the rule that wrote character i, or
 * -1 for a copied original character. `layers` keeps the plain traced state
 * after each depth that actually changed the text, in ascending depth order.
 * Tags are not part of these plain layer views; apply `decorateTrace` to the
 * final state to get the model-visible view.
 *
 * @param {string} original
 * @param {{ from: string, to: string, depth?: number, mode?: string, flags?: string, whole_word?: boolean }[]} rules
 * @returns {{ text: string, starts: number[], ends: number[], ruleIds: number[], layers: { depth: number, text: string, starts: number[], ends: number[], ruleIds: number[] }[] }}
 */
export function rewriteTextWithMap(original, rules, options = {}) {
  const input = typeof original === 'string' ? original : ''
  const keepTrace = options?.provenance !== false
  const layers = []
  const identityTrace = () => {
    if (!keepTrace) return { text: input, starts: [], ends: [], ruleIds: [], layers }
    const length = input.length
    return {
      text: input,
      starts: Array.from({ length }, (_, index) => index),
      ends: Array.from({ length }, (_, index) => index + 1),
      ruleIds: Array(length).fill(-1),
      layers,
    }
  }

  if (input.length === 0) return identityTrace()
  const plan = prepareRules(rules)
  if (plan.ruleCount === 0) return identityTrace()

  // Provenance arrays are only allocated once a layer actually matches. Most
  // text blocks in a large request miss every rule, so they stay allocation-free.
  let state = null
  for (const layer of plan.layers) {
    // All matches at this depth are found against the same plain layer input.
    const layerText = state === null ? input : state.text
    const candidates = collectLayerCandidates(layer, layerText, options?.turn, options?.step)
    if (candidates.length === 0) continue

    if (state === null) {
      state = {
        text: input,
        starts: Array.from({ length: input.length }, (_, index) => index),
        ends: Array.from({ length: input.length }, (_, index) => index + 1),
        ruleIds: Array(input.length).fill(-1),
      }
    }

    // Start ascending, then rule load order, then end. Different rules at the
    // same depth may never overlap; adjacent intervals are allowed.
    candidates.sort((a, b) => a.start - b.start || a.rule.index - b.rule.index || a.end - b.end)
    let furthest = null
    for (const candidate of candidates) {
      if (furthest !== null && candidate.start < furthest.end) {
        const from = Math.max(0, Math.min(furthest.start, candidate.start))
        const to = Math.max(furthest.end, candidate.end)
        const snippet = layerText.slice(from, to)
        throw new RuleOverlapError(
          `规则匹配区间重叠（depth ${layer.depth}）：${describeCompiledRule(furthest.rule)} 与 ${describeCompiledRule(candidate.rule)} 在文本 ${JSON.stringify(shortenRuleText(snippet))} 的 [${furthest.start},${furthest.end}) 与 [${candidate.start},${candidate.end}) 重叠；同一 depth 的规则不得重叠，请删除或修改其中一条。`,
        )
      }
      if (furthest === null || candidate.end > furthest.end) furthest = candidate
    }

    const outText = []
    const outStarts = []
    const outEnds = []
    const outRuleIds = []
    let copiedUntil = 0

    for (const item of candidates) {
      // Copy untouched original text before this match.
      for (let k = copiedUntil; k < item.start; k++) {
        outText.push(state.text[k])
        outStarts.push(state.starts[k])
        outEnds.push(state.ends[k])
        outRuleIds.push(state.ruleIds[k])
      }
      // Replacement characters carry the matched original span and the rule
      // that wrote them. Intervals are guaranteed non-overlapping here.
      const spanStart = state.starts[item.start]
      const spanEnd = state.ends[item.end - 1]
      for (let k = 0; k < item.to.length; k++) {
        outText.push(item.to[k])
        outStarts.push(spanStart)
        outEnds.push(spanEnd)
        outRuleIds.push(item.rule.index)
      }
      copiedUntil = item.end
    }
    for (let k = copiedUntil; k < state.text.length; k++) {
      outText.push(state.text[k])
      outStarts.push(state.starts[k])
      outEnds.push(state.ends[k])
      outRuleIds.push(state.ruleIds[k])
    }

    state = {
      text: outText.join(''),
      starts: outStarts,
      ends: outEnds,
      ruleIds: outRuleIds,
    }
    if (keepTrace) {
      layers.push({
        depth: layer.depth,
        text: state.text,
        starts: state.starts.slice(),
        ends: state.ends.slice(),
        ruleIds: state.ruleIds.slice(),
      })
    } else {
      layers.push({ depth: layer.depth, text: state.text })
    }
  }

  if (state === null) return identityTrace()
  return { ...state, layers }
}

/**
 * Render the final model-visible view: every maximal contiguous run of
 * characters written by any rule (ruleIds[i] !== -1) is wrapped once as
 * `<replaced>…</replaced>`. Original copied characters stay outside tags.
 * Empty replacements (deletions) write no characters and therefore add no tag.
 * Tag characters are mapped to the original span of the run they surround so
 * reverse searching remains well defined.
 *
 * @param {{ text: string, starts: number[], ends: number[], ruleIds: number[] }} trace
 * @returns {{ text: string, starts: number[], ends: number[], ruleIds: number[] }}
 */
export function decorateTrace(trace) {
  const text = trace?.text ?? ''
  const starts = trace?.starts ?? []
  const ends = trace?.ends ?? []
  const ruleIds = trace?.ruleIds ?? []
  const outText = []
  const outStarts = []
  const outEnds = []
  const outRuleIds = []
  const pushTag = (tag, spanStart, spanEnd, ruleId) => {
    for (const char of tag) {
      outText.push(char)
      outStarts.push(spanStart)
      outEnds.push(spanEnd)
      outRuleIds.push(ruleId)
    }
  }
  let index = 0
  while (index < text.length) {
    if (ruleIds[index] === -1) {
      outText.push(text[index])
      outStarts.push(starts[index])
      outEnds.push(ends[index])
      outRuleIds.push(ruleIds[index])
      index++
      continue
    }
    let runEnd = index + 1
    while (runEnd < text.length && ruleIds[runEnd] !== -1) runEnd++
    const spanStart = starts[index]
    const spanEnd = ends[runEnd - 1]
    pushTag(REPLACED_OPEN_TAG, spanStart, spanEnd, ruleIds[index])
    for (let k = index; k < runEnd; k++) {
      outText.push(text[k])
      outStarts.push(starts[k])
      outEnds.push(ends[k])
      outRuleIds.push(ruleIds[k])
    }
    pushTag(REPLACED_CLOSE_TAG, spanStart, spanEnd, ruleIds[runEnd - 1])
    index = runEnd
  }
  return { text: outText.join(''), starts: outStarts, ends: outEnds, ruleIds: outRuleIds }
}

/** Merge a marked UTF-16 interval into a sorted list of disjoint marked runs. */
function markRange(intervals, start, end) {
  if (end <= start) return
  const last = intervals[intervals.length - 1]
  if (last !== undefined && start <= last[1]) {
    if (end > last[1]) last[1] = end
  } else {
    intervals.push([start, end])
  }
}

/**
 * Fast request-path rewrite: same layered matching/overlap semantics as
 * rewriteTextWithMap, but it tracks only the final marked runs needed for
 * `<replaced>` decoration instead of three arrays per character. Whole
 * auto-compressed histories can be millions of characters; provenance is only
 * needed by rewind/search, which continues to use rewriteTextWithMap.
 *
 * @param {string} original
 * @param {object[]} rules
 * @param {{ turn?: number, decorate?: boolean }} [options]
 * @returns {string}
 */
export function rewriteTextFast(original, rules, options = {}) {
  const input = typeof original === 'string' ? original : ''
  if (input.length === 0) return ''
  const plan = prepareRules(rules)
  if (plan.ruleCount === 0) return input
  let text = input
  let marked = []
  for (const layer of plan.layers) {
    const candidates = collectLayerCandidates(layer, text, options.turn, options.step)
    if (candidates.length === 0) continue
    candidates.sort((a, b) => a.start - b.start || a.rule.index - b.rule.index || a.end - b.end)
    let furthest = null
    for (const candidate of candidates) {
      if (furthest !== null && candidate.start < furthest.end) {
        const from = Math.max(0, Math.min(furthest.start, candidate.start))
        const to = Math.max(furthest.end, candidate.end)
        const snippet = text.slice(from, to)
        throw new RuleOverlapError(
          `规则匹配区间重叠（depth ${layer.depth}）：${describeCompiledRule(furthest.rule)} 与 ${describeCompiledRule(candidate.rule)} 在文本 ${JSON.stringify(shortenRuleText(snippet))} 的 [${furthest.start},${furthest.end}) 与 [${candidate.start},${candidate.end}) 重叠；同一 depth 的规则不得重叠，请删除或修改其中一条`,
        )
      }
      if (furthest === null || candidate.end > furthest.end) furthest = candidate
    }

    const out = []
    let outLength = 0
    let copiedUntil = 0
    let markCursor = 0
    const nextMarked = []
    const copyRange = (from, to) => {
      if (to <= from) return
      out.push(text.slice(from, to))
      while (markCursor < marked.length && marked[markCursor][1] <= from) markCursor++
      while (markCursor < marked.length && marked[markCursor][0] < to) {
        const interval = marked[markCursor]
        const start = outLength + Math.max(interval[0], from) - from
        const end = outLength + Math.min(interval[1], to) - from
        markRange(nextMarked, start, end)
        if (interval[1] > to) break
        markCursor++
      }
      outLength += to - from
    }
    for (const item of candidates) {
      copyRange(copiedUntil, item.start)
      if (item.to.length > 0) {
        const start = outLength
        out.push(item.to)
        outLength += item.to.length
        markRange(nextMarked, start, outLength)
      }
      copiedUntil = item.end
    }
    copyRange(copiedUntil, text.length)
    text = out.join('')
    marked = nextMarked
  }

  if (options.decorate === false || marked.length === 0) return text
  const out = []
  let copiedUntil = 0
  for (const [start, end] of marked) {
    if (start > copiedUntil) out.push(text.slice(copiedUntil, start))
    out.push(REPLACED_OPEN_TAG, text.slice(start, end), REPLACED_CLOSE_TAG)
    copiedUntil = end
  }
  if (copiedUntil < text.length) out.push(text.slice(copiedUntil))
  return out.join('')
}

/** Rewrite one string into the final decorated model-visible text. */
export function rewriteText(text, rules, options = {}) {
  return rewriteTextFast(text, rules, { turn: options.turn, decorate: true })
}

/** Whether `text` parses as a JSON object (never an array/null/scalar). */
export function isJsonObjectText(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

/** Rewrite one content block, returning the same object when nothing matched. */
function rewriteBlock(block, rules, turn, plain = false) {
  if (block === null || typeof block !== 'object') return block
  if (TEXT_BLOCK_TYPES.has(block.type) && typeof block.text === 'string') {
    const text = rewriteTextFast(block.text, rules, { turn, decorate: !plain })
    return text === block.text ? block : { ...block, text }
  }
  if (block.type === 'tool-call' && typeof block.arguments === 'string' && block.arguments.length > 0) {
    const text = rewriteTextFast(block.arguments, rules, { turn, decorate: false })
    if (text === block.arguments) return block
    // Arguments are replayed as JSON by the adapters (pi-ai parses them with
    // JSON.parse and falls back to {} on malformed text). They are therefore
    // never wrapped in <replaced> tags, and a rewrite that would leave
    // anything other than a JSON object is ignored for this block. The
    // intermediate `plain` view used by the planner is not validated.
    if (!plain && !isJsonObjectText(text)) return block
    return { ...block, arguments: text }
  }
  return block
}

/**
 * Walk every text-bearing request unit once, assigning scope ordinals in a
 * single place so extraction, rewriting and preflight cannot drift.
 *
 * `turn` counts role:"user" messages (1-based). `step` is the request-local
 * assistant-generation ordinal: an assistant message completes the next
 * generation and gets that ordinal; its immediately following tool results
 * inherit it; user/developer/other conversation input points at the next
 * generation (completed assistant messages + 1). Top-level system and leading
 * system/developer messages before any conversation context have step 0.
 * This is derived from options.messages only, not a session-log step counter.
 */
export function* iterateContextUnits(options) {
  if (options === null || typeof options !== 'object') return
  if (typeof options.system === 'string' && options.system.length > 0) {
    yield { source: 'system', location: 'system', text: options.system, turn: 0, step: 0, contentKind: 'system' }
  }
  if (!Array.isArray(options.messages)) return
  let turn = 0
  let completedAssistants = 0
  let recentAssistantStep = null
  let conversationStarted = false
  for (let index = 0; index < options.messages.length; index++) {
    const message = options.messages[index]
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'unknown'
    if (role === 'user') turn += 1
    let step
    if (role === 'assistant') {
      completedAssistants += 1
      recentAssistantStep = completedAssistants
      conversationStarted = true
      step = recentAssistantStep
    } else if (role === 'tool') {
      step = recentAssistantStep ?? (conversationStarted ? completedAssistants + 1 : 0)
      conversationStarted = true
    } else {
      const leadingControl = !conversationStarted && (role === 'system' || role === 'developer')
      step = leadingControl ? 0 : completedAssistants + 1
      if (!leadingControl) conversationStarted = true
      recentAssistantStep = null
    }
    const content = message.content
    if (typeof content === 'string') {
      if (content.length > 0) {
        yield {
          source: 'message', location: `messages[${index}] · ${role} · string`,
          text: content, turn, step, role, messageIndex: index, contentKind: 'string',
        }
      }
      continue
    }
    if (!Array.isArray(content)) continue
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex]
      if (block === null || typeof block !== 'object') continue
      if (TEXT_BLOCK_TYPES.has(block.type) && typeof block.text === 'string' && block.text.length > 0) {
        yield {
          source: 'message', location: `messages[${index}].content[${blockIndex}] · ${role} · ${block.type}`,
          text: block.text, turn, step, role, messageIndex: index, blockIndex, block, contentKind: block.type,
        }
      } else if (block.type === 'tool-call' && typeof block.arguments === 'string' && block.arguments.length > 0) {
        yield {
          source: 'message', location: `messages[${index}].content[${blockIndex}] · ${role} · tool-call.arguments`,
          text: block.arguments, turn, step, role, messageIndex: index, blockIndex, block, contentKind: 'arguments',
        }
      }
    }
  }
}

/**
 * Collect every replacement-eligible text unit of a model request in stable
 * order (see iterateContextUnits for scope ordinals). Top-level system is first,
 * then string message content and text/reasoning/tool-call-argument blocks.
 * Empty units and non-text metadata are not included.
 */
export function extractContextUnits(options) {
  return Array.from(iterateContextUnits(options), (unit) => ({
    location: unit.location, text: unit.text, turn: unit.turn, step: unit.step,
  }))
}

/** Tool-call ids whose results must be passed through untouched. */
export function collectExemptToolCallIds(messages, names) {
  if (names.size === 0 || !Array.isArray(messages)) return undefined
  let ids
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
      if (typeof block.id === 'string' && names.has(block.name)) (ids ??= new Set()).add(block.id)
    }
  }
  return ids
}

/**
 * Produce a rewritten GenerateOptions for one model call without mutating the
 * caller's (possibly deep-frozen) request. Returns the input object itself when
 * no rule matches anywhere.
 *
 * Scope: top-level `system` string, plus `text` and `reasoning` blocks of every
 * message (system / developer / user / assistant / tool alike), rewritten into
 * the decorated visible view where replaced runs are wrapped in
 * `<replaced>…</replaced>`. `tool-call` argument strings are rewritten too, but
 * without `<replaced>` decoration and only when the result is still a valid
 * JSON object (otherwise that block keeps its original arguments). Tool
 * schemas, images, files and other tool metadata are untouched.
 *
 * `exemptToolNames` names tools whose role:'tool' results bypass rewriting.
 * `exemptToolCallIds` names additional role:'tool' results to bypass, used for
 * containers such as a run_code result that carried a nested PTC call.
 *
 * @param {object} options
 * @param {{ depth?: number, file?: string, line?: number, from: string, to: string, mode?: string, flags?: string, whole_word?: boolean }[]} rules
 * @param {{ exemptToolNames?: Iterable<string>, exemptToolCallIds?: Iterable<string>, plain?: boolean, errors?: { location: string, error: unknown }[] }} [control]
 */
export function rewriteRequest(options, rules, control = {}) {
  if (options === null || typeof options !== 'object') return options
  const plan = prepareRules(rules)
  if (plan.ruleCount === 0) return options
  const plain = control.plain === true
  const errors = Array.isArray(control.errors) ? control.errors : undefined
  // A bad unit (for example two legacy/manual rules that overlap) must not
  // discard every valid rule for the whole request or disable auto compression.
  // Leave that unit unchanged and report it to the caller instead.
  const failed = (location, error) => {
    if (errors !== undefined) errors.push({ location, error })
    return true
  }
  const exemptNames = control.exemptToolNames instanceof Set ? control.exemptToolNames : new Set(control.exemptToolNames ?? [])
  const exemptIds = collectExemptToolCallIds(options.messages, exemptNames)
  const extraExemptIds = control.exemptToolCallIds instanceof Set ? control.exemptToolCallIds : new Set(control.exemptToolCallIds ?? [])
  const isExempt = (unit) => {
    if (unit.role !== 'tool') return false
    return (exemptIds !== undefined && exemptIds.has(unit.message?.toolCallId)) || (extraExemptIds.size > 0 && extraExemptIds.has(unit.message?.toolCallId))
  }

  let system = options.system
  let systemChanged = false
  const edits = new Map()
  for (const rawUnit of iterateContextUnits(options)) {
    if (rawUnit.source === 'message') rawUnit.message = options.messages[rawUnit.messageIndex]
    if (isExempt(rawUnit)) continue
    const errorLocation = rawUnit.source === 'system'
      ? 'system'
      : rawUnit.contentKind === 'string'
        ? `messages[${rawUnit.messageIndex}].content`
        : rawUnit.location
    let next
    try {
      next = rewriteTextFast(rawUnit.text, plan, {
        turn: rawUnit.turn, step: rawUnit.step,
        decorate: rawUnit.contentKind === 'arguments' ? false : !plain,
      })
    } catch (error) {
      failed(errorLocation, error)
      continue
    }
    // Tool-call arguments must remain a JSON object for real requests. The
    // plain planning view deliberately skips this final validation.
    if (rawUnit.contentKind === 'arguments' && !plain && !isJsonObjectText(next)) continue
    if (next === rawUnit.text) continue
    if (rawUnit.source === 'system') {
      system = next
      systemChanged = true
      continue
    }
    let edit = edits.get(rawUnit.messageIndex)
    if (rawUnit.contentKind === 'string') {
      edits.set(rawUnit.messageIndex, { kind: 'string', text: next })
      continue
    }
    if (edit === undefined) {
      edit = { kind: 'blocks', blocks: new Map() }
      edits.set(rawUnit.messageIndex, edit)
    }
    edit.blocks.set(rawUnit.blockIndex, {
      ...rawUnit.block,
      [rawUnit.contentKind === 'arguments' ? 'arguments' : 'text']: next,
    })
  }

  if (!systemChanged && edits.size === 0) return options
  let messages = options.messages
  if (edits.size > 0) {
    messages = options.messages.slice()
    for (const [index, edit] of edits) {
      const message = options.messages[index]
      let content
      if (edit.kind === 'string') {
        content = edit.text
      } else {
        content = message.content.slice()
        for (const [blockIndex, block] of edit.blocks) content[blockIndex] = block
      }
      messages[index] = { ...message, content }
    }
  }
  const rewritten = { ...options, messages }
  if (systemChanged) rewritten.system = system
  return rewritten
}
