# BrowserPaw 通用规则与判定机制审计

审计日期为 2026-11-28。基线为 `main` 的 `86ce9c4` 加当时工作树中 32 个已有修改。行号取自该工作树。

BrowserPaw 通过 Skill 和 CLI 驱动用户日常使用的 Chrome，由 Native Host 管理请求、任务和回执，MV3 扩展观察页面并执行操作。本轮按单用户、多标签、多 frame、可能并发运行多个 Agent 的负载审查。

本次扫描追踪了 CLI → Native → 扩展 → 页面，以及 Recipe、插件、安装、构建和发布链路。关键词初筛命中 267 份入口、实现、配置或资源文件，其中包含插件镜像。扫描词覆盖固定阈值、时间窗、截断、权重、正则、选择器、默认路由和降级分支。高风险分支核对了调用者及回执。内置站点 Recipe 按各自公开的站点契约审查。归档历史、生成产物、依赖和二进制资产未逐文件复核。

优先级按后果排序。**P1** 表示可能操作错对象、错误确认操作或使部署状态不可信。**P2** 表示代表性页面或支持场景可能漏报、误报或丢失可用数据。**P3** 表示回执、诊断或维护机制存在明确缺口。除标为“本地复核”的条目外，边界场景来自源码推导，需用隔离页面补实测。

## 遮挡改造复核

`planScrollToReveal` 已移除旧的边沿容差与栏宽资格判断，使用候选滚动祖先、裁切区域与当前页面的命中测试生成滚动预测。另一路 `getStickyOcclusionMargins` 仍含 **15px、0.4、20px、160px**，并由定位和滚动调用。新求解器本身仍有类名排除、透明度门槛、中心列采样与固定步数限制。“精确求解”在动态布局里的可验证含义应是获得候选位置，滚动后再测目标是否真的可达。相关证据见 1–3。 [求解器](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L74) · [旧边距辅助函数](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L871)

## 浏览器观察、定位与操作

### 1. 定位和滚动仍使用旧版贴边规则 · P1

- `getStickyOcclusionMargins` 用标签或 class 名筛选 fixed/sticky 元素，宽度至少 40% 视口、高度 20px 到 40%、边缘距离最多 15px、返回值最多 160px。定位路径还会额外给上下边缘留出 80px 基础空间，上界为视口高度的 35%。一个位于顶部 75px、实际可点击的控件会进入不必要的滚动分支。对虚拟列表，这次滚动可能使已定位的节点重新挂载。距底 48px 的真实挡板仍不会出现在这条边距路径的判断中。 [边距规则](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L871) · [动作点](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2338) · [定位滚动](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2496) · [智能滚动调用](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L413) · [高亮定位](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/highlights.ts#L65)
- 让定位和滚动共用实际裁切、目标命中与滚动祖先证据。回归无遮盖的边缘控件、带任意留边的浮层、固定大面板与虚拟列表，断言可达控件无需移动。

### 2. 遮挡检测把采样结果当作全覆盖或安全坐标 · P1

- 可视矩形只检查 15%、50%、85% 的 3×3 网格。9 个点全挡就判完全遮挡，本地样例中 100px 宽的按钮在 95% 处可命中，标准 `observe` 仍将它跳过。外部元素透明度低于 0.35 且未命中 overlay 选择器时，它占住鼠标命中点也可能被算成安全点。命中为空或采样失败也没有独立的未知状态。 [网格与指针分类](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L1595) · [决定是否保留控件](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L1932)
- 把可见性、指针可达性和探测完整度分开。安全点击点应以目标、后代或关联 label 的实际命中证明。通过真实裁切边界和遮挡边界细分搜索，预算耗尽时保留控件及未知状态。

### 3. 滚动揭露求解仍会以类名和单轴近似提前终止 · P2

- 浮层命中任何 `[class*="overlay"]`、`[class*="mask"]` 等关键字就可能先被排除。本地用同一工具栏复核，原结果为 `down`，只增加 `floating-overlay` 类名就变为无计划。对 sticky 祖先的有无位移也被压成布尔值，未跨当前模式、开始吸附和结束吸附的分段点验证。 [选择器与提前拒绝](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L12) · [位移判断](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L699) · [模态判定](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L869)
- 只沿控件中心列找位置，每个方向最多跳 24 次，并用目标有效高度的 3 倍区分搜索位置是否宽裕。较宽控件的侧边可用、中心列全被覆盖时容易无解。层叠检查还会把命中栈中位于目标之后的随动兄弟算作障碍，本地模拟命中栈已复核。搜索计算用当前布局和预估位移，页面滚动吸附、回流或 sticky 状态改变后需要重新命中。 [中心列及祖先检验](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L97) · [探测循环](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L293) · [方向排序](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L438) · [命中栈](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/occlusion-scroll.ts#L599) · [执行滚动](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2601)
- 仅凭可验证的 top-layer 或真实交互阻断限制搜索。将搜索区、滚动容器和坐标显式写进预测，滚动后复测控件与命中目标。回归偏心开口、吸附切换、后景层和预算耗尽。

### 4. 模态作用域由标记、文本、面积和整数权重决定 · P1

- 候选的背景面积、类名和语义决定某些浮层是否进入排序。随后将 top-layer、确认文本、ARIA、局部 z-index 和 DOM 顺序累加，最后把胜者当焦点约束。不同堆叠上下文的局部 z-index 不能直接比较。独立样例中，评分挑中了 z-index 较低但包含 `Confirm` 的对话框，并把一个覆盖约 74% 视口高度的普通 `.overlay-shell` 当作模态。 [候选资格与评分](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/modal-scope.ts#L178) · [作用域结果](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/modal-scope.ts#L707)
- 先判断实际 top-layer、焦点归属、inert 和空间命中。重叠的嵌套堆叠上下文无法建立顺序时回传多个候选及不确定状态。验收时改变 class 和可翻译文案，实际遮挡关系相同时作用域应保持一致。

### 5. 自动关闭把视觉线索和词表当作操作授权 · P1

- `dismiss` 依赖 class/id 中的 banner、模态关键词、z-index、40×40 尺寸、80px 角位置及中英文按钮词挑选动作。本地模拟布局和命中时，普通行内 `class="banner"` 区域中的 `Cancel` 被自动点击了一次。另一类错误是实际挡住页面但没有约定类名的浮层未进入候选。关闭后核验消失只能说明候选发生变化。 [候选根](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dismiss-overlays.ts#L170) · [动作排名](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dismiss-overlays.ts#L245) · [命中执行](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dismiss-overlays.ts#L428)
- 先证实容器是打开的独立浮层，自动操作只使用有明确关闭关联的控件。文本和样式可提示候选。回归同名行内取消按钮、多个叠层、局部浮层及不同语言的显式关闭按钮。

### 6. 下拉和补全按全页首个列表与固定时间做决策 · P1

- `select TARGET` 在任务层归入只读，实际读取可触发页面动作。选项读取用约 80/60ms 固定等待和全局 portal 候选，并存在先发合成 `click` 再调用 `.click()` 的路径。本地样例中触发器被点两次，切换型下拉最终关闭，结果返回一个隐藏的无关列表。选项状态用 `selected|active|checked` 子串还可把 `inactive` 和 `unchecked` 当成已选。补全提交同样用 80ms、全局角色/类名和首个匹配项，点击后有直接返回 `committed` 的路径。 [选项读取与触发](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/dropdown-options.ts#L74) · [补全候选及提交](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/input-commitment.ts#L295) · [回执](../../../app/chrome-extension/entrypoints/background/tools/browser/fill-core.ts#L602) · [任务只读集合](../../../app/native-server/src/browser-tasks.ts#L70)
- 用 `aria-controls`、`aria-owns`、trigger 对应的打开状态或实际选项变化把选项绑定到控件。每次只发一个用户动作，并独立验证最终值或选中态。覆盖输入后延迟挂载、多列表并存和同名选项。

### 7. 智能滚动以尺寸过滤、类名和固定安全带选择容器 · P2

- 不同分支用 5/10/15px 滚程、固定宽度倾向和类名权重淘汰容器。轮询点按距边 80px 的安全带计算，本地样例中剩余 8px 的真实滚程被拒绝，位于 y=0..60 的滚区获得 y=81 的轮询点。原容器重绘丢失后，DOM fallback 可能落回滚动窗口。 [容器判断](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L71) · [候选评分](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L276) · [轮询点选择](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L413) · [降级](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/smart-scroll.ts#L545)
- `scroll --until` 的 CLI 和执行层接受范围不同，执行层把最多步数压到 30，并把步距夹在 50 至 3,000px，默认 800px。CLI 只转发 CSS 容器，引用或其他方向可能丢失，实际查找还按整页进行。短视口虚拟列表可被跨过，容器外同名元素也可被当成命中。 [CLI 特殊分支](../../../app/native-server/src/commands-page.ts#L291) · [执行参数](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/scroll-until-found.ts#L31) · [候选查找与推进](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/scroll-until-found.ts#L99)
- 候选从观察目标或调用者选中的容器出发，用 CSS overflow 与真实可滚量验证。输入前证明坐标落在预期容器，输入后比较该容器的实际滚动差。容器丢失时回传状态，避免静默滚动其他对象。

### 8. 输入回执用统一归一化和时钟判断成功 · P1

- 本地已复核通用比较会删掉空格、括号、点和连字符后允许相等，可能将实际 `AB12` 与请求 `AB-12`、实际 `5` 与请求 `-5` 判成填入成功。复选框的 DOM 路径把 `False` 等未规范化的非空值当真。单选下拉对重复值或重复标签有取第一项的路径。 [文本校验](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/input-commitment.ts#L748) · [复选框与选项](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/inpage-interactions.ts#L1350)
- 当 CDP 确定不可用时，DOM 富文本路径用合成 Enter 事件表达每个换行。即使调用未请求 Enter，页面也可能在输入完成前触发自己的回车处理。已有测试将这组事件写进预期。 [降级入口](../../../app/chrome-extension/entrypoints/background/tools/browser/fill-core.ts#L1220) · [段落输入](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/inpage-interactions.ts#L1468) · [既有测试](../../../app/chrome-extension/tests/priority-scroll-multiline-media.test.ts#L197)
- 稳定性等待用全页变化和两帧估计，部分采样失败路径也可返回 `settled`。自动补全可被无关 option 唤醒。滚动到边缘用十亿像素模拟，部分分支把请求值作为 `scrolledPixels`，目标已在边缘且位移为零时也可能报告已滚。 [稳定性等待](../../../app/chrome-extension/utils/action-watchdog.ts#L157) · [边缘命令](../../../app/native-server/src/command-dispatch.ts#L362) · [滚动回执](../../../app/chrome-extension/entrypoints/background/tools/browser/smart-scroll.ts#L303)
- 值校验按控件语义执行，只有目标提供明确的格式规则才做对应归一化。文本中的换行使用文本插入。把“已发送”“观测到目标变化”“等待超时”分开，回归复选布尔值、重复选项、带负号的值和无位移滚动。

### 9. 截图身份取全局代理指标，长图预算未进入最终回执 · P1 / P2

- DOM mutation 和视口、顶层滚动等指标可以发现部分过期截图。CSS transform 动画或内层滚动可改变目标在截图上的实际命中，同时这些指标保持不变。反过来，无关文字更新也可能使稳定区域的坐标全部失效。 [截图版本观察](../../../app/chrome-extension/utils/screenshot-validity.ts#L189) · [动作验证](../../../app/chrome-extension/utils/screenshot-validity.ts#L435)
- 50 块和 50,000px 是合理的采样预算。拼接触顶目前有日志和实际尺寸，最终结果没有明确的截断原因或剩余范围。拼接还按整页宽度分配画布，却将横坐标固定为 0，只纵向取片。1200px 内容宽度配 900px 视口时，右侧可能成为未捕获的空白。 [长图上限](../../../app/chrome-extension/entrypoints/background/tools/browser/screenshot.ts#L117) · [达到预算](../../../app/chrome-extension/entrypoints/background/tools/browser/screenshot.ts#L2045) · [拼接结果](../../../app/chrome-extension/entrypoints/background/tools/browser/screenshot.ts#L2118)
- 保留文档身份及 captureId 约束，再按相关 frame、滚动容器和实际点击点补充校验。有目标证据时校验证据，缺少证据时用明确的未知状态。长图回执报告捕获范围和停止原因。回归 CSS 位移、内层滚动、无关 DOM 变化及长文档。

### 10. 压缩观察用标签、词表和小样本替代页面语义 · P2

- 标题靠序号、标签和文案识别任务问题，进度也有文本模式。独立样例里，普通公司首个 H1 被归到当前问题，日期 `11/27` 被提取为进度。应优先使用表单/分组关联及原生 `progress` 或对应 ARIA，文字匹配只应提供低置信线索。 [标题与进度](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/perceptive-signature.ts#L65) · [感知回执](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/perceptive-signature.ts#L360)
- 快照的去噪规则会消除看似时钟的片段，类别判断与文本变化相互影响。本地样例中，日程从 `12:30` 改到 `13:30`，以及键盘快捷键动作文本改动，增量都以未变化处理。应把原始变化作为事实，通用去噪作为单独展示选项，不覆盖原始变化。 [文本和属性签名](../../../app/chrome-extension/utils/snapshot-cache-manager.ts#L102) · [增量处理](../../../app/chrome-extension/utils/snapshot-cache-manager.ts#L384)
- 常见广告类名直接剪枝，节点 id/class 和 cursor 参与推断交互，重复行可按 tag、前两个类名及统一化测试 ID 折叠。隔离样例中 `.advertisement` 裹住的正常控件被去掉，卡片里有效的 `role=switch` 只剩合并到主链接上的文字，原动作引用消失。让压缩只折叠展示信息，其他独立动作保留可发现途径。 [广告过滤](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L1756) · [卡片合并](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L948) · [重复结构采样](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/page-sampling.ts#L141)
- 定位器用短小的角色名单，原生 `select[multiple]` 会归为 combobox，而 `input[type=range]` 的 slider 角色不在名单。fast snapshot 和滚动查找各维护另一个角色推断表。应共用原生语义规则，覆盖多选列表、滑块和开关。 [标准定位器](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/locators.ts#L198) · [快速观察](../../../app/chrome-extension/entrypoints/background/tools/browser/fast-snapshot.ts#L358) · [滚动查找](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/scroll-until-found.ts#L57)
- 将不同 frame 的 DOM 元素和一组 CDP AX 结果以小写 CSS ID 或唯一文本关联，重复命名时缺少对应 frame 和后端节点身份。正文提取倾向首个超过 200 字符的 article/main，并删除 form/header/aside。一篇先出现的侧栏文章可遮住主正文，表单说明也可被剪掉。应按 frame 与节点身份合并，正文优先调用者 scope 和主内容语义，裁剪要可见。 [AX 合并](../../../app/chrome-extension/entrypoints/background/tools/browser/read-dom.ts#L651) · [正文提取](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/semantic-markdown.ts#L39)
- 本地的 `<button>Continue<span hidden>Delete</span></button>` 会让 `text:Delete` 命中实际显示 Continue 的按钮。文字定位应使用可见文本，另提供明确的可访问名称模式。select 选项预算已有行内省略标记，分页在后面还有索引项时可丢掉它，应让省略范围随控件或结构化结果返回。 [文字定位](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer/locators.ts#L638) · [选项省略标记](../../../app/chrome-extension/entrypoints/background/tools/browser/dom-indexer.ts#L2202) · [分页渲染](../../../app/chrome-extension/entrypoints/background/tools/browser/read-dom.ts#L893)

- 旧可访问性树仍保留 30 层深度和独立的行、引用预算，结果未标出截断。全仓搜索暂未发现树生成消息的生产发送者，脚本仍用于键盘和交互。确认兼容调用面后再合并语义或退役树分支。 [旧树预算](../../../app/chrome-extension/inject-scripts/accessibility-tree-helper.js#L11) · [消息处理](../../../app/chrome-extension/inject-scripts/accessibility-tree-helper.js#L1218) · [仍在用的键盘脚本](../../../app/chrome-extension/entrypoints/background/tools/browser/keyboard.ts#L592)

## Native Host、任务与回执

### 11. 任务身份只在部分路径绑定到实际执行点 · P1

- Native 预检验证任务的 tab/document，当前只有任务内 `chrome_navigate` 将这份已核验身份传给扩展执行。普通 selector 填写等路径若遇到同一 tab 在两步之间换文档，事后 inventory 或 `pendingDocumentId` 不能撤销已执行的输入。普通只读回执也没有 pending observe 那样的完整事后身份校验。 [任务预检](../../../app/native-server/src/browser-tasks.ts#L641) · [实际转发](../../../app/native-server/src/browser-tasks.ts#L688) · [事后处理](../../../app/native-server/src/browser-tasks.ts#L724)
- 同一个 tab 通过任务、显式 tab 或 `tab move` 进入时会得到不同的锁键。源函数本地复核得到 `task:sample-task`、`tab:42` 和 `profile:tab`。因此入口的 409 互斥不能证明实际页面操作已串行。 [锁键](../../../packages/shared/src/commands.ts#L190) · [服务端互斥](../../../app/native-server/src/server/index.ts#L196) · [直连与任务分支](../../../app/native-server/src/browser-dispatch.ts#L72)
- 跨命令表述以实际浏览器实例、tab 和 document 建立资源身份。在扩展执行点验证文档，纸面锁覆盖不了的外部导航继续按不可撤销的操作处理。回归任务外同页并发，以及预检后、分发前发生主文档切换。

### 12. 导航以占位文档和回执字串作为已打开依据 · P1

- 本地复核时，用模拟 inventory 保持 `about:blank`、loading、有效的占位 documentId 和有效 pending URL。约 10 秒后 `task open` 返回成功并把占位文档登记为已跟踪，一次调用查询约 93 次全浏览器 inventory。创建 tab 已可证明，目标文档提交仍在等待。 [打开路径](../../../app/native-server/src/browser-tasks.ts#L1253) · [轮询](../../../app/native-server/src/browser-tasks.ts#L2087)
- 旧英文文案 `Opened URL in new tab in existing window` 也参与创建确证，而当前扩展已有 `created` 字段。文案变更即可影响归属推断。 [文案兼容](../../../app/native-server/src/browser-tasks.ts#L60) · [创建证据](../../../app/native-server/src/browser-tasks.ts#L1187) · [新回执](../../../app/chrome-extension/entrypoints/background/tools/browser/common.ts#L782)
- 分别记录 tab 创建、文档提交、任务观察和 pending。以选定 tab 的提交事件或明确身份确认导航终态，超时保存可恢复的待定状态。旧扩展兼容按能力记录。

### 13. 连接和升级状态用 HTTP 状态码或版本字符串代替组件身份 · P1

- 探测本地 `/ping` 时，任意 HTTP 200 都能返回真，甚至允许非 JSON 响应，继而用于确认连接。另一个普通服务占据目标端口时，运行状态可能报绿。Native 的 `/ping` 只提供活性，不能证明当前 Port 对应的实例。 [探测条件](../../../app/chrome-extension/entrypoints/background/native-host.ts#L46) · [握手状态](../../../app/chrome-extension/entrypoints/background/native-host.ts#L598) · [重试与确认](../../../app/chrome-extension/entrypoints/background/native-host.ts#L710) · [HTTP 探测接口](../../../app/native-server/src/server/index.ts#L127)
- CLI 以版本文本判断 Host 是否需要刷新，新旧构建同为 `5.0.1` 时无法识别。重启及等就绪有固定短窗口，随后可以继续命令。管理安装在 Skill 或路由同步失败后仍写新版安装状态，正常请求没有独立的组件续修路径。 [Host 刷新](../../../app/native-server/src/command-client.ts#L287) · [组件同步](../../../app/native-server/src/cli-setup.ts#L162)
- 活性、当前 Port 实例、协议兼容和安装组件状态分别确认。为可以独立失败的写入留下版本、状态和可重试证据。回归端口误占、同版不同构建、暂时被占用的 Skill 路径及慢启动。

### 14. 输出和恢复路径用字段形状、字串和固定阈值判断状态 · P1 / P2

- 本地复核时，`eval` 的业务 JSON 内若恰好含 `{type: "image", data: "thumbnail.png"}`，递归扫描把它当传输媒体，报 `output_failed`。页面错误文案含 `extension is not connected` 时，也可被翻译成 CLI 离线和未分发回执。业务值、传输媒体和连接失败需要独立的类型字段。 [媒体扫描](../../../app/native-server/src/command-client.ts#L123) · [离线分类](../../../app/native-server/src/command-client.ts#L668)

- 当 JSON 超过约 30,000 字符时，简化路径按固定字段表保留少量链接和任务字段，`receipt`、`navigation` 等内容可能与大结果一起从内联数据消失。存在外部结果路径时调用者仍能读到完整数据，然而同一 API 的关键字段会随体积变化。 [结果体积处理](../../../app/native-server/src/command-client.ts#L242) · [内联回执白名单](../../../app/native-server/src/command-client.ts#L684)
- 清理陈旧锁时使用额外 `.reap` 文件。进程在持有它时终止，下一次恢复没有与主锁同等的所有者信息可验证，可能持续报忙。 [恢复锁](../../../app/native-server/src/cli-files.cjs#L46)
- 页内桥从脚本文字抽取所有十进制数字并最多标记 500 个。带数字分隔符的合法 JavaScript 引用会被拆开，注释和无关数值也进入预算。改用显式引用绑定或基于已解析表达式的引用识别，保留资源上限并报告遗漏。 [标记收集](../../../app/chrome-extension/entrypoints/background/tools/browser/javascript.ts#L1424)
- 把经常使用的稳定回执与可外置大对象分层，按 UTF-8 字节计费并标出截断。临时互斥采用进程退出自动释放，或沿用带身份验证的回收机制。回归跨阈值响应和恢复过程被中断。

## 浏览器诊断、CLI 和 Recipe

### 15. 捕获与统计的样本有偏差，完成状态缺少覆盖证据 · P2

- WebRequest 和 debugger 过滤按整条 URL 的广告/分析词子串匹配。以当前源码运行了 `https://example.test/api/status?provider=google-analytics.com`，即使允许静态请求也被过滤。正向过滤器先命中仍可被该名单否决。两个后端按请求阶段截取内容，`network list` 回执报告保留数，缺少后端捕获阶段的丢弃信息。应解析 hostname/path，明确过滤优先级，返回保留、预筛、限额和截断的计数。 [共享名单](../../../app/chrome-extension/common/constants.ts#L85) · [WebRequest](../../../app/chrome-extension/entrypoints/background/tools/browser/network-capture-web-request.ts#L281) · [CDP](../../../app/chrome-extension/entrypoints/background/tools/browser/network-capture-debugger.ts#L537) · [列表回执](../../../app/chrome-extension/entrypoints/background/tools/browser/network-capture.ts#L151)
- `history top` 只对前 200 个 URL 统计访问。给第 201 个 URL 1000 次访问、前 200 个 URL 每条一次，实际源函数配 mock 返回前 200 条组成的站点第一，并附 `truncated: true`。保留该预算时，应把结果定义为样本排名并提供查询收窄或继续扫描入口。 [统计实现](../../../app/chrome-extension/entrypoints/background/tools/browser/browser-data.ts#L64)
- 名义 500 KiB 的门槛用 JavaScript 字符长度检查，随后才做 UTF-8/Base64 编码。350,055 个字符的本地样例通过门槛，编码后为 1,050,055 字节、Base64 为 1,400,076 字节。已有 Native 通道分块，因此这项证据证明预算失真，未证明传输失败。裁剪后的 trace 也缺少丢弃区间证据。应按实际编码长度和传输策略定预算，并在文件或回执标注原事件数与保留数。 [trace 缩减](../../../app/chrome-extension/entrypoints/background/tools/browser/performance.ts#L195) · [编码与传输](../../../app/chrome-extension/entrypoints/background/tools/browser/performance.ts#L294) · [分块](../../../app/chrome-extension/utils/safe-post-message.ts#L30)

### 16. CLI 以帮助文本定义语法，用整串子词与固定选项决定能力 · P1 / P2

- parser 从面向人的 `usage` 正则提取标志和是否带值，再为绝大多数命令加入 task/tab/frame。实验中 `recipe find --tab 12 --json` 被接受但未使用该 tab。用结构化命令元数据同时驱动解析、帮助、锁与插件参数类型，拒绝没有消费路径的上下文。 [解析](../../../packages/shared/src/commands.ts#L206) · [帮助](../../../packages/shared/src/commands.ts#L443) · [离线分发](../../../app/native-server/src/command-client.ts#L490)
- 英文切词后要求所有词命中，中文连续字符串也不做有效分词。离线实测 `search 截图` 有结果，`search 如何截图` 和 `search "how to capture a screenshot"` 都没有结果。可从命令与明确意图词中排序，用有匹配的证据评分，保留原词的精确搜索能力。 [搜索匹配](../../../packages/shared/src/commands.ts#L387)
- `wait --url` 用 substring 确认 URL，模拟当前地址为 `/checkout?next=https://example.test/done` 即可满足等待前往 `https://example.test/done`。同一轮询还在 RPC 返回后才检查期限，`--text` 的读取未使用 frame 参数。解析 URL 并明确规定匹配模式，让实际观察带上 frame 和共享期限，回执返回观测到的地址。 [URL 等待](../../../app/native-server/src/command-dispatch.ts#L535)

- `tabs --limit 1` 在无查询分支可得到多项，`text --content --limit 1` 的提取分支也未转发 limit。日期只按形状校验后交给 `Date.parse`，本地 Node 将 `2026-02-30` 归一化为 3 月 2 日，确认删除仍会使用该值。明确限制适用范围，校验公历日期组件并在写操作前拒绝不合法输入。 [标签页与正文分支](../../../app/native-server/src/commands-page.ts#L106) · [正文分派](../../../app/native-server/src/commands-page.ts#L261) · [日期校验](../../../app/native-server/src/commands-data.ts#L6) · [历史删除](../../../app/chrome-extension/entrypoints/background/tools/browser/browser-data.ts#L38)

### 17. Recipe 用别名权重、主机名、试跑次数决定相关性和健康 · P2

- `/issue|pr/` 把 `profile` 和 `project` 归进 issue 词表。离线搜索 `profile` 时 GitHub issue Recipe 排在 X profile 前。URL 只用主机打分，在 YouTube 视频详情 URL 上，搜索 Recipe 与视频详情 Recipe 同分且排在前。打开页面时只发前三项建议会放大此偏差。将 URL 路径/查询的结构化匹配和词边界纳入同一评分，只有主机证据时标明低置信。 [别名](../../../app/native-server/src/learned-recipes.ts#L124) · [推荐打分](../../../app/native-server/src/learned-recipes.ts#L631) · [打开建议](../../../app/native-server/src/command-dispatch.ts#L894)
- 两次验证按原始 JSON 区分。用默认值的 `{}` 和明确提供同一默认值能算两次，真正无输入的固定页又难以提供两个不同输入。普通流程试跑主要看步骤是否报错，`find` 得到零匹配可通过。一次输出契约失败还可能把版本持久标记 disabled，后续新版内置候选无法正常进入自动流程。按有效参数、目标证据与可重试性记录验证，单独保留用户主动停用的语义。 [有效输入计算](../../../app/native-server/src/browser-skills.ts#L806) · [验证与持久状态](../../../app/native-server/src/browser-skills.ts#L1062) · [普通 Recipe 试跑](../../../app/native-server/src/command-dispatch.ts#L788) · [停用后的候选处理](../../../app/native-server/src/browser-skills.ts#L637)
- 本地模拟保存约 270 KB 候选，保存返回 candidate，随后 `list --all` 和 `show` 因 256 KiB 读取预算找不到。版本文件同样存在写入与 4 MiB 读取预算未对齐。输入契约还存在必填只在模板使用时生效、数值空串被转成 0 的路径。应用同一读写预算和有效输入校验，保留超限诊断和旧可用版本。 [候选保存](../../../app/native-server/src/command-dispatch.ts#L664) · [读取上限](../../../app/native-server/src/learned-recipes.ts#L456) · [版本读写](../../../app/native-server/src/browser-skills.ts#L476) · [参数转换](../../../app/native-server/src/learned-recipes.ts#L428)
- 已验证的 Skill 从 `recipe run --tab` 继承 tabId，内部 `chrome_skill` schema 又不接收它。同样是精准 tab 运行，保存的 CLI Recipe 和内置 Skill 行为不同。读取程序默认只返回第一条却先读/计所有匹配，251 条链接可使单值查询超限。按已声明能力统一路由，单值读取只消费一条。相关库的装载和按 ID 查看反复扫描全部文件，随着用户库增长应转为按 ID 读取和按版本失效。 [tab 路由](../../../app/native-server/src/command-dispatch.ts#L155) · [Skill schema](../../../packages/shared/src/tools.ts#L147) · [单值读取](../../../app/native-server/src/skill-read-program.ts#L59) · [装载](../../../app/native-server/src/browser-services.ts#L38)
- 用本地模拟数据复核，YouTube 搜索可把无查询归属的旧列表标记为新结果，X 搜索可以首个 skeleton article 结束等待，MDN 将缺失 `documents` 的对象报成空，Bilibili 热门的全页链接降级可以把无关链接报成热门条目。V2EX 节点验证调用热门接口，和实际节点请求缺少对应关系。验收条件应验证查询和结果身份、当前容器及响应结构，区分空、加载中、结构变更、计数未知。 [YouTube](../../../skills/browserpaw/assets/recipes/youtube-search-videos.json#L179) · [X](../../../skills/browserpaw/assets/recipes/x-search-thread.json#L170) · [MDN](../../../skills/browserpaw/assets/recipes/mdn-search.json#L141) · [Bilibili](../../../skills/browserpaw/assets/recipes/bilibili-popular-videos.json#L223) · [V2EX](../../../skills/browserpaw/assets/recipes/v2ex-node-topics.json#L199)
- X 或 YouTube 的实际 route、公开 DOM、已批准的只读步骤属于 Recipe 契约。测试应覆盖同域不同页面、空结果与加载骨架。站点选择器随站点适配更新，通用 picker、观察和输入层使用浏览器实际语义。

## 插件、部署与发布

### 18. 插件版本、上下文及进程策略与实际能力脱节 · P1 / P2

- 安装脚本在所有组件完成前写入 Host 版本标记。镜像检查把四个适配器清单和根版本强绑，还镜像了主要供 CLI 执行的 Recipe 与静态命令表。这样 CLI-only 更新也会造成适配器版本或文件变更。先稳定最小 Skill 和客户端入口，再让适配器按自身内容发版，CLI 保存其组件版本及更新状态。 [安装标记](../../../app/native-server/src/cli-setup.ts#L134) · [镜像](../../../scripts/sync-skills.mjs#L165) · [版本门禁](../../../scripts/validate-docs.mjs#L93)
- Claude、DSH 和托管 Skill 各自以固定数量从相同索引取前若干条，和当前页面或查询无关。Claude/DSH 的索引超过 1 MiB 时会整体跳过，热门或第 31 条相关工作流可能消失。用一条稳定入口引导 CLI 实时发现，动态上下文按任务请求或实际页面匹配。 [Claude](../../../plugins/browserpaw-claude/scripts/session-start.mjs#L6) · [DSH](../../../plugins/browserpaw-dsh/index.js#L10) · [托管 Skill](../../../app/native-server/src/skill-install.ts#L115)
- Hermes 接受 `fill --input -` 或 `batch -`，子进程却总接 `DEVNULL`。这可让预期的填充值成为空串并清空控件，或使 batch JSON 读取失败。适配器默认 120 秒与 CLI 可接受的更长操作等待也没有共享期限。以适配器真实输入能力和操作期限创建子进程，禁止未实现的 stdin 形式，超时保留已开始操作的不确定回执。 [文件输入检查](../../../plugins/browserpaw-hermes/__init__.py#L595) · [子进程参数](../../../plugins/browserpaw-hermes/__init__.py#L948) · [CLI stdin](../../../app/native-server/src/command-client.ts#L258)
- Hermes 设置关闭自动更新的开关，现有 CLI 同时停止检查已经安装的托管新版。若其他客户端已升级 Host，Hermes 可能继续用旧 CLI 并遇到版本不匹配。把网络安装能力和已验证的本地 CLI 委托分开。 [Hermes 环境](../../../plugins/browserpaw-hermes/__init__.py#L954) · [委托提前退出](../../../app/native-server/src/cli-update.ts#L769) · [对端版本检查](../../../app/native-server/src/command-client.ts#L583)

### 19. 部署直接覆盖、构建身份和包内容存在脱节 · P1 / P2

- 部署先删除目标旧产物、`chunks` 和 `assets`，再直接复制。中途锁文件或中断可留下混合目录。部署内校验期望哈希，完整文件集合由单独 delivery gate 检查。先暂存并校验全量，再替换并保留回滚入口。Windows 跨盘符时还需处理 `path.relative` 返回绝对路径的情况。本地用 D 盘构建路径和 C 盘目标已复核，当前包含判断会误判。 [目标路径判断](../../../scripts/extension-artifacts.mjs#L353) · [复制顺序](../../../scripts/extension-artifacts.mjs#L446) · [复制后校验](../../../scripts/extension-artifacts.mjs#L528)
- 门禁结果固定到源码指纹和步骤，`build:deploy` 又重新构建。环境输入变化时，部署可与本地产物一致，却与通过门禁的构建不同。npm prepack 也主要用文件存在、版本和 key 决定复用。门禁应封存实际产物摘要及影响构建的配置，部署与 prepack 从该证据验收。 [命令入口](../../../package.json#L24) · [门禁收据](../../../scripts/verify.mjs#L830) · [部署门禁](../../../scripts/extension-artifacts.mjs#L580) · [打包复用](../../../app/native-server/scripts/pack-assets.cjs#L35)
- 原生构建、prepack、package smoke 各有手填 Recipe 文件名单。新增文件时，构建结果可能少了新 Recipe，但 smoke 仍完成。以一个发布资源清单派生构建与检查，并校验缺失及多余项。 [构建清单](../../../app/native-server/src/scripts/build.ts#L75) · [prepack 清单](../../../app/native-server/scripts/pack-assets.cjs#L7) · [smoke 清单](../../../test/package-smoke.mjs#L48)
- 重新构建并重载扩展时，已打开的 tab 可能仍持有旧引擎。当前用手写 `ENGINE_VERSION` 判定是否跳过初始化，工程师漏改便可留用旧代码。用构建生成的资源身份验证当前页引擎。调用表也需和注册表自动核对。当前 `inPageCheckCaptcha` 由交互降级调用，注册表中缺席，无法返回预期的检测提示。 [检测调用](../../../app/chrome-extension/entrypoints/background/tools/browser/interact-index.ts#L1622) · [页内注册](../../../app/chrome-extension/entrypoints/inpage-engine.ts#L82)

### 20. 发布提示和验证脚本依赖有限窗口或格式约定 · P2 / P3

- Popup 的数据来源只看最近 20 个 GitHub releases。若前 20 项都是 CLI-only，而较早的扩展发行仍比本地新，可能显示当前没有可用升级。保留已发布、精确资产名和仅扩展变更亮红点的要求，改用扩展发布索引，或按分页找到获证的扩展版本。远端期限在 headers 后停止计时，本地慢 body 样例证实总读取可超过预算。版本解析还接受 `v5.0.2-` 为稳定版。Chrome 清单和发行标签各按其格式验证。 [查询窗口](../../../packages/shared/src/version.ts#L11) · [资产匹配](../../../packages/shared/src/version.ts#L253) · [请求期限](../../../packages/shared/src/version.ts#L380)
- 本地用当前校验函数验证，删除 v4.x 迁移提醒或省略某个明确带扩展的版本的 ZIP，格式检查仍可通过。扩展是否打包依赖人工约定。让发布记录声明组件与资产，和实际构建与版本关联校验。保持介绍开头的 4.x Agent 迁移引导。 [正文校验](../../../scripts/release-notes.mjs#L167) · [发布流程](../../releases/RELEASING.md#package-the-verified-output)
- Windows E2E 为隔离 Native Host 会改已构建的 CLI、Host、background 字节，仍载入原来的 buildId 元数据。它验证了隔离变体，无法单凭原 buildId 证明已验证发行字节。把隔离端口和 Host 设置做成显式测试配置，并记录变体与原产物摘要。当前 CI 真机路径覆盖 Linux、Windows，macOS 运行常规构建及单元/包检查。 [Windows 重写](../../../test/live/chrome-cli.mjs#L300) · [身份记录](../../../test/live/chrome-cli.mjs#L377) · [CI 矩阵](../../../.github/workflows/ci.yml#L62)
- 根脚本测试只收顶层测试文件，Hermes 步骤只运行一个固定模块。向嵌套目录或 Hermes 新模块加测试时可能没有进入门禁。文档链接正则也漏掉引用链接和锚点，tilde 围栏中的示例链接可能被误报。让门禁发现范围与测试目录一致，并按 Markdown 语法解析链接。 [脚本测试发现](../../../scripts/verify.mjs#L200) · [Hermes 测试命令](../../../scripts/verify.mjs#L624) · [链接与围栏判断](../../../scripts/validate-docs.mjs#L9)

## 应保留的约束

| 现有约束 | 保留理由和判定边界 |
| --- | --- |
| loopback、Host/Origin/token、Native 扩展身份、路径隔离、包完整性 | 建立信任链。改进应加强跨层一致性和诊断。 |
| 页面、frame、capture 和任务归属 | 保护真实用户标签页及回收对象。实际动作执行前仍需要核验身份。 |
| 不自动重放结果不确定的写操作 | 点击、提交、输入和下载可能已产生副作用。保留观测与安全恢复入口。 |
| 并发、DOM 观测量、IPC 消息、捕获容量、超时 | 防止单个调用压垮浏览器。达到预算时报告已覆盖范围、停止原因和继续方式。 |
| 站点 Recipe 的结构化 route、选择器和只读程序白名单 | 约束站点适配和执行权限。用当前页面及响应证据校验命中，通用运行时不引入站点特判。 |
| 发布稳定资产名、迁移提醒、兼容主版本 | 属于发行契约。让清单及发布检查从同一份组件证据取得信息。 |

优先修复可能操作错对象或错范围的路径 **1、2、4–6、8、9、11、16、18**，并处理会错误确认状态的 **12–14**。其次补齐观察与诊断的覆盖回执，再处理更新及发布链路。通用验收使用自建页面组合滚动祖先、叠层、吸附、虚拟列表、异步渲染、同标签文档切换和跨 frame 布局。

本轮执行了当前源码的离线小样例和文档检查。应用代码、现有验证证据与 Chrome 安装目录沿用审计开始时的状态。源码推导项保留为后续隔离浏览器用例。
