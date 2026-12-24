# antumi-plugin-freefall

通过 Antumi 的 `freefall_control` MCP 服务连续操作桌面。支持窗口定位、键鼠批量操作、显示器切换和操作结果核对。[桌面控制复核记录](docs/desktop-control-review.md)列出测试方法、耗时和限制。

## 选择控制方式

| 需要完成的工作 | 使用方式 | 对桌面的影响 |
| --- | --- | --- |
| 跨窗口连续输入、拖动、滚动或按快捷键 | 在同一个 MCP 进程中调用一次 `liveStart`，重复调用 `liveAct` | 默认 drive 直接使用前台键鼠，用户操作可能与之冲突 |
| 检查指令格式和位置 | 把 `liveAct.mode` 设为 `dry-run` | 模拟执行，不能证明目标控件有响应 |
| Windows 单应用后台任务 | `windows` 定位进程，`submit` 提交任务，用 `status` 查询，`stop` 取消 | 默认模拟，授权后可选 background。两种模式都会向配置的模型服务发送任务和应用画面 |

## 连续操作

1. 用 `liveStart` 启动常驻会话。Windows 用 `windows` 按标题片段或 PID 过滤，检查最小化状态、前台状态、进程和窗口句柄。返回的 rect 是桌面坐标。
2. `liveDisplay` 列出屏幕，指定 index 切换并取帧，主屏为 1。用 `liveFrame` 看当前屏幕，用 `liveObserve` 取帧号、几何等元数据。输入和选区都使用当前帧像素，最长边 1280。把定位时取得的 `coordinateContext` 随 `liveAct` 传回，驱动会拒绝来自旧会话、切屏前或已检测到的旧几何的上下文。连续帧可共用同一个上下文，切屏后需要重新定位。省略该字段时沿用当前显示器映射。会话启动时枚举显示器，热插拔或调整系统显示布局后应重启会话并重新定位。
3. `liveAct` 每批 1 至 16 条指令。Windows 给每批提供目标的 targetPid 和十六进制 targetHwnd。切换到另一个窗口时另起一批，先点可见控件取得焦点。键盘输入核对前台窗口，鼠标输入核对命中窗口。拖动核对起点和终点。检查无法锁定焦点。
4. 需要立即核对效果时传 `returnFrame: true`。可用时，成功或部分失败的结果会附上操作结束后的图像、帧号、几何和坐标上下文。也可在操作结果返回后调用 `liveFrame`。settleMs 可设 0 至 3000，界面需要时间更新时再设置延迟。
5. 中止当前批次可按住 Esc，插件在输入事件、长文本分段和等待期间检查按键状态，短按可能错过。用 `liveStop` 停止整个会话。录制文件需要先等编码结束。

切屏失败时，驱动会恢复原屏并重新取得映射。切屏过程中失效的坐标上下文需要重新获取。无法确认原屏映射时，会话停止接收输入并报告结果未知。

为减少静止画面的重复编码，常驻驱动在内存中保留最近一次符合条件的原始画面（最多 32 MiB）和 JPEG。每次需要新帧时仍实际抓屏；仅在显示器、区域、尺寸和全部原始字节一致时复用 JPEG。帧号、采集时间和 SDK 校验仍按新帧处理。

下面模拟修改一个已知输入框。实际操作前要替换示例中的进程、窗口和坐标，确认授权后将 mode 改为 drive。模式会保留到下一次切换。

```json
{"mode":"dry-run","targetPid":1234,"targetHwnd":"10AB","lines":["click 320 145","wait 100","press ctrl+a","type \"Example\"","click 320 220"],"settleMs":100,"returnFrame":true}
```

支持 move、click、double、drag、scroll、type、press、wait、hold 和 release。滚动格式为 `scroll X Y DX DY`，DY 为正表示向下。hold 与 release 在同一批内一一配对，`release all` 可释放批内所有尚未释放的按键，也可在没有按住的键时调用。普通 wait 之后刷新帧再继续。超长操作请拆分。

批次通过校验后才应用请求中的 mode。返回 ok、completed 和 frameSeq。遇到 target_changed、stale_target 或 stale_coordinate_context 时重新定位。confirmation_required 表示该步需要人工确认且插件已拒绝。user_interrupted 表示检测到 Esc。失败后查看 failedLine 和实际界面，前面的操作可能已经生效，避免整批重放。操作超时或断管导致结果未知时，旧会话会停止接收请求，确认进程退出后才能重启。停止结果会分别报告进程退出和输入释放状态。释放未确认时应检查仍按下的按键或鼠标按钮。

### 按需验证与防止重复输入（0.3.0 / 0.3.1）

`liveAct` 原有参数仍可用。需要核对菜单、滚动或其他可见变化时，可以在同一批请求中加上以下字段。这里只展示参数，`drive` 会使用真实键鼠。

```json
{"lines":["scroll 640 360 0 480"],"operationId":"scroll-001","verifyEffect":"visual-change","effectRegion":{"x":320,"y":160,"width":480,"height":320},"effectTimeoutMs":800,"returnFrame":true}
```

- `verifyEffect: "visual-change"` 在 drive 执行前取新基准帧，释放输入并等待 `settleMs` 后比较同一几何下的新帧。默认比较整个实时 JPEG；可用 `effectRegion` 指定实时帧内的矩形，仅比较解码后的选区。校验选区在切换模式和输入之前完成。
- `effectTimeoutMs` 是观察窗口（1–3000，默认 800），不是整个请求的硬超时。发现变化立即结束，不会缩短显式 `wait` 或 `settleMs`，也不会补发输入。已有后台帧符合条件时复用。未开启验证时不额外采集基准帧或等待效果。
- `ok` 仍表示执行和请求的反馈是否正常。`effect.status` 为 `changed`、`unchanged` 或 `unchecked`（模拟、执行不完整、取帧失败或无法比较）；可比较时返回 `beforeSeq`、`afterSeq`。动画、遮挡和 JPEG 压缩都可能影响判断，画面变化不证明业务成功。未变化或无法核实时先观察，不能据此重复输入。
- `operationId` 是每次预期操作的独立、不含敏感信息的标识（1–96 位英数字及 `_.:-`）。同一 MCP 进程、同一 live 会话和模式内，完全相同请求复用该 ID 只返回 `replayed: true` 历史回执，不附旧图、不再输入；冲突、未取得回执、重启 live 后的旧 ID 一律拒绝。登记后即占用 ID，最多 4096 个，不淘汰。进程退出后记录消失，不保证跨进程防重。无 ID 时不会阻止有意的重复操作。连续相同的真实输入批次含 `type` 时可返回 `repeatWarning`，它是事后提示，不替代请求防重。
- Windows 的 `liveObserve` 可选 `focusPid`，按需通过 UI Automation 获取指定进程中当前焦点的控件类型和密码标记，不读取值或名称。`focus.status: unchecked` 表示不可确认。焦点和帧分开采样，不能代替输入时的 PID/HWND 核验。仅同步插件自己按下的键；0.3.1 同步鼠标按钮，0.3.0 由驱动独立跟踪。释放未完成时隔离会话。

Windows 实时帧、PNG 和 GIF 在采集前后按已知密码管理器进程名检查窗口，覆盖整个交叠矩形，可能多遮挡。整屏诊断检测到这些进程时拒绝保存。无法识别的进程、浏览器扩展、网页保险库、瞬间移动的窗口及 macOS 不在这层保护范围内；不要把它当作完整脱敏。后台原生捕获仍取决于所用 Freefall 版本。

### 局部检查与 GIF 录制

1. 用 `liveCapture` 检查小字或数值框。传入下方示例中的 region 可取得原分辨率 PNG。加上 `save: true` 只返回临时文件路径和坐标信息。
2. 用 `liveRecord` 开始录制。工具立即返回，可继续用 liveAct 操作。默认高亮插件点击，录制动画预览时设 highlight 为 false。
3. 用 `liveRecording` 查询状态。传入 `stop: true` 可提前结束采集。状态为 done 时读取 path。只返回录制状态和路径，不逐帧发送图像。

```json
{"region":{"x":120,"y":90,"width":360,"height":200},"seconds":5,"fps":10,"highlight":true}
```

录制使用 Freefall 内置 Python 和 Pillow。每次限一个区域，1 至 15 秒，每秒 1 至 20 帧，原分辨率总计不超过 4800 万像素。录制会包含遮挡选区的其他窗口。导出文件保存在系统临时目录，插件不会自动上传或删除成品。

## 配置入口

在 **设置 → 插件** 找到 **Freefall 桌面控制**，打开该行菜单，选择 **设置**。这里可以填写安装目录、外部 TOML 路径和 HTTPS 服务端点。只填写可信路径，勿在地址中放入密钥。Windows 的“测试连接”和首次启动适配器会检查本地连接及 Freefall TOML（模型名称、端点、adapter 表等），不保存修改、不读取 Codex 凭据或请求模型服务。缺失或无效配置会提示，不妨碍独立的实时控制。已连接时提示为启动时快照；每次提交仍重新核验。

0.5.1 将原来的配置页移入插件设置，沿用页面已保存的配置。旧版仅在宿主通用表单填写的值可能需要在这里重新填写。点击“保存”会将三个字段写入插件存储和当前系统用户的 `~/.config/freefall/antumi-settings.json`。该文件在插件包外，同一系统用户的多个 Antumi 实例共用。新 MCP 进程启动时读取。没有导出文件时自动查找安装和默认配置。

Antumi 每次宿主命令使用独立进程。窗口枚举和整屏诊断可独立运行。宿主的 startFreefall 只做本地适配器连接诊断，返回前关闭适配器。持续控制、异步任务、查询与停止使用同一 `freefall_control` MCP 会话。宿主命令会提示对应的工具名。

### 后台任务

默认读取 `~/.config/freefall/config.toml`，格式见 config.example.toml。Windows 适配器校验 openai-compatible 服务地址、模型、推理强度、local 决策和关闭语音识别的设置。服务地址还须与本地 Codex 服务配置一致，使用其 auth.json 中的 API 密钥。连续控制无需这些模型配置。

插件在连接适配器前后两次核对目标进程。已有 Windows live 会话时，两次都通过常驻驱动重新枚举，无需为此启动 live。适配器在启动客户端前用同一 PID 再次枚举，无标题的可见窗口也参与同名进程排重。目标消失、全部最小化、存在多个同名窗口进程、PID 变化或无法确认窗口身份时停止启动。同一 PID 的多个窗口按同一进程处理，其中至少一个须可用。最终客户端仍按进程名定位，目标可能在最后一次核对后变化。返回 returned 仅表示客户端正常返回，需独立检查效果。

`status` 保留 `running / returned / error / cancelled`。失败时检查 `reason`（如 `invalid_config`、`target_changed`、`confirmation_required`、`stuck`、`all_refused`、`no_change`、`unchecked`、`timeout`）、`outcomeUnknown`、`verifyBeforeRetry` 和 `retryable`。失败不自动重试，不返回原始失败日志。`acknowledgedCommands` 只计客户端确认成功的指令，可能是模拟；缺失或 null 表示无法核实，不是业务完成步数。未收到确认的命令可能已执行。0.3.0 不产生的新版事件不会由插件虚构；缺少详细信号时返回通用错误或结果未知。

## 平台

- Windows x64 已验证双屏、前台输入、窗口核对和本地适配器连接。
- macOS 提供 Quartz 连续控制路径，未实机验证，需屏幕录制与辅助功能权限。窗口枚举、PID 与 HWND 检查、单应用后台任务仅限 Windows。
- Linux 缺少所需输入后端，启动时明确提示不可用。

## Freefall 版本兼容

- 支持 Freefall **0.3.0 和 0.3.1**，共用同一套驱动与适配器。插件版本与 Freefall 版本独立。
  安装检测读取内置 Python 中 `freefall/__init__.py` 的 `__version__`，仅放行上述两个正式版本；其他版本、预发布版和无法识别的版本拒绝启动。Windows 后台任务还要检查客户端命令行能力。
- Windows x64 两个版本均使用真实 SDK、合成画面和替身输入验证；0.3.0 另有历史实机记录。离线验证不代表真实键鼠或外部模型任务实测。
- 两个版本共用的协议要点：WS 会话 session.create（owner HMAC 回证）、
  二进制帧头 BdI（kind=1 JPEG）、computer.commands 事件由客户端执行并回
  computer.command.results、Drive 需要 owner 或 drive_allowed。
- Freefall 升级后：若上述协议未变，只需放宽 src/install.ts 里的版本检查并回归测试；
  若变了，先更新 src/driver.py 再发版。
- submit 路径使用插件内置适配器，模型端点由配置决定。
- 从 0.5.2 起，Node 通过子进程的标准输入输出控制常驻驱动。liveStatus 不再返回 controlPort。Freefall 内部仍使用带身份验证的本机回环 WebSocket，连续控制无需外部模型服务。

## 代码结构

    src/
      main.ts           Antumi 插件入口：声明 pages + commands，注册退出清理
      mcp.ts            MCP 服务入口：注册 freefall_control 工具
      entries/          两个入口的装配层
        commands.ts     插件命令实现（id 与 manifest 对应）
        pages.ts        插件设置页的 getSettings / saveSettings / testConnection
        mcpTools.ts     MCP 工具注册表
        runtime.ts      宿主适配器缓存、notice 包装、退出清理
        format.ts       窗口列表的文本摘要
      backend/          桌面控制核心（无 UI 概念）
        desktop.ts      submit 引擎构建与连接测试
        driverPipe.ts   常驻控制管道、请求编号和超时处理
        mcpDependencies.ts  本地 Zod 校验与原生子进程启动
        screenshot.ts   整屏截图落盘
      config/
        store.ts        配置读取、校验和保存
        profile.ts      将设置同步给独立 MCP 进程
      freefall.ts       Desktop 引擎（MCP 客户端包装 submit 路径）
      live.ts           LiveDrive 长驻会话（driver.py 的 Node 侧）
      install.ts        安装探测与版本校验（Windows / macOS / Linux 分支）
      windows.ts        Win32 窗口枚举与 PowerShell 截图
      page/             插件设置页 UI（IIFE 打包）
      driver.py         live/drive 驱动（跑在 Freefall 内置 Python 里）
      live_media.py     局部截图与 GIF 录制
      live_windows.py   Windows 窗口枚举和前台状态
      live_target.py    Windows 输入目标检查
      adapter.py        submit 适配器（MCP server + 一次性 vision 客户端）

依赖方向：entries 引用 config 和 backend，config 不依赖任何引擎，backend 只引用核心模块。

## 开发

    npm install
    npm run check                    # typecheck + build（产物 dist/plugin/ + dist/*.zip）
    npm run test:host                # 隔离配置、宿主命令和后台适配器连接
    npm run test:windows             # 两个测试窗口交替操作，真实前台输入
    npm run test:displays            # 两个显示器，真实前台输入
    npm run benchmark                # 窗口定位、启动、观察和模拟批次计时
    npm run test:control             # submit 路径回归（真实窗口控制，需要 .NET Framework）
    node scripts/verify-adapter.mjs  # 替身适配器、独立及常驻窗口枚举回归
    python -I -B -S scripts/verify-control-adapter.py dist/plugin/adapter.py  # 替身 Win32 和客户端
    python -I -B scripts/benchmark-frame-offline.py  # 用 Freefall 内置 Python，合成画面配对测试，不抓桌面
    python -I -B scripts/verify-live-sdk.py 0.3.0    # 用 0.3.0 内置 Python 验证打包驱动，替换抓屏和输入
    python -I -B scripts/verify-live-sdk.py 0.3.1    # 换用 0.3.1 内置 Python，参数用于核对实际版本
    npm run test:live                # 帧号、模拟操作、区域截图、录制、进程检查
    node scripts/verify-live-offline.mjs             # 替身驱动、标准管道和进程退出故障
    python -I -B scripts/verify-live-driver.py src/driver.py  # 替身屏幕和时钟竞态
    node scripts/benchmark-live-offline.mjs 20        # 第二轮快照与当前源码，输出汇总和原始样本
    npm run test:drive               # Windows 独立测试窗口，真实键鼠输入和拒绝确认后的恢复
    node scripts/verify-pages.mjs    # 插件设置页协议回归（无需 UI）

Node 离线脚本用到 `node:module.registerHooks`，需要 Node 22.15+（22.x）、23.5+（23.x）或 24+。宿主和 MCP 离线测试运行构建产物，需要用 `FREEFALL_OFFLINE_PYTHON` 指定 Python 绝对路径。基准读取 `dist/r2` 的第二轮快照，也可用 `FREEFALL_ROUND2_SNAPSHOT` 指定路径。交替切模式、常驻 drive 和常驻 dry-run 每组 20 至 50 次，另测在固定模式下重复调用 liveMode 的路径。计时覆盖 Node 到 Python 的标准管道、替身 SDK、替身屏幕和输入。模式确认产生的 Base64 编码单独计数。耗时仅代表替身环境。

## 市场扫描

构建完成后，用 [Antumi 插件市场仓库](https://github.com/flyhero/antumi-plugins) 的扫描器和索引生成器检查本地 ZIP。下面的命令在插件仓库根目录执行，首次使用时下载市场仓库。CI 固定的上游提交见 `.github/actions/market-scan/action.yml`。

    git clone https://github.com/flyhero/antumi-plugins.git dist/antumi-plugins
    npm ci --prefix dist/antumi-plugins --ignore-scripts
    npm run test:market

已有市场仓库并安装了依赖时可用 `npm run test:market -- <仓库目录>`。报告保存在 `dist/scan.md` 和 `dist/scan.json`。检查仅在本地生成候选索引条目。阻断项、索引校验失败或新增复核项都会阻止发布。

规则集 8 对 0.6.0 有五条复核提示，首次上架仍由市场维护者审核。

- 设置页只加载包内 `page/page.js`。页面调用的 `getSettings`、`saveSettings` 和 `testConnection` 在 `src/entries/pages.ts` 中实现，分别读取配置、保存配置和测试本地适配器。
- MCP SDK 的工具命名警告包含 GitHub 规范链接。该处只输出提示。

安装查找使用 SCOOP、PATH、PROGRAMFILES、FREEFALL_HOME。设置页未指定路径或端点时，后台适配器可读取 FREEFALL_ADAPTER_CONFIG 和 FREEFALL_ADAPTER_ENDPOINT。插件仅声明变量名，部署值保留在包外。

## 发布

正式版本走 GitHub Actions：

1. 把 package.json 与 manifest.json 的版本一起升到新值，提交并推送。
2. 推送匹配版本的标签，例如 v0.4.1 对应 0.4.1：

       git tag v0.4.1
       git push origin v0.4.1

3. Release 工作流在 ubuntu-latest 上构建，校验标签、版本和市场扫描结果，然后生成 SHA-256，创建正式 Release 并上传插件 ZIP 与 .sha256。

日常 CI 在推送到 main 和提交 PR 时执行构建、设置页测试和市场扫描。发布由版本标签触发。
