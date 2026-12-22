# 上下文自编辑 · dsh-context-selfedit

> This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
>
> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

> **让模型直接改写发给自己的上下文。** 分层、可回查、可逐块恢复；自动压缩只是在模型没有及时整理时的兜底。

`dsh-context-selfedit` 是 DeepSeek Harness 的上下文插件。它把上下文当成模型可以主动编辑的工作材料：模型可以压缩长思考、整理旧工具输出、删除过时细节，也可以随时查回原文或撤销一条改写。改写只发生在**当次发往模型的请求副本**上；会话日志、界面和原始附件保持不变。

当前版本：**v0.20.0**。

## 特点

- **模型自管，不是外部代劳**：提供 `context_replace`、`context_delete_rule`、`context_read_original`、`context_check` 四个工具，由模型决定保留什么、压缩什么、怎样改写。
- **分层、可逆**：规则按 `depth` 分层；高 depth 可以继续改写低层的输出。每条规则都能单独查看、删除或修改，删除只恢复它覆盖的那一块。
- **精确字面量匹配**：v0.16.0 起移除了正则匹配，`from` 只按纯文本逐字匹配，避免过于宽泛的模式误伤系统提示或历史消息。
- **自动兜底**：压力超过阈值时，插件把最早一批可安全压缩的旧文本块改成 `更早的上下文`。生成的是普通规则，不是隐藏状态；模型可以继续整理。
- **只用规则就能重新整理**：自动规则和模型手写规则共用同一文件格式、同一套工具；没有独立摘要模型，也不会把整段历史不可分割地吞掉。
- **对上下文压力有感知**：每轮给模型一条临时 `<context_status>`，显示窗口、当前用量和百分比；系统提示词常驻说明四个工具的用法和“先查后改、提前整理”的原则。
- **保护请求边界**：只改模型可见文本和 `tool-call.arguments`，不动工具定义、附件和元数据；普通文本中用 `<replaced>…</replaced>` 标出改写，参数改写必须保持合法 JSON。
- **超大图片护栏**：v0.18.0 起在请求副本中跳过超过大小上限的图片附件并告知模型，避免单个大截图让整个会话持续收到 `400 invalid_request_error`。

## 四个工具

| 工具 | 用途 | 常用参数 |
| --- | --- | --- |
| `context_replace` | 新增或更新规则；可省略 from，按 turns/steps 范围整块生成规则 | `from?`、`to`、`depth`、`whole_word`、`turns`/`turn_range`、`steps`/`step_range`、`lines`、`kinds`、`include_current_turn`、`allow_multiple` |
| `context_delete_rule` | 删除一条规则，让对应原文恢复 | `line` + `depth`，或唯一的 `from`（可配 turns/steps/lines） |
| `context_read_original` | 只读检索最新请求的原文快照，按原文或替换后文本反查 | `query`、`search_in`、`depth`、`whole_word`、`max_results`、`context_chars` |
| `context_check` | 只读诊断规则文件，并可 dry-run 最近快照检查应用冲突 | `depth`、`max_issues`、`include_retired`、`check_snapshot` |

几个例子：

```js
// 把一段旧内容改成更短、保留结论的表述
context_replace({ from: "很长的旧原文……", to: "简短摘要：已完成 X，关键结论 Y。" })

// 省略 from：把第 2–4 回合的所有可替换整块统一整理为摘要
// 新规则仍是普通 {from, to, line, turns:[2,3,4]}；默认不包含当前回合
context_replace({ turn_range: { start: 2, end: 4 }, to: "旧回合摘要" })

// 或按请求内 assistant 生成步筛选；lines 可作为交集进一步收窄
context_replace({ step_range: { start: 1, end: 3 }, lines: [2, 3], to: "更早的上下文" })

// 只展开自动压缩的某一块
context_delete_rule({ line: 17, depth: 3 })

// 根据模型当前看到的摘要文字，反查它来自哪段原文和哪条规则
context_read_original({ query: "已完成 X，关键结论 Y", search_in: "replacement" })

// 修改规则前后做一次只读体检
context_check({})
```

### `context_read_original` 的检索方向

- `search_in: "all"`（默认）：同时检索替换前原文、带 `<replaced>` 标签的最终视图以及各层无标签中间视图。
- `search_in: "original"`：只检索替换前原文。
- `search_in: "replacement"`：把 `query` 当作**替换后的文本**，只在规则生成的各层视图中查找，再映射回替换前原文并报告规则来源，不返回未改写的原文命中。
- 可用 `depth` 只看某一层规则写出的结果。摘录始终来自原文，结果包含可搜索文本块的位置、规则文件和行号。

## 规则在哪里

规则按会话隔离，存放在会话工作区的：

```text
<workspace>/.dsh/context-manager/<sessionId>/rules/depth<N>.json
```

`N` 默认是 1，范围 1–1000000。同层规则一次匹配同一份输入，不互相级联；想继续改写低层输出，就放到更高的 `depth`。

> **改名兼容性**：v0.19.0 将包名、插件名和 bundle 条目改为 `dsh-context-selfedit` / `context-selfedit`，但**磁盘目录继续沿用 `.dsh/context-manager/`**。已有会话的规则、自动压缩层和历史数据无需迁移。

每条规则占文件中的一行，`line` 是物理行号元数据。普通的字面量规则示例：

```json
{
  "depth": 1,
  "rules": [
    {"from":"内部代号：小鲸鱼","to":"项目代号：蓝鲸","line":4},
    {"from":"旧称呼","to":"新称呼","line":5,"whole_word":true},
    {"from":"待删除的过时说明","to":"","line":6},
    {"from":"某个旧计划","to":"计划摘要","line":7,"turns":[3,4],"steps":[2],"lines":[1,3]}
  ]
}
```

- `from` 必须是非空字符串，`to` 可以为空字符串表示删除；只支持字面量，元字符、`$1` 等都按普通字符处理。`context_replace` 省略 `from` 时进入筛选生成模式：必须给 `to` 和 `turns`/`turn_range`/`steps`/`step_range` 至少一个范围，`lines` 只能取交集；生成的每条规则仍是普通整块字面量规则。空块、纯空白、`from===to` 会跳过；默认排除当前回合、system/developer 和受保护管理工具结果；`tool-call.arguments` 的 `to` 自动包装为合法 JSON 对象 `{"replaced":to}`。整批命中校验与同层冲突全部通过后才一次写入，任何子串/范围外命中、重复命中（未允许 `allow_multiple`）或冲突都不会落盘。
- `whole_word: true` 只匹配不被 Unicode 字母、数字或下划线包围的整词；筛选生成模式拒绝非空 `flags` 或 `whole_word:true`。
- `turns` 按模型请求中的 `role:"user"` 消息边界计回合；`steps` 是只从 `options.messages` 计算的请求内 assistant-generation ordinal（顶层/前置 system 为 0；assistant 消息取已完成 assistant 数；紧随其后的 tool 结果继承该步；user/developer 等对话输入指向下一生成步；无对话上下文为 0），不等同于官方全日志 `sessionStats` 步数。`lines` 按该 depth 输入文本的物理行筛选；同时给出时取交集。
- `turns`/`steps`/`lines` 为正整数去重升序数组（各最多 10000 项）。精确和生成模式都可用闭区间 `turn_range:{start,end}`、`step_range:{start,end}`；区间与同类数组互斥、宽度最多 10000，写入普通规则时展开为数组。
- 兼容旧字面量选项 `flags` 仅保留 `i` 大小写忽略；不再支持 `mode:"regex"` 或 `m/s` 正则标志。磁盘上的旧正则条目会被保留但忽略，不会阻止其他规则和自动兜底工作。
- 文本预算随已解析模型窗口动态调整：单条 `from`、`to` 和 `context_read_original.query` 各自估算 tokens ≤ `floor(windowTokens×10%)`；未知窗口回退原硬上限（from/to 20000 字符、query 400 字符）。删除规则与 `context_check` 的超预算提示使用同一预算。
- `context_read_original` 的 `max_results` 最多 100（默认 5）、`context_chars` 最多 2000（默认 120）；输出字符预算已知窗口取 `max(6000, floor(windowTokens×10%))`，未知窗口为 6000。
- 其他会话和子代理看不到本会话的规则；`context_read_original` 等管理工具自己的结果也不会被规则改写。

## 自动压缩兜底

bundle 默认开启：

```yaml
autoCompress:
  enabled: true
  triggerRatio: 0.8
  targetRatio: 0.5
  minKeptMessages: 2
```

直接 `apply(ctx)` 而不走 bundle patch 时，`autoCompress.enabled` 默认为 `false`。

触发后的流程：

1. 读取最新提供方 `usage` 作为压力锚，加上其后新增内容的本地估算；没有可用锚时退回本地估算。
2. 当前压力超过窗口的 80% 时，按从旧到新的顺序选择可压缩文本块；压到 50% 以下的目标线后停止。
3. 不压缩顶层/前置 `system`、`developer` 消息、末尾 `minKeptMessages` 条消息，以及上下文管理工具自己的结果。
4. 每个自动规则必须只完整命中一个可替换块，避免相同文本在其他位置只是子串时被误改。`tool-call.arguments` 也可压缩，整段变为合法 JSON 对象 `{"replaced":"更早的上下文"}`。
5. 规则写入下一个 depth，全部是普通的 `{from, to, line}` 条目，可以像模型自己的规则一样编辑、删除、搜索。
6. 一次生成用尽可压块仍高于触发线时进入饱和保护，不会每个请求都无限追加层。

默认替换文本由 `autoCompress.marker` 控制，值为 `更早的上下文`。规则修改即时进入下一次请求，无需重启；自动压缩只作用于主模型请求，不改标题或辅助摘要调用。

## 可观测与安全边界

- **临时占用提示**：`contextStatus.enabled` 默认开启。每轮在请求副本末尾追加一条 `<context_status>`，显示总窗口、当前用量、占用百分比和整理提醒：要求模型必须主动管理上下文、优化占用，尽可能保持在 25% 以下；到达 80% 时触发自动压缩兜底；不写入会话历史，不进入原文快照。
- **常驻系统提示**：通过 `ctx.systemPrompt.section` 注册 `context-selfedit:guidance`，提醒模型先读后改、每次检查 `context_replace` 的返回，并积极主动地提前、持续整理上下文。若工具报错，规则没有写入。
- **逐块容错**：`context_replace` 写入前会按最近快照预检 `allow_multiple` 和同层重叠。若手改文件导致应用错误，只跳过出错文本块并通过临时 `<context_manager_warning>` 告诉模型，其余规则和自动压缩继续工作。
- **超大图片护栏**：`imageGuard.enabled: true`、`imageGuard.maxImageBytes: 700000`。超过上限的图片块在本轮请求副本中换成文字占位并附加提醒；会话日志和附件原文件不变。可按模型路由调整阈值或关闭。
- **接管原生压缩**：bundle gate 禁用原生 `compaction-basic` 与 `/compact`，让本插件单独负责请求级压缩。如果同时使用其他上下文压缩器，只保留一个并重启 DSH。

## 安装与配置

从 npm 安装到 DSH 的 `web` profile：

```powershell
dsh plugin --profile web add dsh-context-selfedit
```

也可以直接从 GitHub 安装：

```powershell
dsh plugin --profile web add github:Chaos-of-Nothingness/dsh-context-selfedit
```

或在 DSH 的 **Plugins → Add plugin** 中输入 `dsh-context-selfedit`。本地开发时可在本目录执行 `npm test`，并通过本地包链接或 bundle 安装到自己的 profile。

bundle 的 [`cordis.patch.yml`](https://github.com/Chaos-of-Nothingness/dsh-context-selfedit/blob/main/cordis.patch.yml) 会插入 `context-selfedit` 与 `context-selfedit-compaction-gate`，并写入默认配置。用户级 `cordis.patch.yml` 中可以覆盖 `context-selfedit.config` 下的 `autoCompress`、`contextStatus`、`imageGuard`；非法配置会报错，`triggerRatio` 必须严格大于 `targetRatio`。

重载已安装的本地插件：在插件管理器对 `include:context-selfedit` 调用 `set_plugin(enabled:true)`。若旧 profile 仍引用 `dsh-context-manager`，需把依赖链接、`dsh.profile.bundles` 和锁文件中的包名同步到 `dsh-context-selfedit` 后重启；旧磁盘规则目录不受影响。

## 发布内容

npm 发布包只包含运行插件必需的代码、配置、本地化、图标以及使用说明和许可证。发布前已在本地通过 **157 项测试**，覆盖规则改写、四个工具、自动压缩、原生压缩 gate、占用提示和图片护栏。

## 版本要点

- **v0.20.0**：新增 `steps` / `turn_range` / `step_range` 筛选；`context_replace` 支持省略 `from`，按范围自动生成普通整块字面量规则；`from`、`to` 和检索 `query` 改为按模型窗口 10% 的动态预算，扩大检索返回上限；更新占用提醒文案。
- **v0.18.0**：超大图片护栏；请求副本跳过超限附件并提示模型。
- **v0.17.0**：`context_check` 只读规则诊断与快照 dry-run。
- **v0.16.0**：移除正则匹配；字面量成为唯一匹配方式，旧正则条目保留但忽略。
- **v0.19.1**：发布包只保留用户运行所需文件，补充公开仓库元数据。
- **v0.19.0**：定名为 **dsh-context-selfedit / 上下文自编辑**，所有运行时标识同步更新，旧规则目录保持兼容。

项目包信息见 [package.json](https://github.com/Chaos-of-Nothingness/dsh-context-selfedit/blob/main/package.json)，入口见 [index.js](https://github.com/Chaos-of-Nothingness/dsh-context-selfedit/blob/main/index.js)，门控见 [gate.js](https://github.com/Chaos-of-Nothingness/dsh-context-selfedit/blob/main/gate.js)。
