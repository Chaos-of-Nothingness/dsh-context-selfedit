/**
 * The model-facing `context_replace` tool.
 *
 * It is a plain DSH ToolDefinition that adds or updates one matching rule in
 * the calling session's workspace. Rules live in per-session, per-depth layer
 * files under `<workspace>/.dsh/context-manager/<sessionId>/rules/`:
 * `depth<N>.json` holds every rule
 * of depth N together with its physical line number and optional matching
 * options (flags, whole_word). The new rule takes effect on the next
 * model request; the request that is currently running is never mutated.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_DEPTH,
  MAX_DEPTH,
  MAX_SCOPE_VALUES,
  depthFileName,
  findRuleMatches,
  isValidDepth,
  invalidateRulesCache,
  loadRulesSync,
  normalizeRuleOptions,
  normalizeScopeFilter,
  rewriteTextFast,
  rulesDirFor,
} from './replace.js'
import { rulesSubdirFor } from './session-paths.js'
import { noteNestedCall } from './protected-calls.js'

export const REPLACE_TOOL_NAME = 'context_replace'

/** Upper bound for one side of a rule created through the tool. */
export const MAX_RULE_TEXT_LENGTH = 20000

/** Upper bound accepted for the optional scope lists in tool arguments. */
export { MAX_SCOPE_VALUES }

const DESCRIPTION = [
  '为当前会话的工作区新增或更新一条“匹配 → 替换文本”的上下文规则，让之后发往模型的上下文按规则改写。from 一律按字面量精确匹配，不支持正则表达式、通配符或替换引用。',
  '规则只属于当前会话，按 depth（层级）存放在 .dsh/context-manager/<sessionId>/rules/depth<N>.json 中，同一 depth 的所有规则都在同一个文件里；每条记录自己的 from、to、物理行号 line 以及可选的 whole_word、turns、lines。',
  'depth 默认 1，是 1–1000000 的整数；层级越大越晚应用，因此高层级可以替换低层级产生的文本，也可以直接替换原文。',
  'from 和 to 都按原样写入，to 中的 $1、$& 等占位符不会展开。可选 flags 仅保留字面量忽略大小写选项 i；mode、flags 的 m/s 等正则选项已移除，传入会被拒绝。whole_word=true 只保留不被 Unicode 字母、数字或下划线包围的整词。',
  'turns 和 lines 是可选的范围筛选：turns 是正整数数组（从 1 开始计回合，每条 role="user" 消息开启一个新回合），规则只在选中的回合生效；lines 是正整数数组（从 1 开始计当前层级输入文本的物理行号，按换行符划分），一次匹配必须完整落在选中的行内才生效。两项同时给出时须同时满足。省略表示不按该项筛选。',
  '同一 depth 的规则基于同一份层输入同时匹配，不互相级联；同一 depth 的不同规则匹配区间禁止重叠（相邻可以）：新规则若在当前上下文中与同层已有规则的匹配区间重叠，会直接报错且不写入。',
  '自动压缩兜底生成的也是本目录里的普通规则，不带任何特殊字段：每条规则从一个新的 depth 开始，from 是一整段旧文本块（或一整段旧 tool-call arguments），to 默认是「更早的上下文」；折叠旧 tool-call arguments 时 to 是 JSON 对象 {"replaced":"更早的上下文"}。模型可以像自己写的规则一样用 context_read_original 定位原文/规则行号，再用本工具更新它，或用 context_delete_rule 删除其中一条来只展开那一小块原文；每条自动规则只覆盖一个旧文本块。',
  'allow_multiple 默认 false：新增/更新前会按当前会话快照，在规则所在 depth 的输入文本上统计 from 的匹配数（应用 turns/lines 筛选后）；多于 1 处时直接报错且不写入。显式传 true 才允许一条规则匹配多处。若当前还没有快照，则只做保存，无法统计。',
  '最终发往模型的文本中，被规则写入的连续字符段会用 <replaced>…</replaced> 包起来（tool-call.arguments 内的改写不加标签，见下）；中间层看到的是尚未加标签的纯文本，所以高层级匹配不会看到标签。to 为空只删除字符，不产生标签。',
  '同一 depth 已有相同匹配条件（from、whole_word、turns、lines 都相同）时更新那一条的 to；否则追加到该 depth 文件末尾。每次调用都会更新各条 line。新规则从下一次模型请求起生效，to 可为空字符串以删除。',
  '替换作用于之后请求里的 system、各消息的 text / reasoning 文本，以及 assistant 的 tool-call 块 arguments 字符串（argument 文本同样参与字面量匹配；改写结果必须是合法 JSON 对象，否则该块保持原文；arguments 里的改写不加 <replaced> 标签）。不改会话日志、界面、工具定义或其它元数据。',
  '需要查看替换前原文时用 context_read_original；删除规则用 context_delete_rule。',
].join('')

const PARAMETERS = {
  type: 'object',
  properties: {
    from: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_RULE_TEXT_LENGTH,
      description: '要精确匹配的原始文本（字面量，不是正则）。必须逐字一致（含空白）；不能全为空白。',
    },
    to: {
      type: 'string',
      maxLength: MAX_RULE_TEXT_LENGTH,
      description: '替换文本，可为空字符串以删除匹配到的文本。按字面写入，$1 等引用不展开。',
    },
    depth: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_DEPTH,
      default: DEFAULT_DEPTH,
      description: '替换层级，默认 1。越大越晚应用；高层级可以替换低层级产生的文本。同一 depth 的规则共用一个 depth<N>.json 文件。',
    },
    flags: {
      type: 'string',
      enum: ['', 'i'],
      default: '',
      description: '可选，仅支持空串或 i（字面量忽略大小写）。不再支持正则标志 m/s。',
    },
    whole_word: {
      type: 'boolean',
      default: false,
      description: 'true 时仅匹配不被 Unicode 字母、数字或下划线包围的整词（默认为 false）。',
    },
    turns: {
      type: 'array',
      items: { type: 'integer', minimum: 1, maximum: 1000000 },
      minItems: 1,
      maxItems: MAX_SCOPE_VALUES,
      description: '可选。只在这些回合适用本规则（从 1 开始计，每遇到一条 role="user" 消息开启一个新回合）；同一回合的后续 assistant/tool/user 消息属于同一回合。省略表示所有回合。',
    },
    lines: {
      type: 'array',
      items: { type: 'integer', minimum: 1, maximum: 1000000 },
      minItems: 1,
      maxItems: MAX_SCOPE_VALUES,
      description: '可选。只在这些行适用本规则（从 1 开始，按当前 depth 的输入文本中的换行符划分）；一次匹配必须完整落在选中的行内。省略表示所有行。',
    },
    allow_multiple: {
      type: 'boolean',
      default: false,
      description: '是否允许这条规则在当前上下文中匹配多处，默认 false。为 false 时，若按当前快照统计到的匹配数大于 1，工具直接报错且不写入规则；传 true 才允许。',
    },
  },
  required: ['from', 'to'],
  additionalProperties: false,
}

const KNOWN_ARGUMENTS = new Set(['from', 'to', 'depth', 'flags', 'whole_word', 'turns', 'lines', 'allow_multiple'])

function fail(message) {
  throw new Error(`${REPLACE_TOOL_NAME}: ${message}`)
}

function validate(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('参数必须是一个对象')
  for (const key of Object.keys(args)) {
    if (key === 'mode') {
      if (args.mode !== 'literal') fail('正则匹配已移除，只支持字面量精确匹配（mode 只能省略或为 literal）')
      continue
    }
    if (!KNOWN_ARGUMENTS.has(key)) fail(`不支持的参数 "${key}"；可用参数为 from、to、depth、flags、whole_word、turns、lines、allow_multiple`)
  }
  if (typeof args.from !== 'string') fail('from 必填，且必须是字符串')
  if (args.from.length === 0) fail('from 不能为空字符串')
  if (args.from.trim().length === 0) fail('from 不能全是空白')
  if (args.from.length > MAX_RULE_TEXT_LENGTH) fail(`from 过长（最多 ${MAX_RULE_TEXT_LENGTH} 个字符）`)
  if (typeof args.to !== 'string') fail('to 必填，且必须是字符串')
  if (args.to.length > MAX_RULE_TEXT_LENGTH) fail(`to 过长（最多 ${MAX_RULE_TEXT_LENGTH} 个字符）`)
  let options
  try {
    options = normalizeRuleOptions({ flags: args.flags, whole_word: args.whole_word })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  let turns
  let lines
  try {
    turns = normalizeScopeFilter(args.turns, 'turns')
    lines = normalizeScopeFilter(args.lines, 'lines')
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  if (args.from === args.to) fail('from 与 to 相同，替换不会产生变化')
  const depth = args.depth === undefined ? DEFAULT_DEPTH : args.depth
  if (!isValidDepth(depth)) fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  const allowMultiple = args.allow_multiple === undefined ? false : args.allow_multiple
  if (typeof allowMultiple !== 'boolean') fail('allow_multiple 必须是布尔值')
  return {
    from: args.from,
    to: args.to,
    depth,
    flags: options.flags,
    whole_word: options.whole_word,
    ...(turns === undefined ? {} : { turns }),
    ...(lines === undefined ? {} : { lines }),
    allow_multiple: allowMultiple,
  }
}

function layerError(name, message) {
  return new Error(`现有规则文件 ${name} ${message}，请先修复该文件后再添加规则`)
}

/** Canonical identity of a rule's matching condition and optional scope. */
function matcherKeyWithOptions(value, options, scope = {}) {
  return JSON.stringify([
    value.from,
    options.flags,
    options.whole_word,
    scope.turns === undefined ? null : scope.turns,
    scope.lines === undefined ? null : scope.lines,
  ])
}

function matcherKey(value) {
  const options = normalizeRuleOptions({ flags: value.flags, whole_word: value.whole_word })
  const turns = normalizeScopeFilter(value.turns, 'turns')
  const lines = normalizeScopeFilter(value.lines, 'lines')
  return matcherKeyWithOptions(value, options, { turns, lines })
}

/**
 * Read one depth layer file for updating.
 * Missing file => empty list. Invalid existing content is reported instead of
 * being silently overwritten, so a typo in a hand-edited file is never lost.
 */
function readLayerEntries(filePath, depth) {
  const name = depthFileName(depth)
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { existed: false, entries: [] }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw layerError(name, '不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw layerError(name, '最外层必须是对象')
  if (parsed.enabled === false) throw layerError(name, '被 enabled:false 整体停用，请先恢复该层')
  if (parsed.depth !== undefined && parsed.depth !== depth) throw layerError(name, `的 depth 字段与文件名不一致（文件名是 ${depth}）`)

  let rawRules
  if (Array.isArray(parsed.rules)) rawRules = parsed.rules
  else if (parsed.rules === undefined && typeof parsed.from === 'string' && typeof parsed.to === 'string') rawRules = [parsed]
  else throw layerError(name, '缺少 rules 数组')

  const entries = []
  for (let index = 0; index < rawRules.length; index++) {
    const item = rawRules[index]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw layerError(name, `的 rules[${index}] 不是对象`)
    // v0.16: regex rules are retired. Keep the raw entry for line-numbering
    // and lossless round-trips, but never load/apply or expose it as active.
    if (item.mode === 'regex' || (typeof item.flags === 'string' && /[ms]/.test(item.flags))) {
      entries.push({ __legacyRegex: true, raw: item })
      continue
    }
    if (typeof item.from !== 'string' || item.from.length === 0 || typeof item.to !== 'string') throw layerError(name, `的 rules[${index}] 缺少字符串 from/to`)
    let options
    try {
      options = normalizeRuleOptions({ mode: item.mode, flags: item.flags, whole_word: item.whole_word })
    } catch (error) {
      throw layerError(name, `的 rules[${index}] 匹配选项无效：${error instanceof Error ? error.message : String(error)}`)
    }
    let turns
    let lines
    try {
      turns = normalizeScopeFilter(item.turns, 'turns')
      lines = normalizeScopeFilter(item.lines, 'lines')
    } catch (error) {
      throw layerError(name, `的 rules[${index}] 范围筛选无效：${error instanceof Error ? error.message : String(error)}`)
    }
    const auto = item.auto === true
    if (auto) {
      if (!Number.isInteger(item.covered) || item.covered < 0) throw layerError(name, `的 rules[${index}] 自动压缩规则缺少有效的 covered 计数`)
      if (item.generations !== undefined && !Array.isArray(item.generations)) throw layerError(name, `的 rules[${index}] 自动压缩规则的 generations 必须是数组`)
      if (options.whole_word) throw layerError(name, `的 rules[${index}] 自动压缩规则只支持普通字面量选项`)
    }
    if (item.from === item.to && !auto) throw layerError(name, `的 rules[${index}] 的 from 与 to 相同`)
    const entry = { from: item.from, to: item.to }
    if (item.flags === 'i') entry.flags = 'i'
    if (options.whole_word) entry.whole_word = true
    if (turns !== undefined) entry.turns = [...turns]
    if (lines !== undefined) entry.lines = [...lines]
    if (item.enabled === false) entry.enabled = false
    if (auto) {
      entry.auto = true
      entry.covered = item.covered
      if (Array.isArray(item.generations)) entry.generations = item.generations
    }
    // Non-enumerable lookup key; serializeLayerFile writes fields explicitly.
    Object.defineProperty(entry, '_matcherKey', { value: matcherKeyWithOptions(item, options, { turns, lines }), enumerable: false })
    entries.push(entry)
  }
  return { existed: true, entries }
}

/**
 * Render a layer file where each rule is one physical line. The first rule is
 * on line 4 (line 1 `{`, line 2 `depth`, line 3 `rules` opening, line 4 first
 * entry); `line` stored on each entry is therefore its real line in this file.
 */
function serializeLayerFile(depth, entries) {
  const lines = ['{', `  "depth": ${depth},`, '  "rules": [']
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (entry.__legacyRegex === true) {
      lines.push(`    ${JSON.stringify({ ...entry.raw, line: index + 4 })}${index === entries.length - 1 ? '' : ','}`)
      continue
    }
    const value = { from: entry.from, to: entry.to, line: index + 4 }
    if (entry.flags === 'i') value.flags = 'i'
    if (entry.whole_word === true) value.whole_word = true
    if (Array.isArray(entry.turns) && entry.turns.length > 0) value.turns = entry.turns
    if (Array.isArray(entry.lines) && entry.lines.length > 0) value.lines = entry.lines
    if (entry.enabled === false) value.enabled = false
    if (entry.auto === true) {
      value.auto = true
      value.covered = entry.covered
      if (Array.isArray(entry.generations)) value.generations = entry.generations
    }
    lines.push(`    ${JSON.stringify(value)}${index === entries.length - 1 ? '' : ','}`)
  }
  lines.push('  ]', '}')
  return `${lines.join('\n')}\n`
}

/**
 * Append auto-generated ordinary literal rules to one new depth layer in the
 * session's rules directory. They are plain `{from, to, line}` entries with no
 * extra metadata. The whole batch is written with one read + one write.
 *
 * @returns {{ name: string, filePath: string, depth: number, added: number, firstLine: number, count: number }}
 */
export function appendRulesToDepthSync(cwd, sessionId, depth, rules) {
  if (!isValidDepth(depth)) throw new Error(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (!Array.isArray(rules) || rules.length === 0) return { name: depthFileName(depth), filePath: '', depth, added: 0, firstLine: 0, count: 0 }
  const dir = rulesDirFor(cwd, sessionId)
  mkdirSync(dir, { recursive: true })
  const name = depthFileName(depth)
  const filePath = path.join(dir, name)
  const { entries } = readLayerEntries(filePath, depth)
  const firstLine = entries.length + 4
  for (const rule of rules) {
    if (rule === null || typeof rule !== 'object' || typeof rule.from !== 'string' || rule.from.length === 0) throw new Error('自动规则的 from 必须是非空字符串')
    if (typeof rule.to !== 'string') throw new Error('自动规则的 to 必须是字符串')
    if (rule.from === rule.to) throw new Error('自动规则的 from 与 to 不能相同')
    const entry = { from: rule.from, to: rule.to }
    Object.defineProperty(entry, '_matcherKey', {
      value: matcherKeyWithOptions(entry, { flags: '', whole_word: false }, {}),
      enumerable: false,
    })
    entries.push(entry)
  }
  writeFileSync(filePath, serializeLayerFile(depth, entries), 'utf8')
  invalidateRulesCache(cwd, sessionId)
  return { name, filePath, depth, added: rules.length, firstLine, count: entries.length }
}

/**
 * Remove v0.10 legacy `auto:true` special entries from a session's layer files.
 * Auto compression now emits ordinary literal rules instead. Kept only for
 * one-time cleanup of existing workspaces; returns the number removed.
 */
export function stripLegacyAutoRulesSync(cwd, sessionId) {
  const dir = rulesDirFor(cwd, sessionId)
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir).sort()) {
    const match = /^depth([1-9]\d*)\.json$/.exec(name)
    if (match === null) continue
    const depth = Number(match[1])
    if (!isValidDepth(depth)) continue
    const filePath = path.join(dir, name)
    const { entries } = readLayerEntries(filePath, depth)
    if (!entries.some((entry) => entry.auto === true)) continue
    const filtered = entries.filter((entry) => entry.auto !== true)
    removed += entries.length - filtered.length
    writeFileSync(filePath, serializeLayerFile(depth, filtered), 'utf8')
  }
  if (removed > 0) invalidateRulesCache(cwd, sessionId)
  return removed
}

/**
 * Add or update a rule in `rules/depth<depth>.json`.
 *
 * - Same depth + same matching condition (from, flags, whole_word) + same
 *   `to` (enabled): nothing is written.
 * - Same depth + same matching condition with another `to` (or disabled): that
 *   entry is updated in place and re-enabled; its line number is kept.
 * - Otherwise the rule is appended at the end of the depth file.
 * - Every write renumbers `line` for all entries so the stored numbers always
 *   match the file's physical lines.
 *
 * @param {string} cwd
 * @param {{ from: string, to: string, depth?: number, whole_word?: boolean, turns?: number[], lines?: number[], allow_multiple?: boolean }} rule
 * @param {string} sessionId
 * @returns {{ name: string, path: string, filePath: string, depth: number, line: number, status: 'added' | 'updated' | 'exists', count: number, changed: boolean }}
 */
export function saveRuleToDepthSync(cwd, rule, sessionId) {
  const depth = rule?.depth === undefined ? DEFAULT_DEPTH : rule.depth
  if (!isValidDepth(depth)) throw new Error(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (typeof rule?.from !== 'string' || rule.from.length === 0) throw new Error('from 必须是非空字符串')
  if (typeof rule?.to !== 'string') throw new Error('to 必须是字符串')
  let options
  try {
    options = normalizeRuleOptions({ mode: rule.mode, flags: rule.flags, whole_word: rule.whole_word })
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  let turns
  let lines
  try {
    turns = normalizeScopeFilter(rule.turns, 'turns')
    lines = normalizeScopeFilter(rule.lines, 'lines')
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (rule.from === rule.to) throw new Error('from 与 to 相同，替换不会产生变化')
  const normalized = { from: rule.from, to: rule.to, depth }
  if (options.flags !== '') normalized.flags = options.flags
  if (options.whole_word) normalized.whole_word = true
  if (turns !== undefined) normalized.turns = turns
  if (lines !== undefined) normalized.lines = lines

  const dir = rulesDirFor(cwd, sessionId)
  mkdirSync(dir, { recursive: true })
  const name = depthFileName(depth)
  const filePath = path.join(dir, name)
  const { entries } = readLayerEntries(filePath, depth)
  const key = matcherKey(normalized)

  let index = entries.findIndex((entry) => entry._matcherKey === key)
  let status
  if (index !== -1) {
    const existing = entries[index]
    if (existing.to === normalized.to && existing.enabled !== false) {
      return { name, path: filePath, filePath, depth, line: index + 4, status: 'exists', count: entries.length, changed: false }
    }
    existing.to = normalized.to
    delete existing.enabled
    status = 'updated'
  } else {
    entries.push(normalized)
    index = entries.length - 1
    status = 'added'
  }

  writeFileSync(filePath, serializeLayerFile(depth, entries), 'utf8')
  invalidateRulesCache(cwd, sessionId)
  return { name, path: filePath, filePath, depth, line: index + 4, status, count: entries.length, changed: true }
}

/** Backward-compatible alias for callers of the v0.3 helper. */
export const saveRuleFileSync = saveRuleToDepthSync

/**
 * Delete one rule entry by its 0-based array index from `depth<N>.json`.
 * `line` is recomputed for the remaining entries. Missing files and invalid
 * line indices produce explicit errors; nothing is written on error.
 */
export function deleteRuleFromDepthSync(cwd, depth, index, sessionId) {
  if (!isValidDepth(depth)) throw new Error(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (!Number.isInteger(index) || index < 0) throw new Error('规则行号无效')
  const name = depthFileName(depth)
  const filePath = path.join(rulesDirFor(cwd, sessionId), name)
  const { existed, entries } = readLayerEntries(filePath, depth)
  if (!existed) throw new Error(`规则文件 ${name} 不存在`)
  if (index >= entries.length) {
    const range = entries.length === 0 ? '当前文件没有规则' : `当前规则位于第 4–${entries.length + 3} 行`
    throw new Error(`第 ${index + 4} 行不是 ${name} 中的有效规则行（${range}）`)
  }
  const [removed] = entries.splice(index, 1)
  writeFileSync(filePath, serializeLayerFile(depth, entries), 'utf8')
  invalidateRulesCache(cwd, sessionId)
  return { name, path: filePath, filePath, depth, line: index + 4, removed, count: entries.length, changed: true }
}

/** Read-only peek at one canonical rule by its physical line, for safe deletion. */
export function peekRuleAtLineSync(cwd, depth, line, sessionId) {
  if (!isValidDepth(depth)) throw new Error(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (!Number.isInteger(line) || line < 4) return undefined
  const name = depthFileName(depth)
  const filePath = path.join(rulesDirFor(cwd, sessionId), name)
  const { existed, entries } = readLayerEntries(filePath, depth)
  if (!existed) return undefined
  return entries[line - 4]
}

const snapshotLayerInputs = new WeakMap()

/**
 * Plain input of one depth for every snapshot unit, cached per snapshot and
 * rule set. `rules` is normally the current on-disk rule list: using it (not
 * only snapshot.rules) lets a second context_replace call in the same turn see
 * rules added by the first call and any lower-depth effect they have.
 */
function layerInputsForSnapshot(snapshot, rules, depth) {
  let byRules = snapshotLayerInputs.get(snapshot)
  if (byRules === undefined) {
    byRules = new Map()
    snapshotLayerInputs.set(snapshot, byRules)
  }
  let byDepth = byRules.get(rules)
  if (byDepth === undefined) {
    byDepth = new Map()
    byRules.set(rules, byDepth)
  }
  if (byDepth.has(depth)) return byDepth.get(depth)
  const units = Array.isArray(snapshot.units) ? snapshot.units : []
  const depthOf = (rule) => (isValidDepth(rule?.depth) ? rule.depth : DEFAULT_DEPTH)
  const lower = rules.filter((rule) => rule !== null && typeof rule === 'object' && depthOf(rule) < depth)
  const inputs = units.map((unit) => {
    const original = typeof unit?.original === 'string' ? unit.original : ''
    if (original.length === 0 || lower.length === 0) return original
    const turn = Number.isInteger(unit?.turn) ? unit.turn : 0
    return rewriteTextFast(original, lower, { turn, decorate: false })
  })
  byDepth.set(depth, inputs)
  return inputs
}

function shortenText(text, maximum = 60) {
  return text.length > maximum ? `${text.slice(0, maximum)}…` : text
}

function ruleLabel(rule) {
  const location = typeof rule?.file === 'string'
    ? `${rule.file}${Number.isInteger(rule.line) ? `:${rule.line}` : ''} · `
    : ''
  return `${location}from=${JSON.stringify(shortenText(String(rule?.from ?? '')))} → to=${JSON.stringify(shortenText(String(rule?.to ?? '')))}`
}

/**
 * Preflight a candidate rule against the latest main-request snapshot:
 * 1. count its matches (after turns/lines scope) over every unit's input text
 *    at this depth; reject more than one unless allow_multiple is true;
 * 2. reject any overlap with an existing rule at the same depth.
 * No snapshot means no context to inspect, so saving is allowed. `currentRules`
 * is the current on-disk rule list (falling back to snapshot.rules for direct
 * callers without one), so consecutive saves in one turn see each other.
 */
function checkCandidateAgainstSnapshot(snapshot, candidate, allowMultiple, currentRules) {
  if (snapshot === undefined || snapshot === null) return
  if (!Array.isArray(snapshot.units) || !Array.isArray(snapshot.rules)) return
  const rules = Array.isArray(currentRules) ? currentRules : snapshot.rules
  let inputs
  try {
    inputs = layerInputsForSnapshot(snapshot, rules, candidate.depth)
  } catch (error) {
    throw new Error(`当前上下文已有规则在重建 depth ${candidate.depth} 输入时出错：${error instanceof Error ? error.message : String(error)}`)
  }
  const key = matcherKey(candidate)
  const depthOf = (rule) => (isValidDepth(rule?.depth) ? rule.depth : DEFAULT_DEPTH)
  const existing = rules.filter((rule) => {
    if (rule === null || typeof rule !== 'object' || depthOf(rule) !== candidate.depth) return false
    try {
      return matcherKey(rule) !== key
    } catch {
      return true
    }
  })
  let total = 0
  const samples = []
  for (let index = 0; index < snapshot.units.length; index++) {
    const text = inputs[index] ?? ''
    if (text.length === 0) continue
    const unit = snapshot.units[index] ?? {}
    const turn = Number.isInteger(unit.turn) ? unit.turn : 0
    const fresh = findRuleMatches(text, [candidate], candidate.depth, { turn })
    if (fresh.length === 0) continue
    total += fresh.length
    const location = typeof unit.location === 'string' ? unit.location : `unit[${index}]`
    if (samples.length < 3) samples.push(`${location} [${fresh[0].start},${fresh[0].end})`)
    if (existing.length > 0) {
      const oldHits = findRuleMatches(text, existing, candidate.depth, { turn })
      for (const hit of fresh) {
        for (const old of oldHits) {
          if (hit.start >= old.end || hit.end <= old.start) continue
          const snippet = text.slice(Math.max(0, Math.min(hit.start, old.start)), Math.min(text.length, Math.max(hit.end, old.end)))
          throw new Error(
            `与同一 depth 已有规则匹配区间重叠：新规则 ${ruleLabel(candidate)} 的 [${hit.start},${hit.end}) 与已有规则 ${ruleLabel(old.rule)} 的 [${old.start},${old.end}) 在 ${location} 文本 ${JSON.stringify(shortenText(snippet))} 上重叠；同一 depth 的规则不得重叠，未写入。请修改 depth/from，或先用 context_delete_rule 删除冲突规则。`,
          )
        }
      }
    }
  }
  if (!allowMultiple && total > 1) {
    throw new Error(
      `from 在当前上下文中匹配到 ${total} 处（例如 ${samples.join('；')}），allow_multiple=false（默认）只允许唯一匹配，未写入。请把 from 写得更具体，或用 turns / lines 限定范围，或显式传 allow_multiple:true。`,
    )
  }
}

/**
 * Build the replace tool definition.
 * @param {{ resolveWorkspace: (sessionId: string) => string | undefined, protectedCallIds?: Map<string, Set<string>>, snapshots?: Map<string, object> }} options
 */
export function createReplaceTool({ resolveWorkspace, protectedCallIds, snapshots }) {
  return {
    name: REPLACE_TOOL_NAME,
    host: 'independent',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value) }],
    },
    async execute(args, exec) {
      try {
        const checked = validate(args)
        if (exec !== null && typeof exec === 'object' && exec.signal?.aborted) fail('调用已取消')
        const sessionId = exec?.agent?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          fail('只能在某个会话的模型调用中运行（拿不到调用者会话）')
        }
        let cwd
        try {
          cwd = resolveWorkspace(sessionId)
        } catch (error) {
          fail(`读取会话工作区失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (typeof cwd !== 'string' || cwd.length === 0) fail('当前会话没有可用的工作区目录，无法写入规则文件')
        let currentRules
        try {
          currentRules = loadRulesSync(cwd, sessionId)
        } catch {
          currentRules = undefined
        }
        try {
          checkCandidateAgainstSnapshot(snapshots?.get(sessionId), checked, checked.allow_multiple, currentRules)
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error))
        }
        let saved
        try {
          saved = saveRuleToDepthSync(cwd, checked, sessionId)
        } catch (error) {
          fail(`写入规则文件失败：${error instanceof Error ? error.message : String(error)}`)
        }
        noteNestedCall(sessionId, exec, protectedCallIds)
        const relative = path.join(rulesSubdirFor(sessionId), saved.name)
        const tail = '从下一次模型请求起生效；可用 context_read_original 检索替换前原文。'
        if (saved.status === 'added') {
          return `已添加替换规则，写入 ${relative}（depth ${saved.depth}，第 ${saved.line} 行）。${tail}`
        }
        if (saved.status === 'updated') {
          return `已更新 depth ${saved.depth} 中同一匹配条件（含 turns/lines 范围）的规则，写入 ${relative}（第 ${saved.line} 行）。${tail}`
        }
        return `规则已存在（depth ${saved.depth}，第 ${saved.line} 行），位于 ${relative}，未重复写入。${tail}`
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith(`${REPLACE_TOOL_NAME}:`)) throw error
        fail(message)
      }
    },
  }
}
