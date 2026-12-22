/**
 * The model-facing `context_read_original` tool.
 *
 * It is a plain DSH ToolDefinition with hand-written JSON Schema parameters so
 * the plugin stays dependency-free. Execution is synchronous, read-only and
 * bounded: it searches the latest pre-replacement snapshot of the calling
 * session and returns formatted excerpts.
 */
import { MAX_QUERY_LENGTH, MAX_OUTPUT_CHARS, searchSnapshot } from './search.js'
import { noteNestedCall } from './protected-calls.js'
import { MAX_DEPTH, normalizeRuleOptions } from './replace.js'
import { normalizeWindowTokens, searchOutputLimit, textBudgetError } from './limits.js'

export const READ_ORIGINAL_TOOL_NAME = 'context_read_original'

const DESCRIPTION = [
  '读取并检索你当前上下文的“替换前原文”。上下文管理插件会按工作区规则改写发往模型的文本，被替换后的最终可见文本会包在 <replaced>…</replaced> 标签里。',
  '当你想知道某段被改写前是什么、需要核对原始措辞，或想查找规则实际匹配到的原文时调用本工具。',
  '它只读、不修改上下文或规则：从本会话最近一次主模型请求发送前的原文快照中查找 query，返回带消息位置的原文片段与前后文。',
  'query 是按字面量精确查找（区分大小写，不是通配符或正则）。',
  'whole_word=true 时只保留左右都不邻接 Unicode 字母、数字或下划线的命中。',
  'query 可以直接填原文、你当前看到的带 <replaced> 标签的文本，或某个 depth 层的中间视图文本；命中会映射回对应的原文片段。',
  '可用可选的 depth 限定只在该 depth 的规则替换视图里查找（只返回由该层规则写出的命中，不返回原文直接命中）；省略 depth 时搜索原文和全部层。',
  '可用可选的 search_in 指定查找范围：all（默认，原文与各层替换后视图）、original（只查替换前的原文）、replacement（只查规则实际改写出的文本，包含捕获组展开/后续高层改写后的输出，再映射回替换前原文；不返回未改写的原文字符）。想按自己写的摘要、替换后的标签文字或最终可见结果反查原文时用 search_in="replacement"，可配合 depth 只看某层。',
  '自动压缩兜底生成的规则也是本会话 rules/depth<N>.json 中的普通规则：每条只把一段旧文本块替换为标记。你可以按原文/关键词检索旧内容，命中会给出规则文件与行号；再用 context_replace 更新某条规则，或用 context_delete_rule 删除某条来只展开它对应的旧文本块，逐步重新整理上下文。',
  '本工具返回的原文片段不会再被替换规则改写。',
  'query 预算随模型窗口动态调整：已解析到正整数 windowTokens 时估算 tokens ≤ floor(windowTokens×10%)；未知窗口回退最多 400 字符。max_results 最多 100（默认 5），context_chars 最多 2000（默认 120）；输出字符预算已知窗口取 max(6000, floor(windowTokens×10%))，未知窗口为 6000。',
].join('')

const PARAMETERS = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      minLength: 1,
      description: '要查找的字面量文本（不是正则表达式）。可填替换前原文、带 <replaced> 的可见文本或某层替换后的文本；预算随模型窗口动态调整（未知窗口最多 400 字符）。',
    },
    flags: {
      type: 'string',
      enum: ['', 'i'],
      default: '',
      description: '可选，仅支持空串或 i（字面量忽略大小写）；不再支持正则。',
    },
    whole_word: {
      type: 'boolean',
      default: false,
      description: 'true 时仅匹配不被 Unicode 字母、数字或下划线包围的整词（默认为 false）。',
    },
    max_results: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 5,
      description: '最多返回多少处命中片段，默认 5，最多 100。',
    },
    context_chars: {
      type: 'integer',
      minimum: 0,
      maximum: 2000,
      default: 120,
      description: '每处命中前后各展示多少字符用于定位，默认 120，最多 2000；0 表示只显示命中本身。',
    },
    depth: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_DEPTH,
      description: '可选。只在这个 depth 的规则替换视图中查找，返回由该层规则写出的命中（不返回原文直接命中）。省略则搜索原文与全部层。',
    },
    search_in: {
      type: 'string',
      enum: ['all', 'original', 'replacement'],
      default: 'all',
      description: '可选。all（默认）：原文及各层替换后视图；original：只查原文；replacement：只查规则替换出的文本（含后续层改写结果），并把命中映射回替换前原文。',
    },
  },
  required: ['query'],
  additionalProperties: false,
}

const KNOWN_ARGUMENTS = new Set(['query', 'flags', 'whole_word', 'max_results', 'context_chars', 'depth', 'search_in'])

function fail(message) {
  throw new Error(`${READ_ORIGINAL_TOOL_NAME}: ${message}`)
}

function validate(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('参数必须是一个对象')
  for (const key of Object.keys(args)) {
    if (key === 'mode') {
      if (args.mode !== 'literal') fail('正则匹配已移除，只支持字面量查找（mode 只能省略或为 literal）')
      continue
    }
    if (!KNOWN_ARGUMENTS.has(key)) fail(`不支持的参数 "${key}"；可用参数为 query、flags、whole_word、max_results、context_chars、depth、search_in`)
  }
  if (args.search_in !== undefined && !['all', 'original', 'replacement'].includes(args.search_in)) {
    fail('search_in 只能是 all、original 或 replacement')
  }
  if (typeof args.query !== 'string') fail('query 必填，且必须是字符串')
  if (args.query.length === 0) fail('query 不能为空字符串')
  if (args.query.trim().length === 0) fail('query 不能全是空白')
  let matchOptions
  try {
    matchOptions = normalizeRuleOptions({ flags: args.flags, whole_word: args.whole_word })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
  for (const [key, minimum, maximum] of [['max_results', 1, 100], ['context_chars', 0, 2000]]) {
    const value = args[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
      fail(`${key} 必须是 ${minimum}–${maximum} 之间的整数`)
    }
  }
  if (args.depth !== undefined) {
    if (typeof args.depth !== 'number' || !Number.isInteger(args.depth) || args.depth < 1 || args.depth > MAX_DEPTH) {
      fail(`depth 必须是 1–${MAX_DEPTH} 之间的整数`)
    }
  }
}

/**
 * Build the tool definition bound to a snapshot map.
 * @param {Map<string, { units: { location: string, original: string, visible?: string }[], rules?: { from: string, to: string, depth?: number, file?: string, line?: number, mode?: string, flags?: string, whole_word?: boolean }[] }>} snapshots
 * @param {Map<string, Set<string>>} [protectedCallIds] outer run_code call ids per session whose nested calls used this tool
 * @param {(sessionId: string) => number | undefined} [resolveWindowTokens] resolved model window lookup
 */
export function createReadOriginalTool(snapshots, protectedCallIds, resolveWindowTokens) {
  return {
    name: READ_ORIGINAL_TOOL_NAME,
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
        validate(args)
        if (exec !== null && typeof exec === 'object' && exec.signal?.aborted) fail('调用已取消')
        const sessionId = exec?.agent?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          fail('只能在某个会话的模型调用中运行（拿不到调用者会话）')
        }
        let windowTokens
        try { windowTokens = normalizeWindowTokens(resolveWindowTokens?.(sessionId)) } catch {}
        const queryError = textBudgetError(args.query, windowTokens, 'query', MAX_QUERY_LENGTH, '，请改用更短的关键词')
        if (queryError !== undefined) fail(queryError)
        const snapshot = snapshots.get(sessionId)
        if (snapshot === undefined) {
          fail('当前会话还没有可用的原文快照；本工具只能在上一次主模型请求经过本插件后、当轮模型调用中检索')
        }
        noteNestedCall(sessionId, exec, protectedCallIds)
        const result = searchSnapshot(snapshot, args.query, {
          maxResults: args.max_results,
          contextChars: args.context_chars,
          flags: args.flags,
          whole_word: args.whole_word,
          depth: args.depth,
          searchIn: args.search_in ?? 'all',
          maxQueryLength: windowTokens === undefined ? MAX_QUERY_LENGTH : Number.MAX_SAFE_INTEGER,
          maxOutputChars: windowTokens === undefined ? MAX_OUTPUT_CHARS : searchOutputLimit(windowTokens),
        })
        return result.text
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.startsWith(`${READ_ORIGINAL_TOOL_NAME}:`)) throw error
        fail(message)
      }
    },
  }
}
