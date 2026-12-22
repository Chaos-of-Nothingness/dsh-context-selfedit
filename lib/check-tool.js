/**
 * Read-only `context_check` tool: diagnose the calling session's existing
 * context rule files without modifying them.
 *
 * It covers both static file problems (invalid JSON, wrong depth/fields,
 * retired regex rules, no-op entries, stale line metadata, duplicate rules)
 * and apply-time problems (same-depth matches that overlap on the latest
 * request snapshot). The loader deliberately skips malformed entries; this
 * tool explains what was skipped instead of silently accepting it.
 */
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import {
  MAX_DEPTH,
  RuleOverlapError,
  isValidDepth,
  loadRulesSync,
  normalizeRuleOptions,
  normalizeScopeFilter,
  prepareRules,
  rewriteTextFast,
  rulesDirFor,
} from './replace.js'
import { normalizeWindowTokens, textBudgetError } from './limits.js'
import { noteNestedCall } from './protected-calls.js'

export const CHECK_TOOL_NAME = 'context_check'

const DESCRIPTION = [
  '只读语法检查工具：诊断当前会话现有规则文件（.dsh/context-manager/<sessionId>/rules）中有哪些问题，不修改任何文件或规则。',
  '默认检查所有 *.json 规则文件：① JSON 语法及行列；② depth 文件名/字段、rules 数组及规则字段类型；③ mode/flags/whole_word/turns/steps/lines 是否合法（旧 mode:"regex" 与 m/s 正则规则已停用，会被列出/汇总为不会生效的警告）；④ from===to、重复规则、缺失或过时的 line 行号元数据、from/to 超出工具当前可写预算；⑤ 用最新请求快照 dry-run 活动规则，报告同一 depth 的匹配区间重叠等实际应用错误（错误消息含相关规则文件与行号）。',
  '返回按错误/警告分组并带修复建议。警告不一定阻止规则生效；错误会使对应文件/条目被加载器跳过，须修复后再用 context_replace。损坏的 JSON 文件需先用普通文件工具手工修复，因为写入工具会拒绝覆盖非法文件。from/to 预算在已知模型窗口时为估算 tokens ≤ floor(windowTokens×10%)，未知窗口回退 20000 字符；steps 是只从 options.messages 计算的请求内 assistant-generation ordinal。',
  '可选参数：depth 只检查一层（1–1000000）；max_issues 最多显示多少条详情（1–200，默认 30；统计总数不截断）；include_retired 逐条列出已停用的旧正则条目（默认只汇总数量）；check_snapshot=false 只做静态检查、不 dry-run 当前快照。',
].join('')

const PARAMETERS = {
  type: 'object',
  properties: {
    depth: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_DEPTH,
      description: '可选：只检查 depth<N>.json 这一层的规则文件及该层的快照冲突。',
    },
    max_issues: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      default: 30,
      description: '最多显示多少条问题详情；默认 30，最多 200。错误/警告总数仍完整统计。',
    },
    include_retired: {
      type: 'boolean',
      default: false,
      description: '是否逐条列出已停用、不会生效的旧正则规则；默认 false，只在摘要里报告数量。',
    },
    check_snapshot: {
      type: 'boolean',
      default: true,
      description: '是否用最新请求快照 dry-run 活动规则以发现运行时重叠；默认 true。快照不可用时只做静态检查。',
    },
  },
  additionalProperties: false,
}

const KNOWN_ARGUMENTS = new Set(['depth', 'max_issues', 'include_retired', 'check_snapshot'])
const MAX_ISSUES = 200
const DEFAULT_MAX_ISSUES = 30
const CANONICAL_LAYER = /^depth([1-9]\d*)\.json$/

function fail(message) {
  throw new Error(`${CHECK_TOOL_NAME}: ${message}`)
}

function validate(args) {
  const input = args === undefined ? {} : args
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('参数必须是一个对象')
  for (const key of Object.keys(input)) {
    if (!KNOWN_ARGUMENTS.has(key)) fail(`不支持的参数 "${key}"；可用参数为 depth、max_issues、include_retired、check_snapshot`)
  }
  if (input.depth !== undefined && !isValidDepth(input.depth)) fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
  if (input.max_issues !== undefined && (!Number.isInteger(input.max_issues) || input.max_issues < 1 || input.max_issues > MAX_ISSUES)) {
    fail(`max_issues 必须是 1–${MAX_ISSUES} 之间的整数`)
  }
  for (const key of ['include_retired', 'check_snapshot']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') fail(`${key} 必须是布尔值`)
  }
  return {
    depth: input.depth,
    max_issues: input.max_issues ?? DEFAULT_MAX_ISSUES,
    include_retired: input.include_retired ?? false,
    check_snapshot: input.check_snapshot ?? true,
  }
}

function shorten(text, maximum = 80) {
  const value = typeof text === 'string' ? text : String(text)
  return value.length > maximum ? `${value.slice(0, maximum)}…` : value
}

function jsonErrorLocation(raw, message) {
  const direct = /line (\d+) column (\d+)/i.exec(message)
  if (direct !== null) return { line: Number(direct[1]), column: Number(direct[2]) }
  const posMatch = /position (\d+)/i.exec(message)
  if (posMatch === null) return {}
  const before = raw.slice(0, Number(posMatch[1]))
  const lines = before.split('\n')
  return { line: lines.length, column: lines[lines.length - 1].length + 1 }
}

/**
 * Map rule entries to their physical line when every rule is one JSON object
 * per line (the canonical writer layout). Returns [] when the file is laid out
 * differently, in which case line metadata cannot be verified reliably.
 */
function mapPhysicalLines(raw, rules) {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  const found = []
  for (let index = 0; index < lines.length; index++) {
    const candidate = lines[index].trim().replace(/,$/, '').trim()
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) found.push(index + 1)
    } catch {}
  }
  return found.length === rules.length ? found : []
}

/**
 * Pure diagnostic pass over files on disk; never writes anything.
 * @param {string} cwd
 * @param {string} sessionId
 * @param {{ depth?: number, include_retired?: boolean, check_snapshot?: boolean }} [options]
 * @param {{ get: (key: string) => any }} [snapshots]
 */
export function checkRuleFiles(cwd, sessionId, options = {}, snapshots, windowTokens) {
  const dir = rulesDirFor(cwd, sessionId)
  const issues = []
  const files = []
  const stats = { activeRules: 0, retired: 0, disabled: 0, legacyFiles: 0 }
  const add = (severity, code, message, extra = {}) => {
    issues.push({ severity, code, message, ...extra })
  }

  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { dirExisted: false, files, issues, stats, snapshot: { checked: false, reason: 'no-directory' }, depth: options.depth }
    }
    throw error
  }
  const names = entries
    .filter((entry) => !entry.isDirectory() && entry.name.toLowerCase().endsWith('.json'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  for (const name of names) {
    const layer = CANONICAL_LAYER.exec(name)
    const layerDepth = layer === null ? undefined : Number(layer[1])
    if (options.depth !== undefined && layerDepth !== options.depth) continue
    const file = name
    let raw
    try {
      raw = readFileSync(path.join(dir, name), 'utf8')
    } catch (error) {
      add('error', 'FILE_UNREADABLE', `无法读取：${error instanceof Error ? error.message : String(error)}`, { file })
      files.push({ file, active: 0 })
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const loc = jsonErrorLocation(raw, message)
      add('error', 'JSON_INVALID', `JSON 语法错误：${message}`, { file, ...loc, suggestion: '先修复逗号、引号或括号等 JSON 语法；页面/工具不会覆盖损坏文件。' })
      files.push({ file, active: 0 })
      continue
    }

    if (layer === null) {
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.from === 'string' && typeof parsed.to === 'string') {
        stats.legacyFiles++
        add('warning', 'LEGACY_FILE', '旧格式单规则文件（顶层 from/to）会按 depth 1 生效；context_replace/context_delete_rule 不维护这种文件，建议迁移到 depth1.json。', {
          file,
          suggestion: '用 context_replace 把同样的 from→to 写入 depth1.json，确认生效后手工移除旧文件。',
        })
        if (parsed.from.length === 0) add('error', 'FROM_EMPTY', '旧格式文件的 from 为空，加载器会忽略它。', { file })
        if (parsed.from === parsed.to) add('warning', 'NO_OP_RULE', 'from 与 to 相同，替换不会产生变化。', { file })
      } else {
        add('warning', 'NON_CANONICAL_FILE', '文件名不是规范 depth<N>.json，内容也不像旧格式 from/to 单规则；会被加载器忽略。', { file })
      }
      files.push({ file, active: 0 })
      continue
    }

    if (layerDepth === undefined || !isValidDepth(layerDepth)) {
      add('error', 'INVALID_DEPTH_FILENAME', 'depth 文件编号不是 1–1000000 的规范整数，加载器会忽略整个文件。', { file, suggestion: '重命名为 depth<正整数>.json（无前导零）。' })
      files.push({ file, active: 0 })
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      add('error', 'TOP_NOT_OBJECT', '最外层必须是包含 rules 数组的对象。', { file, suggestion: '改成 {"depth": N, "rules": [...]}。' })
      files.push({ file, active: 0 })
      continue
    }
    if (parsed.depth !== undefined && parsed.depth !== layerDepth) {
      add('error', 'DEPTH_MISMATCH', `文件内 depth=${JSON.stringify(parsed.depth)} 与文件名 depth${layerDepth} 不一致，整个文件会被忽略。`, { file, suggestion: `把 depth 字段改为 ${layerDepth}，或用正确的层文件名。` })
    }
    if (parsed.enabled === false) {
      add('warning', 'LAYER_DISABLED', '该层 enabled:false，整体停用；其中规则当前不会生效。', { file, suggestion: '需要生效时把顶层的 enabled 改回 true（或删除该字段）。' })
    }
    if (!Array.isArray(parsed.rules)) {
      add('error', 'RULES_NOT_ARRAY', '缺少 rules 数组（或不是数组）；加载器会忽略整个 depth 文件。', { file, suggestion: '改为 {"depth": N, "rules": [...]}；单条规则不能直接放在 depth 文件顶层。' })
      files.push({ file, active: 0 })
      continue
    }

    const rules = parsed.rules
    const physical = mapPhysicalLines(raw, rules)
    const seen = new Map()
    let fileActive = 0
    const fileStats = []
    for (let index = 0; index < rules.length; index++) {
      const item = rules[index]
      const line = physical[index]
      const at = { file, ...(line === undefined ? {} : { line }), entry: `rules[${index}]` }
      const prefix = `rules[${index}]`
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        add('error', 'ENTRY_NOT_OBJECT', `${prefix} 不是对象，加载器会跳过此条。`, { ...at, suggestion: '把该条改成 {"from":"…","to":"…"} 对象。' })
        continue
      }
      if (item.mode === 'regex' || (typeof item.flags === 'string' && /[ms]/.test(item.flags))) {
        stats.retired++
        if (options.include_retired === true) {
          add('warning', 'RETIRED_REGEX', `${prefix} 是旧的正则规则（mode:"regex" 或 flags 含 m/s），已停用、不会生效；文件保留该条目。`, { ...at, suggestion: '改写成字面量 from/to 规则，或手工删除该旧条目。' })
        }
        continue
      }
      let valid = true
      let optionsNormalized
      try {
        optionsNormalized = normalizeRuleOptions(item)
      } catch (error) {
        valid = false
        add('error', 'INVALID_OPTIONS', `${prefix} 的匹配选项无效：${error instanceof Error ? error.message : String(error)}；加载器会跳过此条。`, { ...at, suggestion: '只保留字面量匹配：flags 只能是空串或 i，whole_word 必须是布尔值；不要使用 mode:"regex"。' })
      }
      if (typeof item.from !== 'string' || item.from.length === 0) {
        valid = false
        add('error', 'INVALID_FROM', `${prefix} 的 from 必须是非空字符串（当前 ${item.from === undefined ? '缺失' : typeof item.from}）；加载器会跳过此条。`, { ...at, suggestion: '提供一个与上下文原文逐字一致的非空 from。' })
      } else {
        const fromBudgetError = textBudgetError(item.from, windowTokens, 'from')
        if (fromBudgetError !== undefined) {
          add('warning', 'FROM_TOO_LONG_FOR_TOOL', `${prefix} 的 ${fromBudgetError}；引擎仍会应用，但 context_replace 无法直接按该长度写入。`, { ...at, suggestion: '如需用工具编辑，拆成更短且唯一的字面量片段。' })
        }
      }
      if (typeof item.to !== 'string') {
        valid = false
        add('error', 'INVALID_TO', `${prefix} 的 to 必须是字符串（当前 ${item.to === undefined ? '缺失' : typeof item.to}）；加载器会跳过此条。`, { ...at, suggestion: '补上字符串 to；删除文本用空字符串 ""。' })
      } else {
        const toBudgetError = textBudgetError(item.to, windowTokens, 'to')
        if (toBudgetError !== undefined) {
          add('warning', 'TO_TOO_LONG_FOR_TOOL', `${prefix} 的 ${toBudgetError}。`, { ...at })
        }
      }
      let turns
      let steps
      let lines
      try {
        turns = normalizeScopeFilter(item.turns, 'turns')
        steps = normalizeScopeFilter(item.steps, 'steps')
        lines = normalizeScopeFilter(item.lines, 'lines')
      } catch (error) {
        valid = false
        add('error', 'INVALID_SCOPE', `${prefix} 的 turns/steps/lines 无效：${error instanceof Error ? error.message : String(error)}；加载器会跳过此条。`, { ...at, suggestion: 'turns/steps/lines 应为去重升序的正整数数组，每项 1–1000000，最多 10000 项；不需要筛选时省略该字段。' })
      }
      if (typeof item.from === 'string' && typeof item.to === 'string' && item.from === item.to && item.auto !== true) {
        valid = false
        add('error', 'NO_OP_RULE', `${prefix} 的 from 与 to 相同，替换不会产生变化；加载器会跳过此条。`, { ...at, suggestion: '删除该条，或让 to 与 from 不同。' })
      }
      if (optionsNormalized !== undefined && typeof item.flags === 'string' && item.flags !== optionsNormalized.flags) {
        add('warning', 'FLAGS_NOT_CANONICAL', `${prefix} 的 flags=${JSON.stringify(item.flags)} 会被规范化为 ${JSON.stringify(optionsNormalized.flags)}；功能按规范化值生效。`, { ...at, suggestion: '直接把 flags 写成空串或 "i"。' })
      }
      if (physical.length > 0) {
        if (!Number.isInteger(item.line) || item.line < 4) {
          add('warning', 'LINE_METADATA_MISSING', `${prefix} 的 line 元数据缺失或无效（规则实际在第 ${line} 行）；检索/按 from 删除可能无法定位。`, { ...at, suggestion: '用 context_replace 原样更新该规则可重算行号；或手工把 line 改为实际行号。' })
        } else if (item.line !== line) {
          add('warning', 'LINE_METADATA_STALE', `${prefix} 的 line=${item.line}，但规则实际在第 ${line} 行；context_delete_rule 按行/按 from 可能拒绝操作。`, { ...at, suggestion: '用 context_replace 更新该条以重排本层行号，或手工修正 line。' })
        }
      }
      if (item.enabled === false) {
        stats.disabled++
        fileStats.push(index)
        add('warning', 'RULE_DISABLED', `${prefix} 的 enabled:false，当前不会生效。`, { ...at })
        continue
      }
      if (item.auto === true) {
        add('warning', 'LEGACY_AUTO_ENTRY', `${prefix} 是旧版自动压缩条目（auto:true）；插件请求时会迁移移除，不属于字面量普通规则。`, { ...at, suggestion: '删除旧文件并让当前版本重新生成普通字面量规则，或手工把该条改写为普通 from/to 规则。' })
      }
      if (!valid || parsed.enabled === false) continue
      const identity = JSON.stringify([
        item.from,
        optionsNormalized.flags,
        optionsNormalized.whole_word,
        turns === undefined ? null : turns,
        steps === undefined ? null : steps,
        lines === undefined ? null : lines,
      ])
      if (seen.has(identity)) {
        const previous = seen.get(identity)
        add('error', 'DUPLICATE_RULE', `${prefix} 与 rules[${previous}] 的匹配条件（from、flags、whole_word、turns、steps、lines）完全相同；同一 depth 会重复匹配/可能冲突。`, { ...at, suggestion: '删除重复条目，只保留一条。' })
      } else {
        seen.set(identity, index)
        fileActive++
        stats.activeRules++
      }
    }
    files.push({ file, active: fileActive, rules: rules.length })
  }

  const snapshot = { checked: false, ...(options.check_snapshot === false ? { reason: 'disabled' } : {}) }
  if (options.check_snapshot !== false) {
    const snap = snapshots?.get?.(sessionId)
    if (snap === undefined || !Array.isArray(snap.units) || snap.units.length === 0) {
      snapshot.reason = 'no-snapshot'
    } else {
      snapshot.checked = true
      snapshot.units = snap.units.length
      snapshot.conflicts = 0
      let activeRules
      try {
        activeRules = loadRulesSync(cwd, sessionId)
      } catch (error) {
        snapshot.reason = 'load-failed'
        add('error', 'RULES_LOAD_FAILED', `无法加载活动规则做快照检查：${error instanceof Error ? error.message : String(error)}`)
      }
      if (activeRules !== undefined) {
        if (options.depth !== undefined) activeRules = activeRules.filter((rule) => rule.depth === options.depth)
        if (activeRules.length > 0) {
          let plan
          try { plan = prepareRules(activeRules) } catch (error) {
            snapshot.reason = 'prepare-failed'
            add('error', 'RULES_PREPARE_FAILED', `活动规则编译失败：${error instanceof Error ? error.message : String(error)}`)
          }
          if (plan !== undefined) {
            const seen = new Set()
            for (const unit of snap.units) {
              if (typeof unit.original !== 'string' || unit.original.length === 0) continue
              try {
                rewriteTextFast(unit.original, plan, { turn: unit.turn, step: unit.step ?? 0, decorate: false })
              } catch (error) {
                if (!(error instanceof RuleOverlapError) && error?.code !== 'RULE_OVERLAP') {
                  snapshot.reason = 'unexpected-apply-error'
                  const key = `unexpected:${error instanceof Error ? error.message : String(error)}`
                  if (!seen.has(key)) {
                    seen.add(key)
                    add('error', 'RUNTIME_APPLY_ERROR', `在最新上下文 ${unit.location ?? '文本块'} 应用规则失败：${error instanceof Error ? error.message : String(error)}`, { suggestion: '检查相关规则文件并修复后重试。' })
                  }
                  continue
                }
                snapshot.conflicts++
                const key = error.message
                if (!seen.has(key)) {
                  seen.add(key)
                  add('error', 'RUNTIME_OVERLAP', `在最新上下文 ${unit.location ?? '文本块'} 应用规则时冲突：${shorten(error.message, 900)}`, {
                    suggestion: '同一 depth 的匹配区间不得重叠：删除/修改相关规则之一，或把它移到更高 depth（高层看到低层输出）。',
                  })
                }
              }
            }
          }
        }
      }
    }
  }

  return { dirExisted: true, dir, files, issues, stats, snapshot, depth: options.depth }
}

/** Format a `checkRuleFiles` result for the model. */
export function formatCheckReport(result, limit = DEFAULT_MAX_ISSUES) {
  const errors = result.issues.filter((issue) => issue.severity === 'error').length
  const warnings = result.issues.length - errors
  const lines = []
  const headline = errors > 0 ? `发现 ${errors} 个错误、${warnings} 个警告` : warnings > 0 ? `未发现错误，但有 ${warnings} 个警告` : '未发现语法或运行问题'
  lines.push(`上下文规则检查：${headline}。`)
  if (result.dirExisted === false) {
    lines.push(`规则目录尚不存在（${result.stats.activeRules} 条活动规则）；这不是语法错误。`)
  } else {
    lines.push(`检查了 ${result.files.length} 个文件、${result.stats.activeRules} 条活动规则${result.files.length > 0 ? `：${result.files.map((file) => file.file).join('、')}` : ''}。`)
  }
  if (result.stats.retired > 0) lines.push(`另有旧正则条目 ${result.stats.retired} 条：仍保留在磁盘，但已停用且不会生效。${result.issues.some((issue) => issue.code === 'RETIRED_REGEX') ? '' : '传 include_retired:true 可逐条列出；建议改写成字面量规则或手工删除。'}`)
  if (result.stats.disabled > 0) lines.push(`已停用的规则条目 ${result.stats.disabled} 条（不会生效）。`)
  if (result.stats.legacyFiles > 0) lines.push(`旧格式单规则文件 ${result.stats.legacyFiles} 个：仍按 depth 1 生效，但新工具不维护它们。`)

  const ordered = [...result.issues].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1
    return 0
  })
  if (ordered.length > 0) {
    lines.push('')
    lines.push(`问题详情（显示 ${Math.min(limit, ordered.length)}/${ordered.length} 条）：`)
    const shown = ordered.slice(0, limit)
    shown.forEach((issue, index) => {
      const location = issue.file === undefined ? (issue.location ?? '运行时') : `${issue.file}${issue.line === undefined ? '' : `:${issue.line}`}${issue.entry === undefined ? '' : ` · ${issue.entry}`}`
      lines.push(`${index + 1}. [${issue.severity === 'error' ? '错误' : '警告'}] ${location} · ${issue.code} — ${issue.message}`)
      if (issue.suggestion !== undefined) lines.push(`   建议：${issue.suggestion}`)
    })
    if (ordered.length > limit) lines.push(`…还有 ${ordered.length - limit} 条未显示；可提高 max_issues（最多 200）或用 depth 缩窄范围。`)
  }
  lines.push('')
  if (!result.snapshot.checked) {
    if (result.snapshot.reason === 'disabled') lines.push('快照检查：已按 check_snapshot:false 跳过快照 dry-run，仅完成静态检查。')
    else if (result.snapshot.reason === 'no-directory') lines.push('快照检查：规则目录不存在，无需应用规则。')
    else lines.push('快照检查：尚无可用的最新请求快照，只完成了静态检查。')
  } else {
    lines.push(`快照检查：已用最新快照的 ${result.snapshot.units} 个文本块 dry-run 活动规则；${result.snapshot.conflicts > 0 ? `发现 ${result.snapshot.conflicts} 次匹配区间重叠（已去重列出）。` : '未发现匹配区间重叠或其他应用错误。'}`)
  }
  lines.push('本工具只读，未修改任何文件。')
  if (errors > 0) lines.push('请先修复“错误”：损坏的层/条目会被加载器跳过；JSON 或严重损坏的文件需先用普通文件工具修复，context_replace 会拒绝覆盖非法层文件。')
  else if (warnings > 0) lines.push('警告通常不阻止规则生效；按建议清理即可。')
  return lines.join('\n')
}

/**
 * Build the read-only rule-check tool definition.
 * @param {{ resolveWorkspace: (sessionId: string) => string | undefined, protectedCallIds?: Map<string, Set<string>>, snapshots?: Map<string, any>, resolveWindowTokens?: (sessionId: string) => number | undefined }} options
 */
export function createCheckTool({ resolveWorkspace, protectedCallIds, snapshots, resolveWindowTokens }) {
  return {
    name: CHECK_TOOL_NAME,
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
        if (typeof sessionId !== 'string' || sessionId.length === 0) fail('只能在某个会话的模型调用中运行（拿不到调用者会话）')
        let cwd
        try {
          cwd = resolveWorkspace(sessionId)
        } catch (error) {
          fail(`读取会话工作区失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (typeof cwd !== 'string' || cwd.length === 0) fail('当前会话没有可用的工作区目录，无法检查规则文件')
        let windowTokens
        try { windowTokens = normalizeWindowTokens(resolveWindowTokens?.(sessionId)) } catch {}
        const result = checkRuleFiles(cwd, sessionId, checked, snapshots, windowTokens)
        noteNestedCall(sessionId, exec, protectedCallIds)
        return formatCheckReport(result, checked.max_issues)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith(`${CHECK_TOOL_NAME}:`)) throw error
        fail(message)
      }
    },
  }
}
