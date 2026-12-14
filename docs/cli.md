# Govern UI 本地 CLI · P1

需要 Node.js 20+ 和 npm。变更检查还需要 Git。当前提供本地地图、增量检查、OpenAI 连接测试和单个元素的自然语言颜色溯源。Skill 和旧版脚本仍可独立使用。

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

## 测试 OpenAI 连接

在终端运行 `node dist/cli.js connect` 或已安装的 `govern-ui connect`。提供账户可用且支持函数调用的模型 ID，确认发送后输入 API Key。按 Ctrl+C 可取消。未提供命令时，交互终端显示启动引导，非交互环境显示帮助。

- 模型选择顺序为 `--model`、`OPENAI_MODEL`、本地设置、交互输入。凭据按 `OPENAI_API_KEY`、已配置的系统密钥存储、隐藏输入依次读取。不要将 Key 写在命令参数或提交到仓库。
- 连接只向 `https://api.openai.com/v1/responses` 发送鉴权、模型 ID、固定测试消息和一个无参数函数定义。请求可能产生费用。不会上传项目代码、扫描结果或截图，也不会执行模型返回的工具。成功要求模型按指定名称返回一次空参数调用。协议参见 [OpenAI 函数调用指南](https://developers.openai.com/api/docs/guides/function-calling)。
- 当前只接受官方端点。配置了其他 `OPENAI_BASE_URL` 或本地配置端点被更改时，拒绝连接。请求超时为 30 秒，不跟随重定向，不自动重试。
- 默认不保存设置。连接成功后可选择将模型和凭据来源写入 `~/.govern-ui/config.json`。手动输入的 Key 仅在另行选择保存时交给系统密钥存储。存储不可用时只在本次会话使用。删除配置文件不会删除已保存的 Key。需要移除时在系统凭据管理器中删除服务 `govern-ui` 对应的 OpenAI 条目。
- 非交互模式和 `--json` 不提示输入。仅在已配置模型与凭据且同意这次请求时运行 `govern-ui connect --json --allow-network`。标准输出为 JSON，提示写入标准错误。退出码 0 表示探测通过，1 表示参数、配置、权限或连接失败，130 表示用户取消。

## 使用 ask 追踪颜色

在工具仓库完成编译后，用下面的双主题样例试用。需要具备工具调用能力的模型和个人 Key，连接设置见上节。每次调查可能产生多次模型请求及相应费用。

```sh
node dist/cli.js ask "保存按钮的文字颜色来自哪里？" --project scripts/tests/fixtures/agent --at packages/ui/Button.tsx:4
```

使用已安装的命令时，也可以在目标项目根目录运行 `govern-ui ask "packages/ui/Button.tsx:4 文字颜色来自哪里？"`。位置要指向原生元素的 JSX 开始标签。含空格的路径请用带引号的 --at。缺少位置或一行无法唯一定位时，交互模式会追问。单独提供 --at 时，这个位置优先。

1. 程序绑定项目和位置。模型只选择 color、background-color 或 border-color，无法指定其他文件或执行命令。只读取目标 JSX/TSX 与直接导入的 CSS，累计限制为 2 MiB，不跟随符号链接。
2. 授权后发送你的问题、系统指令、工具定义以及后续匿名证据编号和关系。单独指定的位置及读取的源码留在本地。问题中的简单文件行号会被替换，请避免在问题中输入密钥、私有路径及其他敏感内容。
3. 模型按调用 ID 收到结果并选择证据。终端根据本地追踪结果展示位置、声明、主题候选和限制。示例应显示 .button.primary 优先于 .button，--color-action 有 :root 和 .dark 两个绑定。没有执行浏览器视觉验证。
4. 每次任务最多请求模型 4 次，授权后限时 60 秒，单次网络请求限时 30 秒。重复调用、未注册工具或参数越权会停止。模型的证据编号无效时回退到本地结果。

指定 --json 时使用非交互模式，需要 --allow-network 及预配置的模型和凭据。governui.ask/1 的 static 表示静态匹配，退出码 0。partial、needs-location 和 unsupported 退出码为 2，分别表示证据不全、需要位置和当前工具不支持该任务。输入、连接或工具调用失败返回 1，用户取消返回 130。只想在本地查已知位置时，可直接使用 [plan trace](plan.md)，无需模型。

## 验证

`npm run check` 和 `npm test` 自动编译 TypeScript。测试使用模拟响应，不需要真实 Key。`npm run test:package` 在临时目录打包、安装生产依赖并验证新旧入口、模拟模型的两轮 ask 和 Git 项目快照，依赖安装可能访问 npm 仓库。依赖已缓存时可加 `npm_config_offline=true`。

## 只读调查与连续提问

使用 `govern-ui chat --project <目录>` 开始会话，输入 /reset 清空上下文或 /exit 退出。模型仅获得最近三轮问题与工具状态，仍需避免在问题中输入私有信息。一次性查询可用 `govern-ui ask "检查本次改动" --project <目录> --json --allow-network`。授权覆盖当前调查或当前对话。无进展时停止，模型服务错误最多重试一次。单次问题预算为 16000 个 Token，会话为 48000 个，按每次响应后的实际用量或估算值检查，不能作为硬性金额上限。

宿主固定 --scope、--base、--staged、--recon 和 --spec 等参数。项目发现、地图、Git 增量、元素调查及 Sweep 仅向模型回传计数。recon 需要相对项目路径的元素范围文件，Sweep 需要 --spec 和 --confirmed-spec 表明本轮使用已核验的规范。缺少输入时返回 blocked。原始证据仅在本地展示，每个调查最多展示 50 条。指定 --at 时仅开放颜色追踪。

## 可选会话与服务商

chat 默认只在内存运行。--remember 或 /save 将最近三轮问题与任务摘要保存到用户目录 ~/.govern-ui/projects。/history 查看，/undo 撤回末轮后可重新提问，/forget 清空并移除保存的会话。--resume 仅读取当前工作树和端点的记录，源文件发生变化时需要重新调查。恢复不意味着批准写入。请勿在对话中粘贴密钥。

connect、ask 和 chat 支持 --provider anthropic（ANTHROPIC_API_KEY、ANTHROPIC_MODEL）或 --provider compatible（GOVERN_UI_COMPAT_URL 为 HTTPS 基址，GOVERN_UI_COMPAT_MODEL 为模型 ID）。兼容服务可以交互输入 Key，环境变量 GOVERN_UI_COMPAT_KEY 还须将 GOVERN_UI_COMPAT_KEY_ENDPOINT 设为基址加 /chat/completions 的完整地址。OpenAI 设置和凭据不会被这些服务继承。其他端点目前不保存密钥。模型用量以输入输出 Token 为准，不推断服务商实际账单。
