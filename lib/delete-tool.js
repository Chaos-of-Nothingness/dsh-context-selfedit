/**
 * The model-facing `context_delete_rule` tool.
 *
 * Deletes one rule from a workspace's canonical `depth<N>.json` layer file,
 * either by the physical line number reported by `context_replace` / read
 * results, or by a unique `from` value (optionally narrowed by depth and by
 * matching options / scope). The change takes effect on the next main request.
 */
import {
  DEFAULT_DEPTH,
  MAX_DEPTH,
  MAX_SCOPE_NUMBER,
  MAX_SCOPE_VALUES,
  depthFileName,
  isValidDepth,
  loadRulesSync,
  normalizeRuleOptions,
  normalizeScopeFilter,
} from './replace.js'
import { deleteRuleFromDepthSync, peekRuleAtLineSync } from './replace-tool.js'
import { noteNestedCall } from './protected-calls.js'
import { normalizeWindowTokens, textBudgetError } from './limits.js'

export const DELETE_RULE_TOOL_NAME = 'context_delete_rule'

const DESCRIPTION = [
  '从当前会话的规则目录 .dsh/context-manager/<sessionId>/rules 删除一条上下文替换规则。删除从下一次模型请求起生效，不会改动会话记录；同工作区的其他会话不受影响。',
  '自动压缩兜底生成的是普通规则（每条 from 是一段旧文本块、to 默认是「更早的上下文」）：同样可按 line 或 from 定位。删除其中一条只会展开它覆盖的那一个旧文本块，不会一次恢复整段被压缩历史；若上下文仍超过阈值，后续请求可能再次自动压缩。',
  '两种定位方式：',
  '1) line：规则在其 depth<N>.json 中的物理行号（context_replace 返回的“第 L 行”，首条规则在第 4 行）。此时 depth 可指定，默认 1；不能再带 from、flags、whole_word、turns、steps、lines。',
  '2) from：按规则的 from 原文精确匹配（纯字符串相等，不是正则）。省略 depth 时搜索所有层。可同时用 depth、flags、whole_word、turns、steps、lines 精确限定；这些筛选数组需与规则的筛选数组完全一致。旧的正则规则已停用、不会出现在检索结果中，请直接手工清理。只有唯一匹配时才删除；匹配到多条会报错并列出候选，此时请改用 line 或补充限定条件。',
  'from 的预算与 context_replace 一致：已知模型窗口时估算 tokens ≤ floor(windowTokens×10%)，未知窗口回退最多 20000 字符；超出时报错含当前窗口与预算。',
  '只能删除当前会话启用的规则；旧格式的单规则 *.json 文件请手工删除。',
].join('')

const PARAMETERS = {
  type: 'object',
  properties: {
    from: {
      type: 'string',
      minLength: 1,
      description: '要删除的规则的 from 原文（精确字符串，不是正则）。与 line 二选一；预算随模型窗口动态调整，未知窗口最多 20000 字符。',
    },
    line: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_SCOPE_NUMBER,
      description: '要删除的规则在其 depth 文件中的物理行号（例如 context_replace 返回的第 4 行就传 4）。与 from 二选一。',
    },
    depth: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_DEPTH,
      description: '规则所在层级。line 方式下默认 1；from 方式下省略表示不限层级，指定后只在该层查找。',
    },
    flags: {
      type: 'string',
      maxLength: 1,
      description: '仅配合 from 使用：只匹配规范化 flags 正好等于该值的规则（仅保留字面量大小写选项 i 或空串）。',
    },
    whole_word: {
      type: 'boolean',
      description: '仅配合 from 使用：只匹配 whole_word 等于该值的规则。',
    },
    turns: {
      type: 'array',
      items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER },
      minItems: 1,
      maxItems: MAX_SCOPE_VALUES,
      description: '仅配合 from 使用：只匹配 turns 筛选数组与该数组完全一致的规则。',
    },
    lines: {
      type: 'array',
      items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER },
      minItems: 1,
      maxItems: MAX_SCOPE_VALUES,
      description: '仅配合 from 使用：只匹配 lines 筛选数组与该数组完全一致的规则。',
    },
    steps: {
      type: 'array',
      items: { type: 'integer', minimum: 1, maximum: MAX_SCOPE_NUMBER },
      minItems: 1,
      maxItems: MAX_SCOPE_VALUES,
      description: '仅配合 from 使用：只匹配 steps 筛选数组（升序去重后）与该数组完全一致的规则。',
    },
  },
  additionalProperties: false,
}

const KNOWN_ARGUMENTS = new Set(['from', 'line', 'depth', 'flags', 'whole_word', 'turns', 'steps', 'lines'])

function fail(message) {
  throw new Error(`${DELETE_RULE_TOOL_NAME}: ${message}`)
}

function sameNumbers(a, b) {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false
  return true
}

function validate(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('参数必须是一个对象')
  for (const key of Object.keys(args)) {
    if (key === 'mode') {
      if (args.line !== undefined) fail('line 方式不能再带 mode；请只用 line（以及可选的 depth）定位规则')
      if (args.mode !== 'literal') fail('正则匹配已移除，只支持字面量规则删除')
      continue
    }
    if (!KNOWN_ARGUMENTS.has(key)) fail(`不支持的参数 "${key}"；可用参数为 from、line、depth、flags、whole_word、turns、steps、lines`)
  }
  const hasFrom = args.from !== undefined
  const hasLine = args.line !== undefined
  if (!hasFrom && !hasLine) fail('必须提供 from 或 line 之一来定位要删除的规则')
  if (hasFrom && hasLine) fail('from 与 line 只能二选一（line 指规则在 depth 文件中的物理行号）')

  if (hasLine) {
    for (const key of ['mode', 'flags', 'whole_word', 'turns', 'steps', 'lines']) {
      if (args[key] !== undefined) fail(`line 方式不能再带 ${key}；请只用 line（以及可选的 depth）定位规则`)
    }
    if (typeof args.line !== 'number' || !Number.isInteger(args.line) || args.line < 1 || args.line > MAX_SCOPE_NUMBER) {
      fail(`line 必须是 1–${MAX_SCOPE_NUMBER} 之间的整数`)
    }
    const depth = args.depth === undefined ? DEFAULT_DEPTH : args.depth
    if (!isValidDepth(depth)) fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
    return { kind: 'line', depth, line: args.line }
  }

  if (typeof args.from !== 'string') fail('from 必须是字符串')
  if (args.from.length === 0) fail('from 不能为空字符串')
  if (args.from.trim().length === 0) fail('from 不能全是空白')
  let depth
  if (args.depth !== undefined) {
    if (!isValidDepth(args.depth)) fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
    depth = args.depth
  }

  let normalizedOptions
  try {
    normalizedOptions = normalizeRuleOptions({ flags: args.flags, whole_word: args.whole_word })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  const filter = { from: args.from, ...(depth === undefined ? {} : { depth }) }
  if (args.flags !== undefined) filter.flags = normalizedOptions.flags
  if (args.whole_word !== undefined) filter.whole_word = normalizedOptions.whole_word
  let turns
  let steps
  let lines
  try {
    turns = normalizeScopeFilter(args.turns, 'turns')
    steps = normalizeScopeFilter(args.steps, 'steps')
    lines = normalizeScopeFilter(args.lines, 'lines')
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  if (turns !== undefined) filter.turns = turns
  if (steps !== undefined) filter.steps = steps
  if (lines !== undefined) filter.lines = lines
  return { kind: 'from', filter }
}

function ruleMatchesFilter(rule, filter) {
  if (rule.from !== filter.from) return false
  if (filter.depth !== undefined && rule.depth !== filter.depth) return false
  if (filter.mode !== undefined && (rule.mode ?? 'literal') !== filter.mode) return false
  if (filter.flags !== undefined && (rule.flags ?? '') !== filter.flags) return false
  if (filter.whole_word !== undefined && (rule.whole_word === true) !== filter.whole_word) return false
  if (filter.turns !== undefined && !sameNumbers(rule.turns ?? [], filter.turns)) return false
  if (filter.steps !== undefined && !sameNumbers(rule.steps ?? [], filter.steps)) return false
  if (filter.lines !== undefined && !sameNumbers(rule.lines ?? [], filter.lines)) return false
  return true
}

function shorten(text, maximum = 60) {
  return text.length > maximum ? `${text.slice(0, maximum)}…` : text
}

function describeRule(rule) {
  const bits = [`depth ${rule.depth}`, `${rule.file}:${rule.line ?? '?'}`, `from=${JSON.stringify(shorten(rule.from))}`, `to=${JSON.stringify(shorten(rule.to))}`]
  if ((rule.mode ?? 'literal') !== 'literal') bits.push(`mode=${rule.mode}`)
  if ((rule.flags ?? '') !== '') bits.push(`flags=${rule.flags}`)
  if (rule.whole_word === true) bits.push('whole_word=true')
  if (Array.isArray(rule.turns)) bits.push(`turns=[${rule.turns.join(',')}]`)
  if (Array.isArray(rule.steps)) bits.push(`steps=[${rule.steps.join(',')}]`)
  if (Array.isArray(rule.lines)) bits.push(`lines=[${rule.lines.join(',')}]`)
  return bits.join(' · ')
}

function deleteByLine(cwd, checked, sessionId) {
  if (checked.line < 4) fail(`line=${checked.line} 不是有效规则行：depth 文件的规则从第 4 行开始`)
  let removed
  try {
    removed = deleteRuleFromDepthSync(cwd, checked.depth, checked.line - 4, sessionId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('第 ')) fail(message)
    fail(`删除规则失败：${message}`)
  }
  return removed
}

function deleteByFrom(cwd, filter, sessionId) {
  const rules = loadRulesSync(cwd, sessionId)
  const matches = rules.filter((rule) => ruleMatchesFilter(rule, filter))
  if (matches.length === 0) {
    fail(`没有找到匹配的启用规则（from=${JSON.stringify(shorten(filter.from))}）。请核对 from 原文；可先看规则文件，或用更少的限定条件再试`)
  }
  if (matches.length > 1) {
    const shown = matches.slice(0, 8).map((rule) => `  - ${describeRule(rule)}`).join('\n')
    const more = matches.length > 8 ? `\n  …另有 ${matches.length - 8} 条` : ''
    fail(`匹配到 ${matches.length} 条规则，无法确定删除哪一条；请改用 line，或补充 depth/flags/whole_word/turns/steps/lines 限定：\n${shown}${more}`)
  }
  const rule = matches[0]
  if (rule.file !== depthFileName(rule.depth)) {
    fail(`匹配到的规则来自旧格式文件 ${rule.file}；本工具只能操作 depth<N>.json，请手工编辑旧文件`)
  }
  if (!Number.isInteger(rule.line) || rule.line < 4) {
    fail(`规则 ${rule.file} 的 line 元数据缺失或无效，请提供 line，或先用 context_replace 更新该层以重算行号`)
  }
  let peeked
  try {
    peeked = peekRuleAtLineSync(cwd, rule.depth, rule.line, sessionId)
  } catch (error) {
    fail(`删除规则失败：${error instanceof Error ? error.message : String(error)}`)
  }
  let matchesPeeked = peeked !== undefined && peeked.enabled !== false && peeked.from === rule.from && peeked.to === rule.to
  if (matchesPeeked) {
    try {
      const a = normalizeRuleOptions(peeked)
      const b = normalizeRuleOptions(rule)
      matchesPeeked = a.mode === b.mode && a.flags === b.flags && a.whole_word === b.whole_word
        && sameNumbers(normalizeScopeFilter(peeked.turns, 'turns') ?? [], normalizeScopeFilter(rule.turns, 'turns') ?? [])
        && sameNumbers(normalizeScopeFilter(peeked.steps, 'steps') ?? [], normalizeScopeFilter(rule.steps, 'steps') ?? [])
        && sameNumbers(normalizeScopeFilter(peeked.lines, 'lines') ?? [], normalizeScopeFilter(rule.lines, 'lines') ?? [])
    } catch {
      matchesPeeked = false
    }
  }
  if (!matchesPeeked) {
    fail(`规则文件的 line 元数据已过时（第 ${rule.line} 行不是目标规则）；未删除任何规则。请改用可唯一确定该规则的 from 条件，或先手工检查该层文件`)
  }
  let removed
  try {
    removed = deleteRuleFromDepthSync(cwd, rule.depth, rule.line - 4, sessionId)
  } catch (error) {
    fail(`删除规则失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return removed
}

/**
 * Build the delete-rule tool definition.
 * @param {{ resolveWorkspace: (sessionId: string) => string | undefined, protectedCallIds?: Map<string, Set<string>>, resolveWindowTokens?: (sessionId: string) => number | undefined }} options
 */
export function createDeleteRuleTool({ resolveWorkspace, protectedCallIds, resolveWindowTokens }) {
  return {
    name: DELETE_RULE_TOOL_NAME,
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
        if (checked.kind === 'from') {
          const fromError = textBudgetError(checked.filter.from, windowTokens, 'from')
          if (fromError !== undefined) fail(fromError)
        }
        let cwd
        try {
          cwd = resolveWorkspace(sessionId)
        } catch (error) {
          fail(`读取会话工作区失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (typeof cwd !== 'string' || cwd.length === 0) fail('当前会话没有可用的工作区目录，无法删除规则文件')
        const removed = checked.kind === 'line'
          ? deleteByLine(cwd, checked, sessionId)
          : deleteByFrom(cwd, checked.filter, sessionId)
        noteNestedCall(sessionId, exec, protectedCallIds)
        return `已删除规则（depth ${removed.depth}，${removed.name} 第 ${removed.line} 行，原 from=${JSON.stringify(shorten(removed.removed.from))} → to=${JSON.stringify(shorten(removed.removed.to))}）。${removed.name} 还剩 ${removed.count} 条规则；从下一次模型请求起生效。`
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith(`${DELETE_RULE_TOOL_NAME}:`)) throw error
        fail(message)
      }
    },
  }
}
