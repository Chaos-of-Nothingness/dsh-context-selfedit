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
  MAX_SCOPE_NUMBER,
  MAX_SCOPE_VALUES,
  RuleOverlapError,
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
import { MAX_RULE_TEXT_LENGTH, normalizeWindowTokens, textBudgetError, tokenBudgetForWindow } from './limits.js'

export const REPLACE_TOOL_NAME = 'context_replace'
export { MAX_RULE_TEXT_LENGTH, MAX_SCOPE_VALUES }

/** Batch bounds for filter-generated rules. */
export const MAX_GENERATED_RULES = 256
export const MAX_GENERATED_BATCH_BYTES = 4 * 1024 * 1024

const DESCRIPTION = [
  '为当前会话的工作区新增或更新“匹配 → 替换文本”的上下文规则，让之后发往模型的上下文按规则改写。默认提供 from 时是字面量精确规则；省略 from 时进入“按筛选生成”模式：由工具从最新主请求快照抽取范围内所有可替换文本块，生成普通字面量规则（from=整块目标层输入，to=给定摘要）。不支持正则、通配符或 $1 引用。',
  '规则只属于当前会话，按 depth（层级）存放在 .dsh/context-manager/<sessionId>/rules/depth<N>.json。普通规则含 from、to、line，以及可选 flags、whole_word、turns、steps、lines；同 depth 同匹配条件（含范围）更新原规则 to，否则追加。',
  '精确模式 depth 默认 1；筛选生成模式 depth 默认“已有最大规则 depth + 1”（没有规则则 1），显式给出则使用该层。层级越大越晚应用，高层看到低层产生的纯文本。',
  'turns 按 role="user" 消息计回合；steps 是仅从 options.messages 稳定计算的请求内 assistant-generation ordinal（顶层/前置 system 为 0；assistant 消息取已完成 assistant 数；其后 tool 结果继承该步；user/developer 等对话输入指向下一生成步），不等同于官方全日志 sessionStats 步数。lines 是目标层输入文本的 1-based 物理行。各筛选取交集，可省略表示不限制。',
  '可用 turns/steps/lines 正整数数组（升序去重，各最多 10000 项）；精确和生成模式都可用闭区间 turn_range={start,end}、step_range={start,end}，与同类数组互斥，展开成普通数组保存，宽度最多 10000。筛选生成模式必须至少提供回合或步筛选之一；lines 只能取交集，不能单独触发。kinds 可选 text/reasoning/arguments，默认为三类全部。',
  '筛选生成模式仅处理已完成回合（turn 小于最新回合），除非 include_current_turn:true。排除顶层 system、system/developer 消息及运行时豁免的管理工具结果。文本/推理块 to 原样写入；tool-call.arguments 整块使用合法 JSON 对象 to={"replaced":给定文本}，同一 from 跨 kind 且 to 不同时整批拒绝。to 为空只允许不含 arguments 的批次。空块、纯空白块、from===to 的块跳过。生成模式拒绝非空 flags 或 whole_word:true。',
  '生成模式整批先校验后一次写入：每条 from 必须在目标层所有有效单元上只整块命中目标块，任何子串/范围外/被排除单元的命中都整批拒绝，allow_multiple:true 也只放宽同一 from 覆盖多个目标整块。allow_multiple 默认 false：匹配多于一处即报错且不写入（精确模式在没有快照时仍只保存；生成模式必须有快照，低层重建以当前磁盘规则为准）。',
  '同一 depth 的规则基于同一份层输入同时匹配，不互相级联；同层不同规则命中区间禁止重叠。精确模式与旧调用行为保持兼容；from、to 及检索 query 在已知模型窗口时各限估算 tokens ≤ floor(windowTokens×10%)，未知窗口回退旧字符上限（from/to 20000，query 400）。',
  '最终发给模型的替换字符段包 <replaced>…</replaced>（tool-call.arguments 不加标签；改写后必须仍是合法 JSON 对象否则该块保持原文）；中间层只看到纯文本。to 为空只删除字符不产生标签。替换只作用于后续请求副本，不改日志、界面或工具定义。查看原文用 context_read_original；删除规则用 context_delete_rule。',
].join('')

const PARAMETERS = {
  type: 'object',
  properties: {
    from: {
      type: 'string',
      minLength: 1,
      description: '可选：要精确匹配的原始文本（字面量，不是正则，必须逐字一致且不能全为空白）。省略且仅省略时进入按筛选生成模式；预算随模型窗口动态调整。',
    },
    to: {
      type: 'string',
      description: '必填。替换文本或摘要，按字面写入，$1 等引用不展开。精确模式可为空删除；筛选生成模式空字符串只允许不含 arguments 的批次。预算随模型窗口动态调整。',
    },
    depth: { type: 'integer', minimum: 1, maximum: MAX_DEPTH, description: '替换层级。精确模式默认 1；筛选生成模式省略时取已有最大规则 depth+1（没有则 1），显式给出则使用该层。' },
    flags: { type: 'string', enum: ['', 'i'], default: '', description: '精确模式可选，仅支持空串或 i（字面量忽略大小写）；筛选生成模式必须为空。' },
    whole_word: { type: 'boolean', default: false, description: '精确模式可选：仅匹配不被 Unicode 字母、数字或下划线包围的整词；筛选生成模式必须为 false。' },
    turns: {
      type: 'array', items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER }, minItems: 1, maxItems: MAX_SCOPE_VALUES,
      description: '正整数回合数组，从 1 开始，每条 role="user" 消息加一。规则只匹配这些回合；生成模式用作范围筛选，与 turn_range 互斥。',
    },
    turn_range: {
      type: 'object', properties: { start: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER }, end: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER } },
      required: ['start', 'end'], additionalProperties: false,
      description: '闭区间 {start,end}，1≤start≤end，宽度≤10000；与 turns 互斥，写入规则时展开成普通升序 turns 数组。',
    },
    steps: {
      type: 'array', items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER }, minItems: 1, maxItems: MAX_SCOPE_VALUES,
      description: '正整数请求内 assistant-generation ordinal 数组（从 options.messages 计算，顶层/前置 system 为 0；按要求步骤筛选取交集）。与 step_range 互斥。',
    },
    step_range: {
      type: 'object', properties: { start: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER }, end: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER } },
      required: ['start', 'end'], additionalProperties: false,
      description: 'steps 的闭区间 {start,end}，宽度≤10000；与 steps 互斥，写入时展开成普通升序 steps 数组。',
    },
    lines: {
      type: 'array', items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER }, minItems: 1, maxItems: MAX_SCOPE_VALUES,
      description: '正整数物理行数组，按目标 depth 输入文本换行符从 1 计；匹配必须完整落在选中行内。精确模式为可选筛选；生成模式只作交集收窄。',
    },
    kinds: {
      type: 'array', items: { type: 'string', enum: ['text', 'reasoning', 'arguments'] }, minItems: 1, maxItems: 3, uniqueItems: true,
      description: '仅筛选生成模式：抽取哪些块。text 含字符串消息与 text 块，另有 reasoning 与 tool-call.arguments；默认全选。不写入规则。',
    },
    include_current_turn: { type: 'boolean', default: false, description: '仅筛选生成模式：是否允许最新（可能仍在进行的）回合。默认 false，防止误吞当前用户输入或同回合后续输出。' },
    allow_multiple: { type: 'boolean', default: false, description: '是否允许一条规则命中多处，默认 false。生成模式中 true 只放宽“同一 from 覆盖多个目标整块”，任何子串或非目标命中始终拒绝。' },
  },
  required: ['to'],
  additionalProperties: false,
}

const KNOWN_ARGUMENTS = new Set(['from', 'to', 'depth', 'flags', 'whole_word', 'turns', 'turn_range', 'steps', 'step_range', 'lines', 'kinds', 'include_current_turn', 'allow_multiple'])

function fail(message) {
  throw new Error(`${REPLACE_TOOL_NAME}: ${message}`)
}

function normalizeScopeSelection(args, name, rangeName) {
  const hasList = args[name] !== undefined
  const hasRange = args[rangeName] !== undefined
  if (hasList && hasRange) fail(`${name} 与 ${rangeName} 只能使用一种，不能同时提供`)
  if (hasRange) {
    const range = args[rangeName]
    if (range === null || typeof range !== 'object' || Array.isArray(range)) fail(`${rangeName} 必须是 {start,end} 闭区间对象`)
    for (const key of Object.keys(range)) if (key !== 'start' && key !== 'end') fail(`${rangeName} 只支持 start、end 字段`)
    const { start, end } = range
    for (const [label, value] of [['start', start], ['end', end]]) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_SCOPE_NUMBER) {
        fail(`${rangeName}.${label} 必须是 1–${MAX_SCOPE_NUMBER} 之间的整数`)
      }
    }
    if (start > end) fail(`${rangeName} 要求 start ≤ end`)
    if (end - start + 1 > MAX_SCOPE_VALUES) fail(`${rangeName} 区间宽度最多 ${MAX_SCOPE_VALUES}`)
    return normalizeScopeFilter(Array.from({ length: end - start + 1 }, (_, index) => start + index), name)
  }
  return normalizeScopeFilter(args[name], name)
}

function validate(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('参数必须是一个对象')
  for (const key of Object.keys(args)) {
    if (key === 'mode') {
      if (args.mode !== 'literal') fail('正则匹配已移除，只支持字面量精确匹配（mode 只能省略或为 literal）')
      continue
    }
    if (!KNOWN_ARGUMENTS.has(key)) fail(`不支持的参数 "${key}"；可用参数为 from、to、depth、flags、whole_word、turns、turn_range、steps、step_range、lines、kinds、include_current_turn、allow_multiple`)
  }
  const generated = args.from === undefined
  if (!generated) {
    if (typeof args.from !== 'string') fail('from 必须是字符串（或省略 from 进入按筛选生成模式）')
    if (args.from.length === 0) fail('from 不能为空字符串')
    if (args.from.trim().length === 0) fail('from 不能全是空白')
  }
  if (typeof args.to !== 'string') fail(generated ? 'to 必填：省略 from 时必须提供摘要/替换文本 to' : 'to 必填，且必须是字符串')
  let options
  try {
    options = normalizeRuleOptions({ flags: args.flags, whole_word: args.whole_word })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  let turns
  let steps
  let lines
  try {
    turns = normalizeScopeSelection(args, 'turns', 'turn_range')
    steps = normalizeScopeSelection(args, 'steps', 'step_range')
    lines = normalizeScopeFilter(args.lines, 'lines')
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  if (!generated && args.from === args.to) fail('from 与 to 相同，替换不会产生变化')
  if (generated) {
    if (turns === undefined && steps === undefined) fail('省略 from 时必须至少提供 turns、turn_range、steps 或 step_range 之一来限定范围；lines 只能作为交集')
    if (options.flags !== '' || options.whole_word) fail('按筛选生成模式只支持普通字面量：flags 必须为空且 whole_word 不能为 true')
  } else {
    if (args.turn_range !== undefined || args.step_range !== undefined) {
      // Ranges are valid in exact mode too; they were already expanded above.
    }
    for (const key of ['kinds', 'include_current_turn']) {
      if (args[key] !== undefined) fail(`${key} 仅用于省略 from 的按筛选生成模式`)
    }
  }
  let kinds
  if (generated) {
    const requested = args.kinds === undefined ? ['text', 'reasoning', 'arguments'] : args.kinds
    if (!Array.isArray(requested) || requested.length === 0 || requested.length > 3) fail('kinds 必须是非空数组，取值只能是 text、reasoning、arguments')
    const allowed = new Set(['text', 'reasoning', 'arguments'])
    for (const kind of requested) if (!allowed.has(kind)) fail(`kinds 含有不支持的块类型 ${JSON.stringify(kind)}；可用 text、reasoning、arguments`)
    kinds = [...new Set(requested)]
    if (typeof (args.include_current_turn ?? false) !== 'boolean') fail('include_current_turn 必须是布尔值')
  }
  let depth
  if (args.depth !== undefined) {
    if (!isValidDepth(args.depth)) fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
    depth = args.depth
  } else if (!generated) depth = DEFAULT_DEPTH
  const allowMultiple = args.allow_multiple === undefined ? false : args.allow_multiple
  if (typeof allowMultiple !== 'boolean') fail('allow_multiple 必须是布尔值')
  return {
    generated,
    ...(generated ? {} : { from: args.from }),
    to: args.to,
    ...(depth === undefined ? {} : { depth }),
    flags: options.flags,
    whole_word: options.whole_word,
    ...(turns === undefined ? {} : { turns }),
    ...(steps === undefined ? {} : { steps }),
    ...(lines === undefined ? {} : { lines }),
    ...(generated ? { kinds, include_current_turn: args.include_current_turn ?? false } : {}),
    allow_multiple: allowMultiple,
  }
}

/** Enforce the window-derived token budget or the legacy unknown-window caps. */
function checkInputBudgets(checked, windowTokens, existingRules) {
  if (!checked.generated) {
    const fromError = textBudgetError(checked.from, windowTokens, 'from')
    if (fromError !== undefined) {
      // Editing only the `to` of an already existing long rule (for example an
      // auto-compression rule) does not introduce a new oversized literal.
      const key = matcherKey(checked)
      const alreadyExists = Array.isArray(existingRules) && existingRules.some((rule) => {
        if (rule?.depth !== checked.depth) return false
        try { return matcherKey(rule) === key } catch { return false }
      })
      if (!alreadyExists) fail(fromError)
    }
  }
  const toError = textBudgetError(checked.to, windowTokens, 'to')
  if (toError !== undefined) fail(toError)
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
    scope.steps === undefined ? null : scope.steps,
    scope.lines === undefined ? null : scope.lines,
  ])
}

function matcherKey(value) {
  const options = normalizeRuleOptions({ flags: value.flags, whole_word: value.whole_word })
  const turns = normalizeScopeFilter(value.turns, 'turns')
  const steps = normalizeScopeFilter(value.steps, 'steps')
  const lines = normalizeScopeFilter(value.lines, 'lines')
  return matcherKeyWithOptions(value, options, { turns, steps, lines })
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
    let steps
    let lines
    try {
      turns = normalizeScopeFilter(item.turns, 'turns')
      steps = normalizeScopeFilter(item.steps, 'steps')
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
    if (steps !== undefined) entry.steps = [...steps]
    if (lines !== undefined) entry.lines = [...lines]
    if (item.enabled === false) entry.enabled = false
    if (auto) {
      entry.auto = true
      entry.covered = item.covered
      if (Array.isArray(item.generations)) entry.generations = item.generations
    }
    // Non-enumerable lookup key; serializeLayerFile writes fields explicitly.
    Object.defineProperty(entry, '_matcherKey', { value: matcherKeyWithOptions(item, options, { turns, steps, lines }), enumerable: false })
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
    if (Array.isArray(entry.steps) && entry.steps.length > 0) value.steps = entry.steps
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
 * @param {{ from: string, to: string, depth?: number, whole_word?: boolean, turns?: number[], steps?: number[], lines?: number[], allow_multiple?: boolean }} rule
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
  let steps
  let lines
  try {
    turns = normalizeScopeFilter(rule.turns, 'turns')
    steps = normalizeScopeFilter(rule.steps, 'steps')
    lines = normalizeScopeFilter(rule.lines, 'lines')
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (rule.from === rule.to) throw new Error('from 与 to 相同，替换不会产生变化')
  const normalized = { from: rule.from, to: rule.to, depth }
  if (options.flags !== '') normalized.flags = options.flags
  if (options.whole_word) normalized.whole_word = true
  if (turns !== undefined) normalized.turns = turns
  if (steps !== undefined) normalized.steps = steps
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
 * Commit an already preflighted batch of plain literal rules to one depth file.
 * Existing ordinary rules with the same matcher key are updated in place;
 * everything else is appended. The file is read once and written at most once.
 */
export function saveRulesBatchToDepthSync(cwd, rules, sessionId, depth) {
  if (!isValidDepth(depth)) throw new Error(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (!Array.isArray(rules) || rules.length === 0) throw new Error('批量规则不能为空')
  const dir = rulesDirFor(cwd, sessionId)
  const name = depthFileName(depth)
  const filePath = path.join(dir, name)
  const { entries } = readLayerEntries(filePath, depth)
  const results = []
  let changed = false
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]
    if (rule === null || typeof rule !== 'object') throw new Error(`批量规则[${index}] 不是对象`)
    if (typeof rule.from !== 'string' || rule.from.length === 0) throw new Error('批量规则的 from 必须是非空字符串')
    if (typeof rule.to !== 'string') throw new Error('批量规则的 to 必须是字符串')
    if (rule.from === rule.to) throw new Error('批量规则的 from 与 to 不能相同')
    const normalized = { from: rule.from, to: rule.to }
    for (const key of ['turns', 'steps', 'lines']) {
      if (Array.isArray(rule[key]) && rule[key].length > 0) normalized[key] = [...rule[key]]
    }
    if (rule.flags === 'i') normalized.flags = 'i'
    if (rule.whole_word === true) normalized.whole_word = true
    Object.defineProperty(normalized, '_matcherKey', { value: matcherKey(rule), enumerable: false })
    const key = normalized._matcherKey
    const found = entries.findIndex((entry) => entry.auto !== true && entry.__legacyRegex !== true && entry._matcherKey === key)
    if (found !== -1) {
      const existing = entries[found]
      if (existing.to === normalized.to && existing.enabled !== false) {
        results.push({ from: rule.from, to: rule.to, line: found + 4, status: 'exists' })
        continue
      }
      existing.to = normalized.to
      delete existing.enabled
      changed = true
      results.push({ from: rule.from, to: rule.to, line: found + 4, status: 'updated' })
      continue
    }
    entries.push(normalized)
    changed = true
    results.push({ from: rule.from, to: rule.to, line: entries.length + 3, status: 'added' })
  }
  if (changed) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(filePath, serializeLayerFile(depth, entries), 'utf8')
    invalidateRulesCache(cwd, sessionId)
  }
  const lines = results.map((item) => item.line)
  return {
    name, filePath, depth, changed, results, count: entries.length,
    added: results.filter((item) => item.status === 'added').length,
    updated: results.filter((item) => item.status === 'updated').length,
    exists: results.filter((item) => item.status === 'exists').length,
    firstLine: lines.length === 0 ? 0 : Math.min(...lines),
    lastLine: lines.length === 0 ? 0 : Math.max(...lines),
  }
}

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
    const step = Number.isInteger(unit?.step) ? unit.step : 0
    return rewriteTextFast(original, lower, { turn, step, decorate: false })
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
 * 1. count its matches (after turns/steps/lines scope) over every unit's input text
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
    const step = Number.isInteger(unit.step) ? unit.step : 0
    const fresh = findRuleMatches(text, [candidate], candidate.depth, { turn, step })
    if (fresh.length === 0) continue
    total += fresh.length
    const location = typeof unit.location === 'string' ? unit.location : `unit[${index}]`
    if (samples.length < 3) samples.push(`${location} [${fresh[0].start},${fresh[0].end})`)
    if (existing.length > 0) {
      const oldHits = findRuleMatches(text, existing, candidate.depth, { turn, step })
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
      `from 在当前上下文中匹配到 ${total} 处（例如 ${samples.join('；')}），allow_multiple=false（默认）只允许唯一匹配，未写入。请把 from 写得更具体，或用 turns / steps / lines 限定范围，或显式传 allow_multiple:true。`,
    )
  }
}

function generatedDepth(cwd, sessionId, currentRules, explicitDepth) {
  if (explicitDepth !== undefined) return explicitDepth
  let highest = 0
  for (const rule of currentRules) if (isValidDepth(rule?.depth) && rule.depth > highest) highest = rule.depth
  if (highest >= MAX_DEPTH) fail(`已有规则达到最大 depth ${MAX_DEPTH}，无法自动创建新层`)
  return highest + 1
}

function generatedUnitMeta(unit) {
  const location = typeof unit.location === 'string' ? unit.location : 'context'
  const role = typeof unit.role === 'string' ? unit.role : (/ · (system|developer|user|assistant|tool) · /.exec(location)?.[1] ?? 'unknown')
  let kind = unit.contentKind
  if (kind === 'string') kind = 'text'
  if (kind === undefined) {
    if (location === 'system') kind = 'system'
    else if (location.endsWith('tool-call.arguments')) kind = 'arguments'
    else if (location.endsWith(' · reasoning')) kind = 'reasoning'
    else if (location.endsWith(' · string')) kind = 'string'
    else kind = 'text'
  }
  return { location, role, kind, source: unit.source ?? (location === 'system' ? 'system' : 'message') }
}

function generatedRuntimeExempt(unit, meta, protectedSet) {
  if (meta.role !== 'tool') return false
  if (unit.exemptByToolName === true) return true
  return typeof unit.toolCallId === 'string' && protectedSet.has(unit.toolCallId)
}

/** Whether the whole block [0,text.length) lies inside selected physical lines. */
function blockWithinLines(text, lines) {
  if (lines === undefined) return true
  let lastLine = 1
  for (let index = 0; index < text.length - 1; index++) if (text.charCodeAt(index) === 10) lastLine++
  const selected = new Set(lines)
  for (let line = 1; line <= lastLine; line++) if (!selected.has(line)) return false
  return true
}

function scopeSummary(label, values) {
  if (!Array.isArray(values) || values.length === 0) return `${label}=未限定`
  const consecutive = values.length > 1 && values[values.length - 1] - values[0] === values.length - 1
  if (consecutive) return `${label}=${values[0]}–${values[values.length - 1]}`
  if (values.length <= 6) return `${label}=[${values.join(',')}]`
  return `${label}=[${values.slice(0, 5).join(',')},… 共 ${values.length} 项]`
}

/**
 * Plan ordinary literal rules from the latest snapshot with no file writes.
 * All targets are whole text units at depth D after re-applying the current
 * on-disk lower-depth rules; every literal hit over the effective request
 * surface is checked against the target set before a batch is returned.
 */
function planGeneratedRules(snapshot, currentRules, depth, checked, windowTokens, protectedSet) {
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.units)) fail('没有可用的最新主请求原文快照；省略 from 的筛选生成必须先经过一次主模型请求')
  let plainInputs
  try {
    plainInputs = layerInputsForSnapshot(snapshot, currentRules, depth)
  } catch (error) {
    fail(`重建 depth ${depth} 的目标层输入失败，未写入：${error instanceof Error ? error.message : String(error)}`)
  }
  let latestTurn = 0
  if (Number.isInteger(snapshot.latestTurn)) latestTurn = snapshot.latestTurn
  else for (const unit of snapshot.units) if (Number.isInteger(unit?.turn) && unit.turn > latestTurn) latestTurn = unit.turn

  const targets = []
  const targetByUnit = new Map()
  let skippedNoop = 0
  let skippedBlank = 0
  const encodedArgumentsTo = JSON.stringify({ replaced: checked.to })
  for (let index = 0; index < snapshot.units.length; index++) {
    const unit = snapshot.units[index]
    if (unit === null || typeof unit !== 'object') continue
    const text = plainInputs[index] ?? ''
    if (typeof text !== 'string' || text.length === 0) continue
    const meta = generatedUnitMeta(unit)
    if (meta.source === 'system' || meta.role === 'system' || meta.role === 'developer') continue
    if (generatedRuntimeExempt(unit, meta, protectedSet)) continue
    if (!checked.include_current_turn && latestTurn > 0 && unit.turn >= latestTurn) continue
    if (checked.turns !== undefined && !(Number.isInteger(unit.turn) && checked.turns.includes(unit.turn))) continue
    if (checked.steps !== undefined && !(Number.isInteger(unit.step) && checked.steps.includes(unit.step))) continue
    if (checked.lines !== undefined && !blockWithinLines(text, checked.lines)) continue
    if (!checked.kinds.includes(meta.kind)) continue
    if (text.trim().length === 0) { skippedBlank++; continue }
    const actualTo = meta.kind === 'arguments' ? encodedArgumentsTo : checked.to
    if (meta.kind === 'arguments' && checked.to.length === 0) {
      fail('to 为空字符串只允许生成不含 tool-call.arguments 的批次，未写入；请把 kinds 限定为 text/reasoning，或提供非空摘要')
    }
    if (text === actualTo) { skippedNoop++; continue }
    const fromError = textBudgetError(text, windowTokens, 'from')
    if (fromError !== undefined) fail(`生成规则[${shortenText(unit.location ?? `unit[${index}]`, 60)}] 的 ${fromError}，整批未写入`)
    const toError = textBudgetError(actualTo, windowTokens, 'to')
    if (toError !== undefined) fail(`生成规则[${shortenText(unit.location ?? `unit[${index}]`, 60)}] 的 ${toError}，整批未写入`)
    const target = {
      unitIndex: index, kind: meta.kind, from: text, to: actualTo,
      turn: Number.isInteger(unit.turn) ? unit.turn : 0,
      step: Number.isInteger(unit.step) ? unit.step : 0,
      location: meta.location,
    }
    targets.push(target)
    targetByUnit.set(index, target)
  }
  if (targets.length === 0) {
    fail(`在当前筛选范围内没有可生成的目标整块（跳过纯空白 ${skippedBlank}、已是目标文本 ${skippedNoop}），未写入。请调整回合/步/行范围或 kinds；默认不含当前回合与受保护消息`)
  }

  const groups = new Map()
  for (const target of targets) {
    let group = groups.get(target.from)
    if (group === undefined) {
      group = { from: target.from, to: target.to, targets: [] }
      groups.set(target.from, group)
    } else if (group.to !== target.to) {
      fail(`同一批中 from=${JSON.stringify(shortenText(target.from))} 同时出现在文本类与 tool-call.arguments 目标块，需要不同的 to；整批未写入。请用 kinds 或更窄范围拆分`)
    }
    group.targets.push(target)
  }
  if (groups.size > MAX_GENERATED_RULES) fail(`本次需生成 ${groups.size} 条规则，超过单批上限 ${MAX_GENERATED_RULES}，未写入；请缩窄范围分批生成`)
  const usedTurns = [...new Set(targets.map((target) => target.turn).filter((value) => value > 0))].sort((a, b) => a - b)
  const usedSteps = [...new Set(targets.map((target) => target.step).filter((value) => value > 0))].sort((a, b) => a - b)
  const candidates = []
  for (const group of groups.values()) {
    const rule = {
      from: group.from, to: group.to, depth,
      // Persist only ordinals that actually contain target blocks. This keeps
      // an excluded/current turn or kind out of the generated rule's scope.
      ...(checked.turns === undefined ? {} : { turns: usedTurns }),
      ...(checked.steps === undefined ? {} : { steps: usedSteps }),
      ...(checked.lines === undefined ? {} : { lines: checked.lines }),
    }
    candidates.push({ rule, targets: group.targets })
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(candidates.map((item) => item.rule)), 'utf8')
  if (serializedBytes > MAX_GENERATED_BATCH_BYTES) fail(`本次生成规则的序列化体积 ${serializedBytes} 字节超过单批上限 ${MAX_GENERATED_BATCH_BYTES}，未写入；请缩小范围分批生成`)

  for (const { rule, targets: groupTargets } of candidates) {
    let totalHits = 0
    for (let index = 0; index < snapshot.units.length; index++) {
      const unit = snapshot.units[index]
      if (unit === null || typeof unit !== 'object') continue
      const meta = generatedUnitMeta(unit)
      if (generatedRuntimeExempt(unit, meta, protectedSet)) continue
      const text = plainInputs[index] ?? ''
      if (typeof text !== 'string' || text.length === 0) continue
      const hits = findRuleMatches(text, [rule], depth, {
        turn: Number.isInteger(unit.turn) ? unit.turn : 0,
        step: Number.isInteger(unit.step) ? unit.step : 0,
      })
      for (const hit of hits) {
        const target = targetByUnit.get(index)
        if (hit.start !== 0 || hit.end !== text.length || target === undefined || target.to !== rule.to) {
          const kindText = target === undefined ? '非目标/被排除文本块' : '子串或非整块命中'
          fail(`生成候选 from=${JSON.stringify(shortenText(rule.from))} → to=${JSON.stringify(shortenText(rule.to))} 在 ${shortenText(meta.location)} 的 [${hit.start},${hit.end})（文本长度 ${text.length}）发生${kindText}命中，可能误伤其他范围，整批未写入。请缩窄 turns/steps/lines/kinds`)
        }
        totalHits++
      }
    }
    if (!checked.allow_multiple && totalHits > 1) {
      fail(`生成候选 from=${JSON.stringify(shortenText(rule.from))} 在目标层命中 ${totalHits} 个整块，allow_multiple=false（默认）只允许一个；整批未写入。可显式传 allow_multiple:true，或缩窄到唯一块`)
    }
    if (totalHits !== groupTargets.length) fail(`内部校验失败：生成候选命中 ${totalHits} 块，与目标 ${groupTargets.length} 块不一致，整批未写入`)
  }

  // Simulate the complete effective same-depth rule set to catch existing
  // rule overlaps (and overlaps between newly generated candidates).
  const effective = currentRules.filter((rule) => rule?.depth === depth && rule.auto !== true).map((rule) => ({ ...rule }))
  for (const { rule } of candidates) {
    const key = matcherKey(rule)
    const found = effective.findIndex((item) => { try { return matcherKey(item) === key } catch { return false } })
    if (found === -1) effective.push(rule)
    else effective[found] = rule
  }
  for (let index = 0; index < snapshot.units.length; index++) {
    const unit = snapshot.units[index]
    if (unit === null || typeof unit !== 'object') continue
    const meta = generatedUnitMeta(unit)
    if (generatedRuntimeExempt(unit, meta, protectedSet)) continue
    const text = plainInputs[index] ?? ''
    if (typeof text !== 'string' || text.length === 0) continue
    try {
      rewriteTextFast(text, effective, {
        turn: Number.isInteger(unit.turn) ? unit.turn : 0,
        step: Number.isInteger(unit.step) ? unit.step : 0,
        decorate: false,
      })
    } catch (error) {
      if (error instanceof RuleOverlapError || error?.code === 'RULE_OVERLAP') {
        fail(`与同层已有规则或同批规则冲突，整批未写入：${error.message}。可换一个 depth、缩窄范围或先删除冲突规则`)
      }
      fail(`批量预检应用失败，整批未写入：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { candidates, coveredBlocks: targets.length, skippedNoop, skippedBlank, depth }
}

/**
 * Build the replace tool definition.
 * @param {{ resolveWorkspace: (sessionId: string) => string | undefined, protectedCallIds?: Map<string, Set<string>>, snapshots?: Map<string, object>, resolveWindowTokens?: (sessionId: string) => number | undefined }} options
 */
export function createReplaceTool({ resolveWorkspace, protectedCallIds, snapshots, resolveWindowTokens }) {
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
        let windowTokens
        try { windowTokens = normalizeWindowTokens(resolveWindowTokens?.(sessionId)) } catch {}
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
        checkInputBudgets(checked, windowTokens, currentRules)
        if (checked.generated) {
          if (!Array.isArray(currentRules)) fail('无法读取当前磁盘规则，不能重建目标层输入，未写入')
          const snapshot = snapshots?.get?.(sessionId)
          if (snapshot === undefined) fail('当前会话还没有可用的最新主请求原文快照；省略 from 的筛选生成不会在无快照时写入')
          const depth = generatedDepth(cwd, sessionId, currentRules, checked.depth)
          const protectedSet = protectedCallIds?.get?.(sessionId) ?? new Set()
          const plan = planGeneratedRules(snapshot, currentRules, depth, checked, windowTokens, protectedSet)
          let saved
          try {
            saved = saveRulesBatchToDepthSync(cwd, plan.candidates.map((item) => item.rule), sessionId, depth)
          } catch (error) {
            fail(`写入规则文件失败：${error instanceof Error ? error.message : String(error)}`)
          }
          noteNestedCall(sessionId, exec, protectedCallIds)
          const relative = path.join(rulesSubdirFor(sessionId), saved.name)
          const linesText = saved.firstLine === saved.lastLine ? `第 ${saved.firstLine} 行` : `第 ${saved.firstLine}–${saved.lastLine} 行`
          const skipped = [
            plan.skippedBlank > 0 ? `纯空白 ${plan.skippedBlank}` : '',
            plan.skippedNoop > 0 ? `已是目标文本 ${plan.skippedNoop}` : '',
          ].filter(Boolean).join('、')
          return `已按筛选生成规则（模式=筛选生成；${scopeSummary('turns', checked.turns)}，${scopeSummary('steps', checked.steps)}${checked.lines === undefined ? '' : `，lines=[${checked.lines.join(',')}]`}；depth ${depth}）：新增 ${saved.added} 条、更新 ${saved.updated} 条、已存在 ${saved.exists} 条，覆盖 ${plan.coveredBlocks} 个整块${skipped === '' ? '' : `，跳过 ${skipped}`}。写入 ${relative}（${linesText}）。从下一次模型请求起生效；可用 context_read_original 检索替换前原文，用 context_delete_rule 管理这些普通规则。`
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
          return `已更新 depth ${saved.depth} 中同一匹配条件（含 turns/steps/lines 范围）的规则，写入 ${relative}（第 ${saved.line} 行）。${tail}`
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
