# Govern UI 只读规划

宿主理解自然语言并构造任务。CLI 只向标准输出返回摘要或 `governui.plan/1` JSON。安装仓库锁定依赖后，在工具目录运行以下示例。三个任务使用同一项目根目录。

```sh
node scripts/govern.mjs plan . --task '{"goal":"trace","scope":"scripts/tests/fixtures/agent/packages/ui/Button.tsx","line":4}'
node scripts/govern.mjs plan . --task '{"goal":"changes","base":"HEAD"}' --json
node scripts/govern.mjs plan . --task '{"goal":"optimize","scope":"scripts/tests/fixtures/agent/apps/desk","intent":"让页面更轻盈","constraints":["品牌不动"]}'
```

| goal | 本次执行 | 后续调查 |
|---|---|---|
| trace | 从指定行的静态 className 解析直接导入的 CSS，比较类选择器、!important 和声明顺序，列出直接变量定义 | 复杂选择器、动态属性、间接导入、主题激活与计算样式 |
| changes | 解析 base 对应的提交，默认 HEAD | 暂存、未暂存、未跟踪和依赖影响 |
| establish | 在 scope 目录内复用 init 发现模块、主题、颜色候选 | 实际路由、语义冲突和规范草案 |
| migrate | 检查 spec 指定的 V2 JSON 候选，默认项目根目录 spec.json | 确认记录、适用范围和局部迁移预览 |
| diagnose / regression | 给出页面诊断或历史回归计划 | 截图、状态或历史基线核验 |
| optimize / design | 按约束规划代表页优化或从零设计 | 隔离方案与设计确认 |
| icons / brands | 分别规划图标排查或品牌边界调查 | 引用证据或品牌差异 |

必填 goal。scope 是项目相对路径，默认当前项目根目录。trace 另需指定 JSX 或 TSX 文件及从 1 开始的 line，property 支持 color（默认）、background-color、border-color。intent 是目标文本，constraints 是字符串数组。mode 可为 standardize、optimize 或 mixed。design 和 optimize 默认优化，其余默认沿用规范。delivery 为 summary 或 json，命令行 --json 优先。

readOnly 为布尔值，authorization 可记录 source、config、decision、baseline 的数组。所有输入下规划器都只读。未知动作、额外字段、写入标志和越界 scope 会被拒绝。不要在命令参数中传递密钥或私人数据。

返回的 task 可重放。status 为 planned（只规划）、static（限定范围内静态匹配）、partial（证据有缺口）或 blocked（前提缺失）。有效任务即使受阻也会返回结果，自动化应检查 status。输入错误以非零退出。expected 和 investigation 描述预期交付与调查路径，实际观察见 evidence。缺失规范不会启用默认规则，缺失基准不会改为全仓扫描。

## 实际调查

`plan` 只选择方法。宿主在需要实际范围或变更证据时调用以下只读入口。所有命令仅向标准输出返回结果，无需 HTML。

### 产品地图

```sh
node scripts/govern.mjs map scripts/tests/fixtures/agent
node scripts/govern.mjs map scripts/tests/fixtures/agent --scope apps/desk --json
```

- 全局地图按源文件去重。页面和目录名称只是候选，JSX 调用、静态 Route path、相对导入和 CSS 变量定义附源码位置。variableLinks 是同名绑定候选，不能证明最终级联。每个来源的 consumers 列出直接调用或引用它的文件。
- 指定 --scope 后，先发现目录，只读取范围内文件和可解析的相对依赖。范围外的消费者及未导入的全局定义可能缺失。--recon 可传入现有 recon 使用的元素范围 JSON，重新定位元素并附上状态名。证据失效时停止。runtimeVerified 始终为 0。
- 首次全局治理前向用户展示范围和缺口。宿主可在目标仓库外保留 --json 结果，下次用 --previous 传入相同项目和范围的 governui.map/1。终端只列新增、变化、移除的地图条目，JSON 同时保留完整地图供下次比较。地图比较关注结构和位置，颜色值变化交给 changes。

### Git 增量检查

```sh
node scripts/govern.mjs changes .
node scripts/govern.mjs changes . --staged --json
node scripts/govern.mjs changes . --base HEAD --scope scripts/lib
```

- 在 Git 工作树根目录比较，默认基准 HEAD，--base 可指定能解析为提交的分支、标签或提交号。默认目标为当前工作区，包含暂存、未暂存和未忽略的未跟踪文件。--staged 把目标切换到索引，不读取未暂存版本。指定其他基准时，committed 标记基准到 HEAD 的变化。staged 标记 HEAD 到索引的变化。
- governui.changes/1 中 direct 列出变更文件，net 表示基准与目标之间是否仍有差异。指定范围时也列出影响该范围的外部依赖，标为 dependency。sharedImpact 合并新旧依赖图的间接消费者。为查找范围外消费者，有改动时会在内存中建立项目级静态依赖图。
- added、historical、removed 分别列出直接变更文件中新增、延续、移除的观察。复用 Sweep 扫描 CSS 颜色、变量绑定及引用、静态 JSX 颜色和 Tailwind 调色板类。按文件、类别、值、属性及选择器或标签逐次匹配，不依赖行号。唯一且内容不变的文件移动保留来源。改名同时改内容、同上下文重复值和动态表达式不能保证精确身份。观察不代表已确认违规，也不等同于严格基线验收。
- 仅处理 UTF-8 的 CSS、JS/TS、JSX/TSX、MJS/MTS 源码，单文件上限 2 MiB。构建、测试、隐藏目录和其他未支持文件的直接变更列为缺口。外部包、别名和运行时注入无法完整解析。unknown 记录缺口，partial 表示部分比较。无有效基准、非仓库根目录或未知范围返回 blocked 并以 2 退出。输入错误以 1 退出。没有自动修复、更新基线或写入项目记录。
