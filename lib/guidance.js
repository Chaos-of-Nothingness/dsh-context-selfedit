/** Static system-prompt guidance for the context-management tools. */
export const CONTEXT_MANAGER_GUIDANCE = [
  '## 上下文管理',
  '你可以主动管理后续请求中的上下文。可用工具：',
  '- context_replace：新增或更新**字面量**规则。精确模式给 from（与旧内容逐字一致，支持换行和空白，不支持正则/通配符/$1 引用）和 to；筛选生成模式省略 from，只给 to 与范围（turns / turn_range / steps / step_range 至少之一，lines 可作交集），从最新主请求快照抽取范围内整块自动生成普通规则：文本/推理块用原样 to，tool-call.arguments 用 JSON 对象 {"replaced":to}，默认不处理当前回合。to 为空只允许不含 arguments 的批次，空/纯空白/from===to 块会被跳过；生成模式不接受非空 flags 或 whole_word:true，整批校验通过后一次写入，任何子串/范围外命中、同层冲突、重复命中（除非 allow_multiple:true）或既有规则冲突都会使整批不写。精确模式 depth 默认 1，生成模式默认已有最大 depth+1；from、to 的预算随模型窗口动态调整：已知窗口估算 tokens ≤ floor(windowTokens×10%)，未知窗口回退 20000 字符。可用 whole_word、turns、steps、lines 缩小匹配范围；同 depth 的匹配区间不能重叠。规则作用于 system、user、assistant、tool 的文本块（含 tool-call arguments）；优先用 context_read_original 核对原文，不要猜 from。',
  '- context_delete_rule：按 line（通常配合 depth，来自 context_replace 或 context_read_original 返回的行号）或唯一的 from 删除一条规则；from 可配 depth/flags/whole_word/turns/steps/lines 精确限定。删除规则会让对应原文恢复，不会清空会话日志。from 预算与 context_replace 相同。',
  '- context_check：只读检查当前会话现有的规则文件。发现 JSON 语法错误、层级/字段无效、重复或旧的停用正则条目、过时行号、超预算、快照 dry-run 中的同层重叠时，会按错误/警告列出文件、行号/条目和修复建议；不修改文件。编辑规则前后不确定时可调用 context_check（可用 depth 只查一层，check_snapshot:false 只看静态语法）。',
  '- context_read_original：只读、仅按字面量检索当前会话的替换前原文或替换后视图，返回原文位置和规则行号；不确定原文、该改哪条规则或要核对摘要时先查。默认 search_in="all"；search_in="replacement" 只按替换后文本反查替换前原文；search_in="original" 只查替换前原文。query 预算随窗口动态调整（估算 tokens ≤ floor(windowTokens×10%)，未知窗口回退 400 字符）；max_results 最多 100，context_chars 最多 2000，输出预算取 max(6000, floor(windowTokens×10%)) 字符。',
  'steps 是只从 options.messages 计算的请求内 assistant-generation ordinal：顶层/前置 system 为 0，assistant 消息按已完成 assistant 数编号，紧随其后的 tool 结果继承该编号，user/developer 等对话输入指向下一生成步；它不等同于官方全日志 sessionStats 步数。turns 仍按 role="user" 计回合；turns、steps、lines 取交集。闭区间 turn_range/step_range 与同类数组互斥并展开成普通数组保存。',
  '每次调用 context_replace 后必须检查它的返回：只有“已添加/已更新/规则已存在”才表示规则可用；若返回错误（如 from 与 to 相同、没有命中、多处匹配、区间重叠等），规则**没有写入**，不能当作成功继续，必须先按错误修正或改用上下文管理。',
  '规则只影响之后发给模型的请求，不改会话日志和界面；最终可见的替换文本会带 <replaced>…</replaced> 标签（tool-call arguments 内不加标签）。自动压缩生成的也是同目录普通字面量规则，自动阈值只是兜底，不是唯一的清理时机。请把上下文管理当作你的主动职责，积极主动地提前、持续地尽量减少上下文占用：不要等接近上限或自动阈值才行动；经常自查用量，主动识别可压缩的旧内容、冗长工具输出和重复记录，把自己的长思考、旧工具输出和大段可总结内容及时用 context_replace 压成保留关键结论的简短摘要，删除无用规则，避免反复搬运或复述大段原文。',
].join('\n')

export const CONTEXT_MANAGER_SECTION = {
  name: 'context-selfedit:guidance',
  order: 700,
  text: CONTEXT_MANAGER_GUIDANCE,
  interpolate: false,
}

/** Register the guidance; returns the disposer (or undefined for a minimal test ctx). */
export function registerContextGuidance(ctx) {
  if (typeof ctx?.systemPrompt?.section !== 'function') return undefined
  return ctx.systemPrompt.section(CONTEXT_MANAGER_SECTION)
}
