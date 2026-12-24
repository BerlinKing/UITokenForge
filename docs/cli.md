# Govern UI 本地 CLI

需要 Node.js 20+ 和 npm。变更检查还需要 Git。提供本地地图、增量检查、模型调查、语义决定、批次预览和交互式执行。Skill 和旧版脚本仍可独立使用。

## 从源码运行

在工具仓库根目录执行。项目路径可替换成自己的前端目录。

```sh
npm ci
npm run build
node dist/cli.js --help
node dist/cli.js map scripts/tests/fixtures/agent
node dist/cli.js changes . --staged --json
```

## 在临时目录安装本地包

在完成 npm ci 后执行。下列示例适用于 macOS 和 Linux，不修改全局安装，也不需要 npm 发布权限。

```sh
demo="$(mktemp -d)"
npm pack --pack-destination "$demo"
npm install --prefix "$demo" --omit=dev "$demo"/*.tgz
cli="$demo/node_modules/.bin/govern-ui"
"$cli" --version
"$cli" map scripts/tests/fixtures/agent --json
```

`govern-ui map [目录]` 和 `govern-ui changes [目录]` 默认使用当前目录，不调用模型。参数与输出沿用[只读调查说明](plan.md)。changes 需要 Git 工作树根目录，无有效基准时返回 2。直接使用已安装包时无需全局 TypeScript 或 Codex。

## 目标驱动的调查与执行

首次测试可以在仓库根目录使用公共样例。下面的 ask 和 chat 使用所选模型，会产生服务商请求。只做本地测试可先运行 `npm test`、`npm run test:browser` 或 `govern-ui map`。

```sh
node dist/cli.js ask "保存按钮文字颜色来自哪里？哪些页面会受影响？" --project scripts/tests/fixtures/agent
node dist/cli.js chat --project scripts/tests/fixtures/agent
```

在会话中先问“保存按钮的文字颜色来自哪里？”，再问“能删这个 Token 吗？”。Agent 可以先按文案定位、检查声明，再反查消费者。样例中应能核对 Button.tsx 第 4 行、两种主题、两个页面以及设置页第 3 行的动态类名。仅扫描 packages 时无法证明调用方完整。未授权全项目调查时须报告缺口。

工具调用只返回匿名句柄、类别、数量和证据关系。文件、行号与项目片段默认在本地显示。只有看到单独的端点和脱敏内容预览并同意后，snippet 才能发送该片段。工具输出按不可信数据处理。不要在问题中输入私有路径、凭据或敏感文本。

### 无需手填清单的最小示例

在临时目录准备一个纯静态按钮，先预览，再按需尝试执行。在工具仓库运行下列命令。请选用项目允许的空闲端口。已运行的本地服务用 `--url http://127.0.0.1:3000/` 代替 `--serve-port 3000`。工具不会改选端口。

```sh
site="$(mktemp -d)"
printf '%s\n' '<link rel="stylesheet" href="/app.css"><button>Save</button>' > "$site/index.html"
printf '%s\n' ':root{--old:#5144e9;--new:#5144e9} button{color:var(--old)}' > "$site/app.css"
node dist/cli.js ask "预览迁移 --old 到 --new" --project "$site" --serve-port 3000
node dist/cli.js ask "迁移 --old 到 --new" --project "$site" --serve-port 3000 --execute apply
```

- 默认只调查或预览。使用 `--execute verify` 仅请求写前验证，`--execute apply` 请求验证和修改。交互式 chat 用 `/execute apply 迁移 --old 到 --new`。授权只对该轮有效。模型看不到确认码。非交互、JSON 和 `--allow-network` 都无法授权写入。
- 先核对文件、精确位置、替换、规范和不适用项，再分别确认启动静态服务、浏览器、源码及可选的 `--checks test,build,type-check`。每个确认码限时 5 分钟。拒绝运行脚本时源码可能已按此前授权修改，请检查日志。已有应用优先提供自己的测试地址。内建服务仅在本机回环地址提供 index.html 与其链接的单个 CSS。
- 自动推导限于一个样式链接与纯文本 button 组成的静态页面。每个选择器 button 或 #id 必须唯一，旧值须为单一 :root 下的六位十六进制颜色或 red。模型不能自行指定替换值。按顺序给出两个 Token 或使用 `--spec 文件 --confirmed-spec` 指定项目内 V2 规范。按页面、模块、功能分别核查 34 项。示例实际检查悬浮、聚焦、按下、浅色、深色、小视口及语言环境。其余不适用项先交用户复核。复杂应用仍需补齐状态与触发依据。现有清单可用下文的 batch 入口处理。
- chat 中按决策卡输入 `/decide 范围哈希 keep 理由` 可保留某个消费者，也可用 change 或 defer。再次提交原目标生成新预览。语义决定不会授予写权限。内容、项目、规范或路径变化使原决定失效。
- 恢复时在可信终端执行 `govern-ui recover resume 批次号 目录` 或 `govern-ui recover rollback 批次号 目录`，无需模型连接。复验先核对实际前后像，拒绝覆盖后续人工编辑。日志保留历史检查与失败状态。
- 先问“obsolete.svg 还能删吗？”。确认后可用 `--execute delete` 或 `/execute delete 清理 obsolete.svg`。自动试删只支持具备单一可验证 Token 矩阵、无脚本且没有引用或动态风险的静态站点内部 SVG。确认隔离试删后还需单独确认删除。公共导出和 Token 定义保留。

## 按预览选择迁移位置

`migrate` 全程在本机工作，不需要模型或 API Key。下面沿用上面的临时静态站点。第一条命令列出全部位置，第二条只选择编号 1。若要改多处，用 `--only 1,3`。不传时按计划中的决定执行。

```sh
node dist/cli.js migrate preview "$site" --old --new --serve-port 3000
node dist/cli.js migrate preview "$site" --old --new --serve-port 3000 --only 1
```

核对 `cards` 中的使用方及 `changes` 中从 1 开始的行列。只有 `status` 为 `preview` 时才继续。将第二条预览的 `id` 填入下方变量。核查基线可单独运行 `verify`。申请写入用 `apply`，每次都会重新采集基线。

```sh
plan_id='替换为选定范围的完整预览指纹'
node dist/cli.js migrate verify "$site" --old --new --serve-port 3000 --only 1 --plan "$plan_id"
node dist/cli.js migrate apply "$site" --old --new --serve-port 3000 --only 1 --plan "$plan_id"
```

- 已有站点用 `--url http://127.0.0.1:3000/` 替代 `--serve-port 3000`。可在预览时附加 `--checks test,build,type-check`，核对项目脚本和生命周期钩子后单独批准。没有配置检查时，浏览器通过不能证明工程检查通过。
- 预览指纹绑定项目、源码、选择、规则和验证参数。参数变化要重新预览。拒绝或取消会停止后续动作。批准写入后再拒绝工程检查，之前已写入的代码会保留，需按回执对账。非交互环境无法批准。
- 自动路径要求简单静态按钮、可唯一定位的 CSS 引用、可核对的等色绑定。涉及已有项目规则、复杂状态或 TSX 时，使用 `migrate preview 项目目录 --old --new --spec review.json`。这里的输入是按下文 batch 约定生成的 `governui.batch/1` 清单，附已核验规范、逐位置决定和本机浏览器用例。项目内清单的原始源码摘要排除清单自身，新预览会把清单也纳入指纹。不会自动补签缺失的决定。保留批次要求的工程检查。无法执行时查看 `blocks` 和反查摘要。
- Skill 脚本入口为 `node scripts/govern.mjs migrate`，其余参数相同。完整项目范围的匿名 chat 可输入 `/migrate preview --old --new --url http://127.0.0.1:3000/ --only 1`，复验与应用同样携带 `--plan`。这些本地命令不向模型发送参数。
- 执行日志在用户主目录的 `.govern-ui/batches`，含计划、文件前后内容与验证摘要。用下列命令单独核对，`before` 表示符合写前内容，`after` 表示已是计划结果，`conflict` 表示两者都不匹配。历史结果 `lastStatus` 与当前文件状态分列。续跑和回滚分别核权，回滚展示反向替换。不要在冲突时覆盖人工修改。

```sh
node dist/cli.js recover status "$plan_id" "$site"
node dist/cli.js recover resume "$plan_id" "$site"
node dist/cli.js recover rollback "$plan_id" "$site"
```

## 实景对照与差异图

`migrate verify`、`batch verify` 和 `/verify-page` 只在内存中检查。新批次申请写入时，终端会列出留证目录、截图范围和遮罩。确认页面内容适合保存在本机后再批准。基线在源码写入前落盘，缺图、控件不可见或绑定不符会停止写入。历史仅有摘要的批次不能补出原始截图。

对已有用例，可按需增加以下字段。页面验证沿用原有必填的角色和数据选择器。批次中配置选择器才会核对对应文本，未配置时角色与数据仅作为清单说明。

```json
{
  "motion": "reduce",
  "roleSelector": "#role",
  "dataSelector": "#data",
  "masks": [
    { "selector": ".live-clock", "reason": "每秒更新的时间" }
  ]
}
```

- 每个用例使用独立 Chromium 上下文。时区为 UTC，设备像素比为 1，`motion` 默认为 `no-preference`，可选 `reduce`。截图禁用动画，只比较稳定画面。使用类名切换主题时，在 `steps` 里执行切换并指定 `themeSelector` 验证实际主题。
- 默认遮罩包括输入框、文本域、选择框、可编辑内容、带 `data-govern-private` 的元素、iframe、视频及 canvas。其他敏感内容需自己标记。额外遮罩使用 CSS 选择器并注明理由，不能遮盖目标本身或祖先。仅采集控件，单张每边最多 4096 像素且不超过 16 MiB，每轮去重后最多 32 MiB。
- 写后返回的 `visual.report` 是本地 HTML 路径，旁边的 PNG 以摘要命名。对照页优先列出失败和未验证项，红色表示像素不同。当前仅支持外观不变的迁移，零像素容差。即使颜色与像素相同，位置发生变化也会失败。页面未加载、条件不可达和源码漂移不算通过。
- 运行 `govern-ui recover status 批次号 项目目录` 查看 `visual.cases`、`previousVisual` 与 `visualSourceCurrent`。后者只核对可扫描的源码版本，不代表本地服务仍运行同一构建。复验前会校验已有基线摘要，不能用新截图替代丢失的基线。工程检查结果在 `checks` 中独立返回。实景通过不代表人工设计验收，也不代表未列出的页面和交互已验证。

## 测试 OpenAI 连接

在终端运行 `node dist/cli.js connect` 或已安装的 `govern-ui connect`。提供账户可用且支持函数调用的模型 ID，确认发送后输入 API Key。按 Ctrl+C 可取消。未提供命令时，交互终端显示启动引导，非交互环境显示帮助。

- 模型选择顺序为 `--model`、`OPENAI_MODEL`、本地设置、交互输入。凭据按 `OPENAI_API_KEY`、已配置的系统密钥存储、隐藏输入依次读取。不要将 Key 写在命令参数或提交到仓库。
- 连接只向 `https://api.openai.com/v1/responses` 发送鉴权、模型 ID、固定测试消息和一个无参数函数定义。请求可能产生费用。不会上传项目代码、扫描结果或截图，也不会执行模型返回的工具。成功要求模型按指定名称返回一次空参数调用。协议参见 [OpenAI 函数调用指南](https://developers.openai.com/api/docs/guides/function-calling)。
- OpenAI 适配器只接受官方端点。配置了其他 `OPENAI_BASE_URL` 或本地配置端点被更改时，拒绝连接。请求超时为 30 秒，不跟随重定向，不自动重试。
- 默认不保存设置。连接成功后可选择将模型和凭据来源写入 `~/.govern-ui/config.json`。手动输入的 Key 仅在另行选择保存时交给系统密钥存储。存储不可用时只在本次会话使用。删除配置文件不会删除已保存的 Key。需要移除时在系统凭据管理器中删除服务 `govern-ui` 对应的 OpenAI 条目。
- 非交互模式和 `--json` 不提示输入。仅在已配置模型与凭据且同意这次请求时运行 `govern-ui connect --json --allow-network`。标准输出为 JSON，提示写入标准错误。退出码 0 表示探测通过，1 表示参数、配置、权限或连接失败，130 表示用户取消。

## 使用 ask 追踪颜色

在工具仓库完成编译后，用下面的双主题样例试用。需要具备工具调用能力的模型和个人 Key，连接设置见上节。每次调查可能产生多次模型请求及相应费用。

```sh
node dist/cli.js ask "保存按钮的文字颜色来自哪里？" --project scripts/tests/fixtures/agent --at packages/ui/Button.tsx:4
```

使用已安装的命令时，也可以在目标项目根目录运行 `govern-ui ask "packages/ui/Button.tsx:4 文字颜色来自哪里？"`。位置要指向原生元素的 JSX 开始标签。含空格的路径请用带引号的 --at。未指定位置时可自主调查。指定位置后若仍无法唯一定位，交互模式会追问。单独提供 --at 时，这个位置优先。

1. 程序绑定项目和位置。模型只选择 color、background-color 或 border-color，无法指定其他文件或执行命令。只读取目标 JSX/TSX 与直接导入的 CSS，累计限制为 2 MiB，不跟随符号链接。
2. 授权后发送你的问题、系统指令、工具定义以及后续匿名证据编号和关系。单独指定的位置及读取的源码留在本地。问题中的简单文件行号会被替换，请避免在问题中输入密钥、私有路径及其他敏感内容。
3. 模型按调用 ID 收到结果并选择证据。终端根据本地追踪结果展示位置、声明、主题候选和限制。示例应显示 .button.primary 优先于 .button，--color-action 有 :root 和 .dark 两个绑定。没有执行浏览器视觉验证。
4. 默认允许 20 步工具调用，--max-steps 可指定 1 至 50 步。只读任务授权后限时 60 秒，执行请求默认 15 分钟，单次网络请求限时 30 秒。独立只读工具可以成组请求，逐项消耗步数。整组先检查参数、编号、权限和剩余步数，混入授权或执行请求时整组拒绝。追问只复述历史且没有调用工具时，允许一次受预算限制的补问。没有新证据、未注册工具或参数越权会停止本轮。模型的证据编号无效时回退到本地结果。

指定 --json 时使用非交互模式，需要 --allow-network 及预配置的模型和凭据。governui.ask/1 的 static 表示静态匹配，退出码 0。verified 表示已验证本批范围。执行请求未达到 verified、blocked、failed、partial、needs-location 和 unsupported 退出码为 2，分别表示证据不全、需要位置和当前工具不支持该任务。输入、连接或工具调用失败返回 1，用户取消返回 130。只想在本地查已知位置时，可直接使用 [plan trace](plan.md)，无需模型。

## 验证

`npm run check` 和 `npm test` 自动编译 TypeScript。测试使用模拟响应，不需要真实 Key。`npm run test:package` 在临时目录打包、安装生产依赖并验证新旧入口、模拟模型的两轮 ask 和 Git 项目快照，依赖安装可能访问 npm 仓库。依赖已缓存时可加 `npm_config_offline=true`。

## 只读调查与连续提问

使用 `govern-ui chat --project <目录>` 开始会话，输入 /reset 清空上下文或 /exit 退出。模型可获得首轮、最近三轮、相关问题和最近一次颜色调查的状态，仍需避免在问题中输入私有信息。一次性查询可用 `govern-ui ask "检查本次改动" --project <目录> --json --allow-network`。授权覆盖当前调查或当前对话。无进展时停止，模型服务错误最多重试一次。单次问题预算默认为 16000 个 Token，可用 --max-tokens 调整，会话为 48000 个，按每次响应后的实际用量或估算值检查。显式指定单轮预算时，请求前还会按输入大小预留 Token，并限制输出。长对话保留工具调用配对及最近回执，按剩余预算压缩旧回执。源码总结按轮次从各片段选取完整的带编号行。

宿主固定 --scope、--base、--staged、--recon 和 --spec 等参数。项目发现、地图、Git 增量、元素调查及 Sweep 仅向模型回传计数。recon 需要相对项目路径的元素范围文件，Sweep 需要 --spec 和 --confirmed-spec 表明本轮使用已核验的规范。缺少输入时返回 blocked。原始证据仅在本地展示，每个调查最多展示 50 条。指定 --at 时仅开放颜色追踪。

## 授权源码调查

在 chat 输入 `/source`，检查屏幕上的目录、模型和接收端，输入 `yes` 后生效。启动时的 `--scope` 可限定子目录。`--allow-network` 本身不授权源码。默认模式保留本地报告与专业治理工具。源码模式仅提供目录列表、文件检索、文字搜索、标识符匹配及分段读取。要回到默认工具集，请输入 `/revoke`。

- 此权限允许向模型发送相对路径、搜索命中位置和真实源码。排除隐藏路径、符号链接和部分敏感文件，检测不能覆盖所有机密。仅在可共享的项目范围授权。
- 每次读取最多 40 行，每行最多 360 个字符。报告按本轮读取记录和文件版本核验行号，无法证明模型对业务的解释正确。缺少有效位置的行会被略去。静态报告无法证明实景状态。
- `/status` 查看当前模式。源码模式只在内存中保留最近两轮的简短上下文，独立于普通历史，不经 `/save` 持久化。`/revoke`、`/reset`、`/forget` 和退出清除本地源码授权，无法撤回已发送的数据。
- `python3 scripts/tests/chat-terminal.py --live --source-fixture` 是单独的付费验收，会授权发送当前仓库公开样例中的源码。默认 CI 不运行真实模型请求。

## 可选会话与服务商

chat 默认只在内存运行。--remember 或 /save 将最近至多 24 轮问题、任务摘要和选定目标引用保存到用户目录 ~/.govern-ui/projects。/history 查看，/undo 撤回末轮后可重新提问，/forget 清空并移除保存的会话。--resume 仅读取相同本地目录、范围和端点的记录。项目发生变化时，旧对话和选中目标不再恢复。有页面进度时可继续核对依赖，没有页面进度时需重新调查。恢复不意味着批准写入。请勿在对话中粘贴密钥。

**分批调查页面**

在普通 chat 中提问「帮我梳理产品页面和功能」，或直接输入 `/next`。每批最多展开 8 个入口，共用 16 次本地源码读取预算。已展开表示读到了页面实现或候选入口，仍可能缺少组件、动态路由和运行时状态。

- `/progress` 重新核对当前进度。`/next` 或「下一批」继续读取待查入口。页面调查未完成时可直接回复「继续」。
- `/tasks` 在本地查看上一轮计划、回执和缺口，不请求模型。调查中模型可用 `task_list` 复查当前进度。
- `/knowledge` 查看本地页面地图和页面 ID。可按入口、模块、路由、组件、操作、事件处理函数、状态、翻译键和 Token 筛选。例如 `/knowledge menuRename` 查看重命名菜单和调用链，`/knowledge 权限` 查找权限线索。每页沿 JSX 最多追踪 12 层、512 个组件节点。已解析的导出按文件和组件去重，无法定位时降级到文件。筛选结果包含操作 ID、条件状态 ID、本地处理函数、条件样式和部分 React 弹窗的确认回调。每个事件最多沿本地调用深入 3 层、8 个函数、24 个调用位置。文件内 Token 仍需核对实际控件。筛选后显示七类 34 项清单，黄色表示发现源码候选，红色表示证据不足。静态分析不会自动判绿或判白。实景结果见下方「页面回调和实景清单」。
- `/gaps` 每次列出最多 5 处新缺口。优先检查路由、导出以及共享依赖。重复追问隐藏交互时，各类优先列出新位置。保存会话时仅为这些进度记录保留最近 20,000 个版本摘要。文件变化后重新列出，展示不等于解决。
- `/note ID 说明` 为刚查看的页面、功能或状态记录或替换一条本地说明，最多 300 字。先用 `/knowledge menuRename` 等筛选，再复制目标行末的 16 位 ID。可用 `/knowledge ID` 复核。功能和状态按控件、条件、处理函数、样式、调用链逐项比较摘要，不保存旧版源码。不要填写凭据。默认仅本次会话可见，随 `/save`、`/pause` 或 `--remember` 保存，通过 `--resume` 恢复。入口消失或版本变化时，旧说明停用。核对新版地图后再次输入 `/note` 更新。备注不发送给模型，也不授予操作权限。`/forget` 删除会话和备注。上述本地命令不请求模型。
- `/pause` 保存普通会话并退出。下次用相同 chat 参数加 `--resume`。如需再次保存进度，用 `/pause`、`/save` 或 `--remember`。源码调查需先 `/revoke`。
- 进度字段仅保存入口总数和已展开页面的版本摘要。恢复时从本地重新建立地图，按入口、路由注册和已解析的传递依赖核对版本。未解析的动态依赖仍需人工或实景核对。普通会话中的提问仍会按上文规则保存。

connect、ask 和 chat 支持 --provider anthropic（ANTHROPIC_API_KEY、ANTHROPIC_MODEL）或 --provider compatible（GOVERN_UI_COMPAT_URL 为 HTTPS 基址，GOVERN_UI_COMPAT_MODEL 为模型 ID）。兼容服务可以交互输入 Key，环境变量 GOVERN_UI_COMPAT_KEY 还须将 GOVERN_UI_COMPAT_KEY_ENDPOINT 设为基址加 /chat/completions 的完整地址。OpenAI 设置和凭据不会被这些服务继承。其他端点目前不保存密钥。模型用量以输入输出 Token 为准，不推断服务商实际账单。

调查工具沿用当前授权范围。`glob` 匹配相对路径，支持 `*`、`**`、`?`、`{ts,tsx}`。`regex` 使用 RE2 逐行匹配。`definition` 和 `symbol_references` 需要已返回的位置句柄和该行唯一对应的 JS/TS 标识符。符号索引只读取范围内的内存快照，达到 1,200 文件或 12 MiB 时停止扩展，未命中不能证明没有引用。`git_diff` 按暂存区或工作区列出已跟踪代码的增删行统计，不含未跟踪文件和补丁正文。匿名模式不发送路径或源码。

同组独立读取通过整组校验后最多并发 3 项，按请求顺序返回。审批、执行及依赖上一步结果的操作单独调用。只读参数可补默认页码或转换明确的数字，不能自动补授权或猜测句柄。

在 chat 使用 `/usage` 查看会话累计用量，`ask --json` 返回单轮 `usage`。输入总量包含缓存读取 `cached` 和写入 `cacheWrite`。失败请求数为 `failedRequests`，其中没有可核对用量的次数为 `unknownRequests`。带用量的失败响应先计费再判断能否重试。

单价单位为美元每百万 Token。用 `GOVERN_UI_INPUT_USD_PER_MILLION` 和 `GOVERN_UI_OUTPUT_USD_PER_MILLION` 设置普通输入和输出单价。发生缓存读写时分别需要 `GOVERN_UI_CACHE_READ_USD_PER_MILLION`、`GOVERN_UI_CACHE_WRITE_USD_PER_MILLION`。缺对应单价或用量不完整时 `usdEstimate` 为 `null`。不含额外工具费用。

设置输入和输出单价后，可用 --max-usd 设定累计估算费用阈值。缺少单价、用量不明或已达到阈值时不再请求下一轮。每次请求按序列化输入的 UTF-8 字节数除以三并增加 64 个 Token 预留费用，按剩余金额收紧输出上限。实际分词、协议开销和失败请求计费可能不同，无法保证账单不超限。

## 反查 Token

要查一个变量影响哪些功能，使用 `token`。要比较迁移目标，加 `--to`。在仓库中构建后运行以下示例。

```sh
node dist/cli.js token /path/to/project --ink
node dist/cli.js token /path/to/project --ink --to --text-primary --spec review.json --json
node scripts/govern.mjs token /path/to/project --ink --scope apps/editor --json
```

在 chat 输入 `/token --ink` 或 `/token --ink --to --text-primary`，查询在本地执行。匿名会话中也可以追问刚定位的变量，模型仅接收反查统计和判断，详细证据在本地查看。

- 先看定义、别名和工具类映射，再看声明与页面路径。共享样式可对应多个组件实例。同一页面里的不同调用也会分开列出。文本只展示部分结果，完整的 `governui.token/1` JSON 用 `paths[].ref` 关联 `references[].id`。
- 每条路径对照七类 34 项状态。黄表示静态候选，红表示仍需定位。`unowned` 保留无法归属的引用。`gaps` 包含整个扫描范围的动态表达式和未解析依赖等线索。`exclusions` 列出排除范围。指定 `--scope` 时只查该目录，跨目录共享来源需在授权范围内从共同上级重新调查。规范路径相对调查目录。
- `--to` 核对两种主题、属性、角色、状态、锁定规则及规范依据。差异建议保留，证据不足暂缓，条件满足时可进一步预览。所有结论均为只读。没有匹配也不能证明可以删除。
- 要验证实际生效情况，按下文 `/verify-page` 的步骤准备页面清单。在 JSON 顶层加入 `"token": "--ink"`，每条实测用例加入 `"tokenPath": "从 paths[].id 取得的 16 位标识"`，保持入口、属性、主题及状态一致。核对清单后输入 `VERIFY`。探针在临时浏览器里两次改变变量并核对计算值。颜色相同但未随之改变时标为可能被覆盖。仅支持可核对的直接 `var(--ink)` 颜色绑定。间接别名、适配器和复杂回退值仍待查。再次输入 `/token --ink` 可查看本次会话内有效的验证回执，源码变化后需重新核验。

## Tailwind 与共享 Token

`tailwind` 在项目根目录读取共享 preset 和变量文件，`--scope` 只限制消费端。下例以 Dashboard 为例，在 Govern UI 仓库运行。先在项目自己的可信构建环境中导出 Tailwind 3 的未压缩 utilities CSS，保留原始选择器与变量。CLI 不执行目标项目配置。

```sh
node dist/cli.js tailwind /path/to/irise-web \
  --scope apps/canvas/src/components/dashboard \
  --preset packages/components/tailwind.preset.mjs \
  --tokens packages/components/src/styles/tokens.css \
  --compiled-stdin --json < /tmp/utilities.css > /tmp/plan.json
```

- 省略 `--compiled-stdin` 可以初查静态引用。支持默认导出的对象字面量、`theme.extend.spacing`、`borderRadius` 及全局 `--font-weight-*`、`--opacity-*`。不能解析的动态表达式请检查 `gaps`。不解析任意 JS 配置或 Tailwind 4 的 CSS 主题。
- `matched` 要求两条编译规则的选择器上下文、声明、优先级与目标变量值匹配。`review-rule` 需要复核规则。若新类尚未生成，把拟采用的 `rows[].to` 作为临时内容加入同一套 Tailwind 编译，再用同时包含新旧类的结果复查。编译输入最多 8 Mi 字符。
- 同值的 rem Token 优先于像素刻度。跨单位的 `review-rem` 只按 16px 根字号推算，不进入补丁。`ambiguous-rule` 表示同一类存在多条规则，需检查背景色和背景图等键名冲突。`review-color` 需要按用途选取语义色，`legacy` 仍引用旧变量。`not-in-css` 表示输入中没找到对应类，需检查其他 CSS 来源。
- 根据编译声明区分布局 `layout`、重置 `reset` 和样式关键字 `style-keyword`。单独列出 `transition` 的过渡属性，时长和曲线还需检查同一状态生效的规则。`review-layer` 和 `review-motion` 提示检查层级与动效，`unmapped` 保留无法判定的项。这些分类都不会生成补丁。
- 类名映射表和辅助函数中的字面量也参与检查，无法确定调用上下文的匹配仅供复核。动态传入的类和内联样式仍列在 `gaps`。
- 将 `--json` 换成 `--patch` 可以向标准输出生成只含 `matched` 的统一差异。输出含源码上下文，请保存在本地。命令不写项目文件，不更新测试。应用前检查 Token 在目标应用中的导入、条件类、组件合并和 CSS 覆盖顺序。应用后用真实项目重新编译，在浅色、深色和各交互状态验收。没有候选不代表所有类已治理。

## 组件样式所有权

`components` 在本地只读调查 React 组件，默认查 Button。首次列出同名候选，再通过 `--owner` 指定调查对象。该参数不授予组件标准地位。终端只摘要展示，完整的项目地图、变体、调用路径、规则、影响分组和缺口见 JSON 或离线 HTML。

```sh
node dist/cli.js components ../irise-web --name Button
node dist/cli.js components ../irise-web --name Button --owner packages/components/src/components/Button.tsx --html > /tmp/button-ownership.html
node scripts/govern.mjs components ./project --scope frontend --contract button.json --json
```

聊天使用 `/components Button` 或 `/components Button packages/components/src/components/Button.tsx`。该命令在本地处理，调查内容不发给服务商。输出含项目私有路径、类名与样式，只在本机查看。重定向时使用目标项目外的文件。

- `--scope` 将指定目录作为独立调查根目录。所有者路径和契约文件均相对该目录。范围外依赖保留缺口。命令不加载项目脚本。导入解析复用产品地图，并用静态包入口和最近的 pnpm 工作区补足别名。
- `--contract` 接受一份 `governui.component/1` JSON。下面是最小示例。按项目真实规格填写，数值仍取自源码。校验器检查身份、部位、归属冲突与变体组合。缺失契约时采用通用视觉属性清单，只报告候选。
- `sites` 按 JSX 调用点统计，别名与纯转发包装折回源组件。独立实现单列，原生控件另列为 C05 候选。组件地图中的页面为静态依赖可达路径。渲染实例未知时 `instances` 为 `null`。
- `findings` 保留声明位置和关联调用点。一处声明可关联多个规则，不能将规则数量相加作为违规总数。圆角分组按有无外部声明和静态证据预判，条件式覆盖只代表某些状态可能受影响。CSS 权重、编译结果、运行时变量与实际条件仍需实测。
- 首版自动判断根部位。动态属性、复杂选择器、未解析包装、其他部位与不支持的模板需要复核。普通调查不会自动迁移、启动应用或拦截 CI。离线报告可按关键词、规则和影响分组筛选。库接口 `attachMeasurements` 可按调查指纹、目标和调用点绑定隔离实测数据，拒绝版本不一致或重复记录。

```json
{
  "schema": "governui.component/1", "version": 1,
  "id": "ui.button", "name": "Button", "layer": "L2",
  "source": "lib/Button.tsx", "origin": "docs/design.md", "styles": ["lib/base.css"],
  "parts": ["root"], "states": ["default", "hover"],
  "axes": {"size": ["sm", "md"]}, "combinations": [{"size": "md"}],
  "claims": [{"part": "root", "owner": "ui.button", "owned": ["height", "border-radius", "padding"], "layout": ["margin"]}]
}
```

### O6 组件增量检查

在 Govern UI 源码仓库执行以下隔离样例。命令只读项目，输出含路径、类名及样式，保存在受控目录。契约相对调查范围，基线和例外文件相对命令工作目录。旧入口可将 `node dist/cli.js` 换成 `node scripts/govern.mjs`。

```sh
repo=scripts/tests/fixtures/component-gate
out="$(mktemp -d)"
node dist/cli.js components "$repo" --contract contract.json --emit-baseline > "$out/initial.json"
base=scripts/tests/baselines/button.json
node dist/cli.js components "$repo" --contract contract.json --baseline "$base" --json
node dist/cli.js components "$repo" --contract contract.json --baseline "$base" --enforce
node dist/cli.js components "$repo" --contract contract.json --baseline "$base" --emit-baseline > "$out/pruned.json"
```

1. 首次建档前核对所有者、契约与完整调查报告。只对可信版本生成初始基线，人工审核后保存。项目身份取仓库根 package.json 的 name，缺失时绑定本地绝对路径。同名项目应隔离基线。校验和只检测内容变化，CI 应从受保护的版本取基线和例外，单独审核对它们的修改。
2. 试运行复核 `unchanged` 存量、`new` 新增、`stale` 消除、`review` 待核实、`gaps` 缺口和 `blocked` 未豁免新增。相同声明逐次配对，行号仅供定位。只将已声明所有者根部位、契约内状态的直接静态越权计入基线。间接选择器、子部位类名、动态样式、条件分支、包装路径和独立实现线索需另查。存量仍计入治理债务。
3. 试运行遇到违规返回 0 并报告 `violations`。启用 `--enforce` 后，存在未豁免新增返回 2。待核实或有扫描缺口报告 `review`，无新增阻断时返回 0。解析失败、超限、基线损坏、项目或契约不匹配返回 1，比较模式使用 `--json` 时返回 `failed`。契约修改后须重新调查消费者并审核新基线。
4. 清理后同时传入 `--baseline` 与 `--emit-baseline`，仅保留仍存在的存量。审核并替换基线后，重新引入的覆盖会被判定为新增。不得重定向覆盖输入文件。首次建档命令会接纳全部当前明确违规，不能用于日常刷新。

例外通过 `--exceptions exceptions.json` 提供。以下为单条例外模板，前三个字段从同一次比较的 `identity.project`、`policy`、`blocked[].fingerprint` 复制。指纹包含组件、调用上下文、部位、状态和声明。每条指纹仅允许一项，按次数核销，UTC 到期时刻起失效。报告的 `exceptions` 记录过期和实际使用次数，`exempt` 保留已豁免新增。

```json
[{
  "project": "<identity.project>",
  "policy": "<policy>",
  "fingerprint": "<blocked[0].fingerprint>",
  "count": 1,
  "reason": "保留现有嵌入页兼容性，关联 UI-123",
  "approvedBy": "组件维护人",
  "reviewWhen": "嵌入页升级后复查",
  "expiresAt": "2027-01-01T00:00:00Z"
}]
```

### O4 隔离迁移与恢复

`components` 的文本摘要、JSON 的 `decisions` 和 HTML 的「迁移建议」提供六类只读建议。建议按调用和声明列出，不能用其数量推算可写入数量。首批执行器仅支持已声明契约下的直接 JSX 调用、静态尺寸和字面量 className 中与当前 CVA 尺寸相同的单个圆角类。条件表达式、包装透传、内联样式、冲突圆角和其他变体分支只作调查。

在 Govern UI 源码仓库运行以下专项验收。参数必须指向可信且已安装 React、Vite、Tailwind 与组件依赖的 irise-web。本测试会使用其本地构建依赖，在临时目录编译副本并用 Chromium 渲染，无需启动 Canvas 或配置模型。

```sh
node scripts/tests/irise-button-rehearsal.mjs /path/to/irise-web
```

测试只在临时副本中对预期的两个删除操作模拟分项授权，故意中断并恢复。终端打印临时目录与批次 ID。该目录含私有源码、副本、日志、截图、`comparison.html` 和 `acceptance.json`，仅在本机保留。系统清理临时目录后不能继续该次演练。

通用入口为 [component-batch.mjs](../scripts/lib/component-batch.mjs)。宿主提供可信的 `capture` 和 `approve` 回调，仓库清单不能指定可执行命令。

1. `createRehearsal(repo, files)` 从明确的文件清单建立临时目录。调用 `componentReport` 调查其 `copy` 子目录，选定调用点 ID、可改文件、契约、场景、保留控件。
2. `previewRehearsal(dir, spec)` 返回指纹、正向差异、阻塞项和无需修改项。`componentBatch("prepare", dir, {spec, fingerprint}, options)` 重新计算预览，取得浏览器授权并绑定全套基线，返回批次 ID。
3. `componentBatch(action, dir, id, options)` 支持 `apply`、`status`、`resume`、`rollback`。写入与回滚均须单独授权。准备完成后首次写入有效期为五分钟。中断后按文件内容对账，冲突停止。复验失败保留证据，恢复只处理仍与批准内容相符的文件。
4. `componentComparison(journal)` 从本地记录生成离线 HTML。逐项核对坐标、计算样式、名称、焦点、点击计数与零容差截图。报告只展示名称是否一致。

## 调查设计系统

在项目内运行 `govern-ui design`。从本仓库直接运行时，可指定目标目录。

```sh
node dist/cli.js design /path/to/project
node dist/cli.js design /path/to/project --scope packages/components --filter primary
node dist/cli.js design /path/to/project --filter 圆角 --json
node dist/cli.js design /path/to/project --spec review.json
node scripts/govern.mjs design /path/to/project --filter Button
```

在 chat 输入 `/design`、`/design disabled` 或 `/design --color-panel`。这些本地查询不调用模型，也不在目标仓库生成文件。匿名对话中的 Agent 可以自行选择 design 工具，工具回传给模型的设计信息限分类、计数和规范状态。文件位置、样式值、变量名和变体名在本地展示。

- 先看范围、目录惯例与规范状态，再按组件、变体、状态、类别、变量名、值或文件筛选。`--filter` 匹配单个子串。标题计数、categories 和 modules 仍是完整调查范围的统计，筛选会收窄明细。终端列表限量展示，完整明细用 `--json`。
- `components` 按 CVA 声明、变体轴和状态列出样式，包括默认选项和静态组合条件。`styles` 包含 CSS 声明、JSX 内联值和可识别的工具类。工具类是源码候选，未套用构建配置推算像素。交互的视觉优先级、对比度及实际生效值仍需结合实景核实。
- `tokens` 保留基础、浅色和深色的绑定、别名路径与来源行。深色未显式声明时标明沿用基础值。局部选择器和响应式条件留在 `locals`。同一模式多值、循环、缺失及复杂表达式进入 `issues`。浅色字符串相同且深色不同的组列在 `independent`，不会据此合并。未归一化等价的不同颜色写法。
- 默认在调查范围根读取可选的 `spec.json`。显式 `--spec` 使用相对该范围的 JSON 路径。普通 V2 规则一律按草案处理。显式提供已有 `governui.batch/1` 时复用批次审核，核对项目、来源版本、规则摘要和适用的框架锁定记录。输入清单自身不计入来源摘要。已核验记录只说明该批次的规则依据，不授权写入。令牌的 `requireDark`、可选 `bindings.light` 和 `bindings.dark` 用于核对静态绑定。每项 revision 独立反映规则与绑定变化。
- 不执行项目配置。主扫描使用现有代码和样式清单，单文件最大 2 MiB，达到 12,000 个文件、64 MiB 或 80,000 条样式事实后停止扩展。单文件最多 5,000 条事实，别名最多 16 层。动态类名、动态内联样式、未支持的预处理器和扫描截断见 `gaps`。未命中不证明项目没有相应设计规则。

## 页面回调和实景清单

`/knowledge` 支持按跨文件调用名和外部状态操作筛选，例如 `/knowledge updateProjectName`。回调可经过 JSX 的 `onXxx` 参数、解构重命名、具名导入和转导出。不同回调绑定分开追踪，每条跨文件链最多 8 层、16 个函数、48 个调用位置。Store 选择器、解构方法、Dispatch 操作均为候选，调用不代表业务写入成功。

路由解析支持常量、对象取值、字符串拼接、模板字符串和模块顶层调用的简单路由工厂。工厂须直接返回含 path 和 Component 或 element 的对象。支持从工作区 packages、apps、configs 的直接子包读取包名和 tsconfig 入口。多份同目录引用配置都命中时，只有一致的别名才会采用。冲突标为 `config-conflict`。不会执行配置、项目函数或加载外部依赖。运行时路由、动态属性和未解析的依赖仍需要复核。

**本地验证**　在匿名 chat 中输入 `/knowledge desk`，复制入口行的页面 ID。在调查范围内准备 JSON 文件，`entry` 填相对于调查范围的入口路径。输入 `/verify-page 页面ID checks.json`，核对清单后输入 `VERIFY`。其他输入取消。使用可重置的本地样例，操作可能改变浏览器里的页面状态。此命令不会启动应用或请求模型，需要已安装 Playwright 和 Chromium。示例假设样例页面已在本机运行。

```json
{
  "entry": "pages/desk.tsx",
  "cases": [
    {
      "id": "editor-save",
      "state": "success",
      "url": "http://127.0.0.1:3000/desk",
      "roleSelector": "#role",
      "role": "Editor",
      "dataSelector": "#data",
      "data": "Ready",
      "steps": [
        { "action": "click", "selector": "#switch" },
        { "action": "click", "selector": "#load" },
        { "action": "click", "selector": "#save" }
      ],
      "selector": "#result",
      "assertVisible": "#result",
      "result": "Saved",
      "property": "color",
      "expected": "rgb(0, 128, 0)",
      "theme": "light",
      "locale": "en-US",
      "viewport": { "width": 640, "height": 480 }
    },
    {
      "id": "no-tour",
      "state": "onboarding",
      "na": true,
      "basis": "样例仅提供读取与保存控件，引导流程由独立入口负责。"
    }
  ]
}
```

- 每次针对一个页面运行完整清单，最多 64 个场景，每个最多 20 步。state 取自 `/knowledge 页面ID` 的七类清单。交互支持 click、rightClick、focus、hover、drag，拖放还需指定目标选择器 to。active 需要 press 为 true。property 支持 color、background-color、border-top-color、fill。
- 各场景使用独立浏览器上下文，仅允许本地 HTTP 页面和同源 GET、HEAD，阻止 WebSocket 和 Service Worker。没有登录态继承，真实写接口不能靠此命令验证。role、data、result 为页面中对应可见元素的精确文本，expected 为浏览器计算值。role 场景要求实际切换，success 和 failure 场景排除操作前已经存在的相同结果。
- 仅在结果、条件、计算样式和截图检查通过后标绿。绿色只证明所列情境，失败路径实测符合预期也可标绿。每个额外情境单独计数。白色需要人工确认不适用依据，与静态命中或其他同状态场景冲突时拒绝。未测试项保留黄或红。
- `/knowledge` 在当前会话显示复现步骤、截图摘要和计算值。新清单替换该页上次结果，源码版本变化后停用，重启后需重新验证。截图原图不写入磁盘。此处不验证 Token 因果关系或后端持久化。

## 本地批次

可从工具目录执行 `node dist/cli.js batch`，从安装包执行 `govern-ui batch`，或让 Skill 调用 `node <skill-dir>/scripts/batch.mjs`。三个入口共用同一实现，均不请求模型。仅在需要浏览器时，另行安装 Playwright 和 Chromium。源码检出可用 `npm ci` 和 `npx playwright install chromium`。独立安装包可将 `GOVERNUI_PLAYWRIGHT` 指向已安装的 Playwright 入口文件绝对路径。可用 `GOVERNUI_CHROME` 选择本机浏览器。

### 从 Token 到清单

```sh
govern-ui batch identity /path/to/project
govern-ui batch draft /path/to/project --color-action
govern-ui batch preview /path/to/project /outside/project/batch.json
govern-ui batch verify /path/to/project /outside/project/batch.json
```

前两条只输出 JSON。需要保存时把草案放在项目外，避免输入文件本身改变源码指纹。每个功能有 34 个待查状态，按真实入口合并或拆分候选。保留项目特有状态。草案在设计意图、证据和授权补齐前不能执行。缺口或被拦截的批次退出码为 2，参数错误或取消为 1。

1. 按页面、模块、功能填写 `page/module/feature`。每个状态提供独立 id、state、condition、reason、文件和行号、该行能定位元素的 anchor、声明 ref 与 UTF-16 零基偏移 offset。调用位置和声明位置可以不同。以原始源码计算偏移，保留换行。缺登录或数据的路径保留原因。确认不适用时改成仅含 id、state、na=true、reason 和 basis 的记录，说明产品依据。
2. 实景记录需要本机 HTTP url、selector、theme、viewport、locale、data、role、variant、design、property、token、expected 和 steps。expected 使用计算后的颜色字符串。支持 color、background-color、border-top-color 和 fill。steps 是按顺序执行的 action、selector 对象，动作支持 click、hover、focus、rightClick。弹窗等状态还需 assertVisible，类名切换主题可加 themeSelector。缺失或重定向保留黄色。实景覆盖率和样式验证结果分开统计。
3. 规范使用 `uitokenforge.spec/2`，project 保留 identity 返回的项目指纹。填写真实来源 origin 和版本 version。可用 previous 检查变更和锁定项。B 导出放入 framework，需确认记录、分类版本、锁定历史以及 spec.frameworkProject、frameworkBaseline 和对应颜色行的 frameworkHash。只接收核验过的颜色子集。哈希采用 JSON.stringify 后计算 SHA-256。人工核对后把 preview 的 analysis.specHash 填入 confirmed。该值用于识别变更。
4. 为每项变更填写 edits。下例将直接使用旧变量的文字迁移到同语义的新变量。每个关联状态都要填写 target、role，并在浅色和深色各有一条可复验路径。Tailwind 只支持静态 JSX className 中相同变体和同类用途的单个词，需在 legacyTokens 映射中填写目标 CSS 变量 token，并把目标类名加入 tailwindAllowedKeys。
5. 按 preview 返回的 analysis.cards 复核影响、角色、状态、主题和反例。用卡片的 scope 作为 decisions 的键。chat 也支持 `/review 清单路径`、`/decide 范围 change|keep|defer 理由`、`/decisions`。相同范围可更正。对话内决定仅存在内存，可将确认过的决定复制到清单。不会作为模型历史外发或自动批准写入。

示意字段如下。偏移和哈希必须来自自己的项目。

```json
{
  "spec": {
    "schema": "uitokenforge.spec/2", "project": "<identity.project>", "version": "1",
    "canonicalTokens": {"--new": {"role": "action", "property": "text"}},
    "legacyTokens": {"--old": {"tier": "T0", "replacement": "--new", "role": "action"}}
  },
  "edits": [{"file": "app.css", "offset": 44, "from": "--old", "to": "--new", "role": "action", "visual": "unchanged"}],
  "decisions": {"<scope>": {"choice": "change", "reason": "两个主题均为保存按钮的普通文字色"}}
}
```

### 执行与恢复

`batch apply`、`batch resume` 和 `batch rollback` 与 preview 使用同一目录和原始清单。每批重新核权。先自行启动可信的本地测试页面。浏览器只允许同源 GET 和 HEAD，请确认测试页面、点击动作和测试数据安全。页面和项目脚本都可能有副作用。工具逐项询问浏览器操作、写入及可选的 npm 脚本。可在清单中列出 `"checks":["type-check","test","build"]`，只在信任项目代码时授权。程序会显示生命周期脚本。只有明确在交互终端输入当次确认码才会继续。单次确认五分钟失效。

用 `batch series 目录 顺序清单.json` 连续执行一组按顺序列出的完整清单。每批都核对前一批的 projectedSource、浏览器基线和终端授权，拒绝重复来源、项目不一致和过期计划。任一批次未通过就停止。回退时按逆序提供各自清单。

写前把文件前后内容、授权范围、截图摘要和计算样式记入 `~/.govern-ui/batches/<project>`。记录含私有源码，权限 0600，保留在本机。只读验证不保存原图。获批执行时保存本机控件截图和[实景对照](#实景对照与差异图)，不向模型发送图片。单批预备记录上限为 1 MiB。验证失败后保留记录供审查。resume 逐文件对账，rollback 仅还原仍与预期相符的文件。出现用户后续编辑、未预期工程输出或版本漂移应重新预览。局部通过以实际核验的状态为限。只有完整覆盖、无未归属或动态缺口且视觉验证通过，矩阵才标记 accepted。

`batch assets` 使用清单的 asset 字段调查 Token 或项目相对路径。`batch delete` 当前只对无脚本静态站点中无引用的内部 `src/icons/*.svg` 开放。要求完整覆盖、独立试删、前后实景一致及再次确认。静态试删临时服务器只监听回环地址，可用 GOVERN_UI_STATIC_PORT 固定端口。备份在用户目录下的 `.govern-icon-*`，复验失败时尝试恢复且不会覆盖新文件。需要构建的应用、共享导出、动态路径和其他资产仅提供调查结论。

`govern-ui config clear` 只清除本机连接配置。删除已保存的会话使用 /forget。系统凭据和回退记录要分别管理，保留仍需要恢复的批次。

## 资产清理与恢复

`asset inspect` 在完整项目范围只读调查一个资产，输出 `governui.asset/1` JSON，不需要模型或 API Key。优先提供项目相对路径，只有一个匹配时也可用文件名或 SVG 短名。

```sh
node dist/cli.js asset inspect "$site" src/icons/obsolete.svg
node dist/cli.js asset inspect /path/to/project --color-action
node dist/cli.js asset inspect /path/to/project .save
node scripts/govern.mjs asset inspect /path/to/project src/components/Button.tsx
```

查看 `findings.evidence` 中的文件、行号和命中类型。文本命中和 `affected` 的反向依赖都是调查线索。直接证据最多展示 500 项。检查 `risks` 及 `blockers`，尤其注意动态路径、公共导出、同名文件、符号链接和未扫描内容。对 dist、build 和 .next 中已有产物做有界静态检查，不执行打包脚本。产物检查最多遍历 1500 个条目、读取 16 MiB 文本，无法读取或截断会保留缺口。

| 建议 | 如何处理 |
|---|---|
| retain | 保留。可能仍有消费者，也可能需要维持公共契约。 |
| investigate | 核实归属或补齐依赖、构建与实景证据。 |
| migrate | 有项目规范中的替代候选。先查看 Token 对比和未归属引用，另行预览迁移。 |
| merge | 内容相同。先明确语义、兼容入口及使用方，命令不会自动合并。 |
| trial | 可申请隔离试删，尚未获得删除许可。 |

仅 `asset inspect` 返回 `plan` 时可申请删除。自动生成清单沿用静态按钮适配器，要求只有一个待验证的引用变量、入口为 index.html、无脚本、浅深主题均有实测用例，目标限 `src/icons/文件名.svg`。需要构建、测试脚本或登录状态的项目停留在调查阶段。已有完整清单仍可使用上面的 batch 入口。

```sh
node dist/cli.js asset delete "$site" src/icons/obsolete.svg --plan "$plan_id"
node dist/cli.js asset status "$site" "$backup_id"
node dist/cli.js asset restore "$site" "$backup_id"
```

- `plan_id` 使用本次调查的完整指纹。依次复核计划、隔离试删及实际删除。终端会在实际删除前展示 `backupId`，成功回执的 `id` 对应同一备份号。使用包含 `.govern-icon-` 前缀的目录名作为 `backup_id`，不要传绝对路径。
- 本机回环服务器只提供检查所需的静态项目文件。试删副本排除指定图标，核对基线、资源请求及页面状态。实际删除前再次检查源码和资源摘要，将原图标和恢复信息保存在用户主目录。复验失败时仅在原路径空缺时自动恢复，出现 `recovery-required` 请先对账。
- `status` 不写入文件。`missing` 表示缺失，可独立授权恢复。`present` 表示内容相同，不再写入。`conflict` 表示原位置已有其他内容，不会覆盖。手动恢复只核对文件内容，不证明页面已重新验收。旧版六位后缀的备份仍可核对项目和原始内容，新版另校验整份记录。
- Skill 将命令前缀换成 `node scripts/govern.mjs`。在完整项目范围的匿名 chat 中用 `/asset inspect 名称`、`/asset delete 名称 --plan 指纹`、`/asset status 备份号` 或 `/asset restore 备份号`，不传项目目录。命令参数和详细回执保留在本地。

## 契约一致性守卫与 Sweep 编译校验

当项目维护了 `uitokenforge.spec/2` 规范、外部机器契约（如 `design-system.json`）或组件库导出入口时，可直接在 CI 中运行只读同步检查（存在漂移或冲突时退出码为 `2`）：

```sh
node scripts/govern.mjs verify-contract /path/to/project --spec spec.json
node scripts/govern.mjs verify-contract /path/to/project --spec spec.json --json
node scripts/govern.mjs sweep verify-cascade /path/to/project/src/Card.tsx --cwd /path/to/project --json
node scripts/govern.mjs sweep gaps /path/to/project --spec spec.json --registry registry.json --json
node scripts/govern.mjs dead-css /path/to/project --scope src/styles --json
```

- `verify-contract` 双向核对 `canonicalTokens` / `primitives` / `scopedDomains` 与 `tokenDefinitionFiles` 源码是否完全一致（零幽灵 Token、零漏登记 Token），校验 `retiredTokens` 与现有定义无交集，并同步校验外部机器契约文件与组件入口实际导出列表。
- `sweep verify-cascade` 对单文件执行 Tailwind 编译级层叠陷阱静态检查；若宿主项目安装了 `tailwindcss`，还会用 PostCSS 实际编译工具类并校验断点与简写/长属性的输出顺序。
- `sweep gaps` 按 `gapId` 列出 `registry.json` 中登记的合规过渡态（`gaps`）及其待回流文件路径，并核对过渡文件是否仍遵守所有红线。
- `dead-css` 静态扫描指定范围内的零引用 CSS 类选择器与孤立 `@keyframes` 候选；若命中模板字符串或字符串拼接动态类名（如 `` `prefix-${x}` ``），会降级标记为 `needs-review`，所有结果均须人工确认后再删除。
- `map` 与 `batch draft` 会在结果中附带 `fragileSourceTests` 预警，标出依赖 `readFileSync` / `?raw` 读取 CSS 并做类名或 Token 正则断言的脆弱测试文件（`fragile-source-test`）。

## DeepSeek Flash

使用已配置的 GOVERN_UI_COMPAT_KEY，或在交互提示中隐藏输入。下列命令在工具目录内执行。官方端点的 deepseek-flash 会关闭思考模式以支持当前多轮工具协议。其他模型与端点的请求不附带该设置。

```sh
export GOVERN_UI_COMPAT_URL=https://api.deepseek.com
export GOVERN_UI_COMPAT_KEY_ENDPOINT=https://api.deepseek.com/chat/completions
export GOVERN_UI_COMPAT_MODEL=deepseek-flash
node dist/cli.js chat --provider compatible --project scripts/tests/fixtures/agent
```
