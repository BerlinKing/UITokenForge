# O5.2 · Button 标准与场景边界

2026-12-15 · 已确认三项方向（C / A / B）。最新圆角决定取代此前的内容胶囊白名单。共享组件及测试已在本地实现，见[组件验收](agent-acceptance.md#o52-共享-button-组件验收)。[Dashboard 首批迁移](agent-acceptance.md#o53-dashboard-首批迁移)已完成本地验证，[O5.4 其余消费者迁移](agent-acceptance.md#o54-其余消费者迁移)已完成本地复扫，尚未完成全项目签收。基线为 irise-web `74b10da0c`。三个案例使用真实共享组件、项目 Tailwind 预设与主题，保留相关 slot，使用示例文案和媒体背景。未加载业务页面、全局选择器与登录数据。

## 核心约束

同一组公开参数、主题、断点、根字号和状态，只能得到一套 Button 内部样式。唯一所有者为 `packages/components/src/components/Button.tsx`。颜色、字体、尺寸等基础值从共享语义 token 引用。Card、Dialog 和业务页面可以选择公开参数，不能再通过 slot、选择器、内联样式或覆盖变量改写内部样式。

| 维度 | 公开能力 | 边界 |
| --- | --- | --- |
| 视觉语义 | `variant` 选择主操作、次操作、弱操作、危险操作等 | 每个值定义完整状态，禁止页面指定色值或拼 hover 类 |
| 几何 | `size` 选择文字或图标规格 | 高度、内边距、字阶、间距、圆角、断点规则一起定义。组件按规格和场景确定 rectangle 或 circle，不开放任意半径 |
| 所处位置 | `placement` 选择卡片、选择器、详情或工具区的预设 | Button 维护操作区的尺寸、状态和断点规则，父容器保留布局与显隐 |
| 布局 | `fullWidth` 及外层容器定位、排列、可用宽度 | 建议宽度与高度解耦。现有 atomic md 铺满时增高至 40px，迁移前单列核对 |
| 内容和行为 | 文案、图标、无障碍名称、事件、禁用、加载、原生按钮属性 | 保留键盘行为。页面不能定义按下、焦点、禁用和加载的视觉 |
| 兼容 | 暂留旧参数和入口，逐项标记映射 | 目标移除调用方的 `atomic` 开关。禁用、字重、字族等差异分别验证，禁止统一翻转开关 |

## 01 · Button 仅有两种轮廓

| 形状 | 使用边界 |
| --- | --- |
| `rectangle` 圆角矩形 | 默认。覆盖文字按钮、常规图标操作、输入框工具按钮和全部订阅操作。圆角值由组件规格统一定义 |
| `circle` 圆形 | 仅限等宽高的独立图标快捷操作，如输入框发送、素材卡快捷添加、技能卡快捷添加。保留无障碍名称和热区 |

取消通用胶囊 Button。加号、添加文案、图标尺寸、浮动定位均不能单独触发圆形。轮廓不随主题、屏宽、悬停、按下、选中、加载和禁用变化。形状分类用于组件内部约束，不表示业务侧可以自由传入形状。

只有独立快捷操作在 `size="icon"`、`iconMini`、`iconSm` 下可用 `iconAction="add"` 或 `iconAction="send"` 选择圆形，铺满宽度时回到矩形。输入框工具区用 `canvasUtilityIcon`，不接入 iconAction。默认矩形按规格使用 4、6、8px，纯文本链接无外框。旧 mediaPill、canvasPill 保留尺寸兼容。atomic 暂留给字族、字重和旧配色路径。

### [35 处候选的目标形状](button-radius-review.csv)

按调用点计，33 处统一圆角矩形，1 处允许圆形，1 处按操作拆分。以下编号来自 CSV，与后文八处对照页的编号独立。

- **输入框 24、27、28**　添加文件、展开添加菜单、聊天面板添加文件全部用矩形，与同排灵感库、Figma、技能配置一致。发送是独立圆形例外（`CommonChatInput.tsx:2393`、共享 `Input.tsx:66`），不计入 35 处。验收覆盖展开和折叠布局，保留现有视觉并将 `apps/canvas/src/index.css:1744–1761` 的 8px 覆盖收回组件。仅删除调用方 rounded-full 仍可能回退到 canvasUtilityIcon 的圆形默认值。
- **订阅 33、34**　积分包购买、联系销售及其他订阅操作一律用矩形。核对 floating 与两套局部样式。另有 `TeamsBusinessCard.tsx:239` 的原生团队方案入口，位于 35 处之外，同样遵循矩形规则。非交互徽标不属于 Button。
- **素材卡 21**　从卡片添加素材到聊天允许圆形。与输入框工具区的添加文件区分。
- **技能卡 16**　快捷添加及其已选反馈可圆形，删除模式是另一操作，使用矩形。带文字的添加技能（17）与管理（18）均用矩形。

**当前组件实现**　原 8 个 pill 调用使用 compact，沿用 8px 圆角、32px 高度和 12px 字号，媒体卡窄屏字号为 11px。普通 sm 保留 6px 圆角。输入框工具与模型触发器使用 composerTool 和 modelTrigger，均为 8px 圆角。普通操作、文字与图标组合、订阅的月付与年付切换均不得使用胶囊。Button 在合并普通工具类后设置圆角。禁止调用方通过 rounded-*、内联样式、条件选择器或全局 CSS 改写。

O5.4 已移除 pill、mediaPill、canvasPill 和 floating。40px 文字操作可使用 action。旧名称仅用于追溯历史清单。独立卡片添加使用 iconAction="add"，输入框添加文件、添加菜单和聊天面板添加文件不得使用该豁免。

### 复核决定 · compact、Export 与 Artist

- 全局 `compact` 单行高度 32px、字号 12px、圆角 8px，左右内边距各 12px。共享定义已在本地更新。既有媒体卡窄屏字号规则保留。
- 新版画布顶栏 Export 已在本地迁移到 `primary + compact`。顶栏沿用 112px 的布局宽度，空间不足时沿用 32×32px 的 `canvasTopbarIcon`。两个分支均由 Button 控制圆角。加载中的长文字在按钮内省略显示。
- 以下 Artist 与 Suggestion 决策待实施。
- Artist 普通操作使用 `compact`。查看积分、购买积分包、升级 Pro 使用标准 `compact`，保留铺满和必要的换行，不保留 34px 高度及 13px 字号。
- 推荐用户输入完整句子的操作归独立 `Suggestion` 组件，支持多行及左对齐。按推荐输入的用途判断，确认、取消等仍为 Button。

### 八处调用目标（对照页局部编号）

编号与对照页一致。路径相对 `apps/canvas/src/components/`。8 处均为 8px，未找到入口的分支也遵守标准，单独记录验收状态。

| 编号 | 来源 | 核对到的行为 | 目标与范围 |
| --- | --- | --- | --- |
| 01 | `dashboard/DashboardHeroSkillsRow.tsx:592` | 标准技能详情 Use Skill，调用 onUse 并关闭，已用态禁用 | 改 8px，包括 Using |
| 02 | `dashboard/DashboardHeroSkillsRow.tsx:724` | 自定义技能详情 Use Skill，调用 onUse 并关闭 | 改 8px |
| 03 | `inspiration/PurchasedProjectsDialog.tsx:102` | 已购作品的独立 Remix，调用 onRemix(work) | 改 8px，未找到生产调用入口 |
| 04 | `dashboard/DashboardMastermindShowcase.tsx:299` | Team 选择器传 picker，候选与已选用不同 variant | 保留 8px，将外部覆盖收回组件。非 picker 默认分支也改 8px，未找到实际调用 |
| 05 | `dashboard/DashboardTeamSkillConfigModal.tsx:1294` | 技能库添加，通过登录检查后打开上传弹窗 | 工具组，胶囊改 8px |
| 06 | `dashboard/DashboardTeamSkillConfigModal.tsx:1308` | 管理我的技能，进入删除模式 | 与 05 同组，胶囊改 8px |
| 07 | `dashboard/DashboardMastermindShowcase.tsx:587` | 查看全部，调用 onCustomizeSkills | 配置入口，改 8px，待实景验证。Ghost 需看悬停与按下 |
| 08 | `dashboard/DashboardMastermindShowcase.tsx:655` | 铺满的技能设置，同一回调 | 配置入口，改 8px，待实景验证，保留铺满 |

**调用链核对**

- 01、02 由 `all-skills/AllSkillsPage.tsx:52–84,181–190` 经技能列表接入，结果写入 Dashboard 创作草稿。01 另有 Team 内只读预览，固定 isUsing。
- 04 的 `contributions/pages/project/components/TeamWorkspacePickerDialog.tsx:219`（相对 src）显式传 picker，Dashboard 普通选择器和全部 Team 入口都复用它。不能把普通卡片默认分支当成可见实例。
- 05、06 仅在我的技能非空且未进入删除模式时成组展示。空态添加、删除态取消均另行处理。
- 07、08 同时要求 onCustomizeSkills 存在且 showcase 为假。DashboardPage.tsx:2370、2391 使用 focused，导致 showcase 为真。EditorPageMain.tsx:3798 直接打开配置且未传回调。现有静态调用未发现可见路径，不能据此删除代码。

**隔离核对**　基于真实 Button 和 Tailwind 预设，用示例文案固定几何条件，在内存中替换共享组件的 pill 规格为 compact 并移除选择器的外部圆角覆盖，比较现状与新标准。Chromium 在 920、375 两种宽度和浅深主题下，切换 01 已用和 04 已选，检查 16 个样本的高度、圆角、禁用状态和横向溢出。结果通过。该对照不证明页面实际可见、业务回调执行或生产样式已经迁移。

### 防止其他入口继续生成胶囊

基线 345 处共享 Button 调用中，按 JSX 直接属性筛得 35 处候选（去重）。包括上述 8 处、1 处 filterChip、2 处 floating 和 25 处含全圆角字样的 className，其中 1 处重叠。候选含图标和条件类，不等于 35 处违规。扫描未覆盖所有间接 slot、全局 CSS、原生按钮和尺寸默认值。

- 订阅购买、联系销售及原生团队入口已迁移。优惠标签仍为非交互徽标。
- DashboardTeamSkillConfigModal 的 filterChip 属于 Button，保留筛选语义，实测圆角 8px。
- InspireDialog 的预览操作已改为 mediaAction 与 compact，局部类只保留定位。独立加号另行判断。

## 02 · 普通文字按钮固定尺寸（A）

根字号变化不触发按钮同步缩放。以 `dashboard/AccountSettingsDialog.tsx:533–545` 的 md 为基准，根字号 16px 和 20px 下均高 36px、字号 14px、水平内边距 20px、圆角 8px。使用共享固定尺寸 token。保留浏览器缩放、窄屏断点和长文案适配。不能用统一翻转 atomic 实现。其他规格逐项验证，工具栏及纯图标按钮另核。

## 03 · Ghost 统一悬停和按下反馈（B）

`ghost` 与 `canvasGhost` 在同一状态使用同一组共享 Secondary token。悬停用 `--color-action-secondary-surface-hover`，按下用 `--color-action-secondary-surface-pressed`，同时命中时按下优先。禁用和加载不触发可用态反馈。保留键盘焦点。其他 variant 不统一套用 Ghost 颜色。

`DashboardMastermindShowcase.tsx:720–730` 与共享 `Dialog.tsx:291–292` 的关闭按钮保留默认玻璃底。原隔离样本为圆形，关闭操作未获圆形豁免，后续按图标规格核对矩形圆角。隔离样本由原先两态相同的 4% 覆盖改为浅色黑色 7% → 10%、深色白色 12% → 16%。百分比仅用于比对，禁止硬编码。媒体对比度与移动端 40px 热区仍需实景验证。

## 签收条件

1. 按上表复核 01、02、04、05、06 的页面表现，03、07、08 保留未触达标记。对 O5.1 的 19 个 variant、30 个 size 逐项建立映射，未判定的保留兼容。测量相同不能单独证明语义等价。
2. 组件测试覆盖每个获批组合的浅色和深色、根字号 16/20、375/920 及实际断点两侧，检查默认、悬停、按下、键盘焦点、禁用、加载。核对长文案、纯图标、铺满、减少动画、Enter/Space、加载和禁用不触发。对照旧路径，差异须能对应到获批项。
3. 组件能力和回归测试已补齐，旧测试已改为验证组件圆角优先。消费者迁移按 O4 预览逐项核对写入范围和恢复方案。O5.3 和 O5.4 的实景覆盖见验收记录。未触达项保留未知。
