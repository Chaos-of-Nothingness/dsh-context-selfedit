/** Static system-prompt guidance for the context-management tools. */
export const CONTEXT_MANAGER_GUIDANCE = [
  '## 上下文管理',
  '你可以主动管理后续请求中的上下文。可用工具：',
  '- context_replace：新增或更新一条**字面量**文本替换规则；from 必须与旧内容逐字一致（支持换行、空白；不支持正则、通配符或 $1 引用），to 是原样写入的摘要或新文本。用于把旧内容整理为简短摘要、压缩冗长工具输出；to 为空字符串会删除匹配文本。from、to 必填且各不超过 20000 字符，depth 默认 1。可用 whole_word、turns、lines 缩小匹配范围；同 depth 的匹配区间不能重叠。规则会作用于 system、user、assistant、tool 的所有文本块（含 tool-call arguments）；只替换你确认存在于上下文中的具体原文，不要用猜的片段。先读后改：优先用 context_read_original 找到原文并复制精确子串，尤其不要用模糊概括或大段泛化概括当 from。',
  '- context_delete_rule：按 line（通常配合 depth，来自 context_replace 或 context_read_original 返回的行号）或唯一的 from 删除一条规则；删除规则会让对应原文恢复，不会清空会话日志。',
  '- context_check：只读检查当前会话现有的规则文件。发现 JSON 语法错误、层级/字段无效、重复或旧的停用正则条目、过时行号、快照 dry-run 中的同层重叠时，会按错误/警告列出文件、行号/条目和修复建议；不修改文件。编辑规则前后不确定时可调用 context_check（可用 depth 只查一层，check_snapshot:false 只看静态语法）。',
  '- context_read_original：只读、仅按字面量检索当前会话的替换前原文或替换后视图，返回原文位置和规则行号；不确定原文、该改哪条规则或要核对摘要时先查。默认 search_in="all"；search_in="replacement" 只按替换后文本反查替换前原文；search_in="original" 只查替换前原文。',
  '每次调用 context_replace 后必须检查它的返回：只有“已添加/已更新/规则已存在”才表示规则可用；若返回错误（如 from 与 to 相同、没有命中、多处匹配、区间重叠等），规则**没有写入**，不能当作成功继续，必须先按错误修正或改用上下文管理。',
  '规则只影响之后发给模型的请求，不改会话日志和界面；最终可见的替换文本会带 <replaced>…</replaced> 标签（tool-call arguments 内不加标签）。自动压缩生成的也是同目录普通字面量规则，自动阈值只是兜底，不是唯一的清理时机。请提前、持续地尽量减少上下文占用：自己的长思考、旧工具输出和大段可总结内容及时用 context_replace 压成保留关键结论的简短摘要，删除无用规则，避免反复搬运或复述大段原文。',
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
