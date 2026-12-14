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

使用 `govern-ui chat --project <目录>` 开始会话，输入 /reset 清空上下文或 /exit 退出。模型可获得首轮、最近三轮、相关问题和最近一次颜色调查的状态，仍需避免在问题中输入私有信息。一次性查询可用 `govern-ui ask "检查本次改动" --project <目录> --json --allow-network`。授权覆盖当前调查或当前对话。无进展时停止，模型服务错误最多重试一次。单次问题预算默认为 16000 个 Token，可用 --max-tokens 调整，会话为 48000 个，按每次响应后的实际用量或估算值检查，不能作为硬性金额上限。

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
- `/knowledge` 查看本地页面地图。`/knowledge Settings` 按入口、实现路径、路由或组件名筛选，查看直接组件及弹窗、右键、权限候选位置。上述本地命令不请求模型。
- `/pause` 保存普通会话并退出。下次用相同 chat 参数加 `--resume`。如需再次保存进度，用 `/pause`、`/save` 或 `--remember`。源码调查需先 `/revoke`。
- 进度字段仅保存入口总数和已展开页面的版本摘要。恢复时从本地重新建立地图，按入口、路由注册和已解析的传递依赖核对版本。未解析的动态依赖仍需人工或实景核对。普通会话中的提问仍会按上文规则保存。

connect、ask 和 chat 支持 --provider anthropic（ANTHROPIC_API_KEY、ANTHROPIC_MODEL）或 --provider compatible（GOVERN_UI_COMPAT_URL 为 HTTPS 基址，GOVERN_UI_COMPAT_MODEL 为模型 ID）。兼容服务可以交互输入 Key，环境变量 GOVERN_UI_COMPAT_KEY 还须将 GOVERN_UI_COMPAT_KEY_ENDPOINT 设为基址加 /chat/completions 的完整地址。OpenAI 设置和凭据不会被这些服务继承。其他端点目前不保存密钥。模型用量以输入输出 Token 为准，不推断服务商实际账单。

在 chat 使用 /usage 查看会话输入、输出、估算用量。ask --json 返回单轮 usage。可选填 GOVERN_UI_INPUT_USD_PER_MILLION 和 GOVERN_UI_OUTPUT_USD_PER_MILLION，单位为美元每百万 Token。缺任一单价或用量不完整时 usdEstimate 为 null。估算不含工具费用、缓存差价或失败请求。

设置两项单价后，可用 --max-usd 设定累计估算费用阈值。缺少单价、用量不明或已达到阈值时不再请求下一轮。已经发出的请求仍可能超过估算阈值。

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

写前把文件前后内容、授权范围、截图摘要和计算样式记入 `~/.govern-ui/batches/<project>`。记录含私有源码，权限 0600，保留在本机。截图只在内存比较，不保存图片或外发。单批预备记录上限为 1 MiB。验证失败后保留记录供审查。resume 逐文件对账，rollback 仅还原仍与预期相符的文件。出现用户后续编辑、未预期工程输出或版本漂移应重新预览。局部通过以实际核验的状态为限。只有完整覆盖、无未归属或动态缺口且视觉验证通过，矩阵才标记 accepted。

`batch assets` 使用清单的 asset 字段调查 Token 或项目相对路径。`batch delete` 当前只对无脚本静态站点中无引用的内部 `src/icons/*.svg` 开放。要求完整覆盖、独立试删、前后实景一致及再次确认。静态试删临时服务器只监听回环地址，可用 GOVERN_UI_STATIC_PORT 固定端口。备份在用户目录下的 `.govern-icon-*`，复验失败时尝试恢复且不会覆盖新文件。需要构建的应用、共享导出、动态路径和其他资产仅提供调查结论。

`govern-ui config clear` 只清除本机连接配置。删除已保存的会话使用 /forget。系统凭据和回退记录要分别管理，保留仍需要恢复的批次。

## DeepSeek Flash

使用已配置的 GOVERN_UI_COMPAT_KEY，或在交互提示中隐藏输入。下列命令在工具目录内执行。官方端点的 deepseek-flash 会关闭思考模式以支持当前多轮工具协议。其他模型与端点的请求不附带该设置。

```sh
export GOVERN_UI_COMPAT_URL=https://api.deepseek.com
export GOVERN_UI_COMPAT_KEY_ENDPOINT=https://api.deepseek.com/chat/completions
export GOVERN_UI_COMPAT_MODEL=deepseek-flash
node dist/cli.js chat --provider compatible --project scripts/tests/fixtures/agent
```
