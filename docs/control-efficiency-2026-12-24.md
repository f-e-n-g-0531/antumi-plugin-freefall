# 2026-12-24 控制链路复核与离线对照

仓库 `antumi-plugin-freefall`，`main@9abaa2c9e30fb79e3ad14a0eaa618b69116a3f38` 的本地工作树，不是该提交本身。开始时无暂存，20 个已修改文件、11 个未跟踪脚本。复核范围为这些文件、完整 src 和 scripts、发布工作流、清单、包定义和既有控制复核文档；最终 53/53，包含新增帧基准，不含本记录、私有工具设置、生成物和第三方实现。设置/发布、后台/宿主由两名只读成员复核，主会话核对版本、跨模块证据、实时链路及最终测试。未提交或发布。

## 调用顺序

- 宿主每条命令是独立进程，只有枚举、整屏诊断和一次性适配器探测直接执行。MCP 启动时读配置，在进程内各保留一个 Desktop 和 LiveDrive；关闭时停止两者。
- liveStart → 私有标准管道 → Python 驱动 → 本机 SDK 会话和首帧。liveFrame/liveObserve 返回帧上下文，liveAct 预检整批、校验上下文、必要时切模式并确认；普通 wait 后刷新映射。输入线程核对目标、Esc 和按键释放；释放结束加 settleMs 为下一次反馈的采集下限。returnFrame 可省一次独立请求，未请求图像且没有稳定等待时，返回的 frameSeq 不承诺是操作后帧。
- submit → 连接前枚举 → 连接或 ping → 再次枚举 → 传入 PID → 适配器再次严格枚举 → 客户端按名称启动。每次 Node 枚举都重新选择可用通道，不缓存窗口列表，不为 submit 启动 live。已有 live 时每次成功提交额外枚举进程 2 → 0；独立路径仍为 2。运行中枚举失败直接拒绝，不回退到旧数据。

## 性能与代价

Windows，Freefall 0.3.0 内置 Python、MSS 10.2.0、Pillow 13.0.0。用内置 Python 执行 `-I -B scripts/benchmark-frame-offline.py`。模拟已取得的 BGRA，运行实际 Screen.grab 的转换、缩放、JPEG 路径。对照禁用缓存，候选启用缓存；每组先预热两对，再交替顺序采 30 对，逐对核对 JPEG 字节及尺寸相等。下表为毫秒，对照 → 候选。不含真实抓屏、SDK、管道、应用响应或输入时间。

| 分辨率 | 静止 p50 | 静止 p95 | 仅末像素变化 p50 | 仅末像素变化 p95 |
|---|---|---|---|---|
| 1920×1080 | 25.440 → 0.812 | 28.314 → 1.108 | 25.669 → 26.039 | 28.179 → 32.540 |
| 2560×1440 | 38.393 → 1.366 | 40.446 → 1.937 | 39.390 → 40.423 | 57.176 → 61.072 |
| 3840×2160 | 78.375 → 3.057 | 88.084 → 4.091 | 78.157 → 81.142 | 94.502 → 85.198 |

`src/driver.py:83–108` 每次仍抓屏。MSS 的 bgra 本来就创建 raw 的 bytes 副本；现在用该不可变副本解码并保留一份，按屏幕、区域、原始尺寸和完整字节相等复用编码。仅限单个抓屏线程，最多保留 32 MiB 原始像素和一张 JPEG；更大的帧或替身没有 bytearray 时不缓存。最后一个像素变化需要完整比较再编码，实测中位增量 0.37–2.99 ms。仅比较输出字节不能确认刷新，故另用替身核对采集时间、帧号和编码次数。没有把未经核对的旧帧当新帧，也没有跳过 SDK 的观察与模式确认。旧基准所需 `dist/r2` 不在本机，未运行该历史快照对照。

## 逐项核实

- `src/driver.py:181–219,399–438`：抓屏跨越输入、切屏或反馈下限时检查采集起点、几何、代次、SDK 序号。`unchanged_pixels` 用同一可变缓冲区验证不变帧仍刷新、末像素变化重新编码、切屏不复用和上限回退；`inflight_and_settle`、`paired_feedback`、切屏回滚和 SDK 拒绝用例排除旧图错配。SDK 0.3.0 `server/session.py:542–578,1710–1725` 仍会执行媒体与新鲜度检查。布局热插拔仍需重启。
- `src/live.ts:115–216`、`src/backend/driverPipe.ts:20–103`：副作用超时或断管即关闭写入，迟到回复不能恢复；释放失败、强杀未退出、并发停止和重启均经替身注入核实。`src/driver.py` 不自动批准确认，输入失败不整批重放。前台检查与系统注入仍非原子。
- `src/entries/mcpTools.ts:31–47`、`src/freefall.ts:97–127`：双通道分别注入第二次 PID 改变和枚举异常，均零任务；常驻成功路径记录恰好两次 live 枚举而非子进程。`src/live_windows.py:57` 原来在严格校验前过滤无标题窗口，另一同名 PID 能漏过。已修：严格枚举包含无标题可见窗口，`src/adapter.py:39–44` 仍要求至少一个有标题且未最小化的目标；普通发现不变。不可确认身份时拒绝，可能包括不相关的受限进程。验证同 PID 多窗口、无标题同名 PID、全部无标题及取消清理。最后一次核对到客户端按名执行仍有竞态。
- `src/windows.ts:32–55` 原 PowerShell 对无效路径 Save 可报错后输出尺寸、退出 0，绕过 `src/backend/screenshot.ts:19–23` 清理。已改用 Stop，内存位图无效路径退出 1 且没有成功输出；另测预留冲突、部分写入、关闭异常和 PNG/GIF 清理。
- `manifest.json:40–155` 和 `src/entries/commands.ts:23–47`：11 项标题仍像直接操作，实际返回 MCP 指引，startFreefall 是诊断；已核对 14 个 ID 和实际调用，未改标题。移除宿主 live 缓存不影响 `src/mcp.ts:14–23` 的独立单例。
- `src/config/store.ts:64–75` 与 `src/adapter.py:166–177`：既有校验差异，URL 路径含空白、反斜杠或空用户名时 Node 可允许而 Python 拒绝，未改。`src/config/profile.ts:31–49` 仅在 ESRCH 时清理，遗留标记对应 PID 复用时可能暂时阻止保存；`src/entries/pages.ts:21–34` 双存储分阶段提交，磁盘失败可出现部分保存。并发、读写故障和重试通过，未改此策略。
- `.github/workflows/release.yml:129–156`：已发布分支只读；草稿校验内容、标签及身份，外部修改若发生在验资产和发布之间仍非原子。内存 API 的重试、损坏、标签漂移测试通过，不代表线上验证。新增离线套件未接入 CI。

`npm run check`、设置 FREEFALL_OFFLINE_PYTHON 后的 `npm run test:host`、打包后 verify-control-adapter.py 和 verify-live-driver.py、verify-live-offline.mjs、verify-capture-screen.mjs、verify-capture-media.py、verify-settings-offline.mjs、verify-release-offline.mjs 和 `git diff --check` 均通过。未运行真实键鼠、抓屏、外部模型、市场扫描或发布。未实测 macOS。

## 通读清单

全表共用上述仓库和工作树基线。版本为 `git hash-object --no-filters` 前十位，箭头前是本轮修改前的工作树版本，后为最终版本。行数表示连续读取第 1 行至该行（EOF，不计末尾虚拟空行）；变更行另按修改内容复核。未列问题的项未发现额外异常。

| 文件 | 版本 | 行 | 结果 |
|---|---|---:|---|
| .github/workflows/release.yml | 9986d31009 | 185 | 草稿校验，见发布边界 |
| README.md | d8c0ec1bb4 → f675e017de | 158 → 162 | 同步缓存与枚举说明 |
| docs/desktop-control-review.md | d81f7cca19 | 110 | 历史实机数据不作本次对照 |
| manifest.json | f689dc34f4 | 209 | 标题与实际指引差异 |
| package.json | a195296b3f | 35 | 验证脚本和运行时要求 |
| src/adapter.py | e3e952ec3d → 6e0cf6f1e9 | 196 | 严格核对 PID 和可用窗口 |
| src/backend/desktop.ts | dd305f1dc4 | 17 | 临时探测结束即关闭 |
| src/backend/driverPipe.ts | 8b3eb6d5d8 | 130 | 超时、断管及释放回执 |
| src/backend/mcpDependencies.ts | e39a3c5d0e | 26 | 本地校验及进程启动 |
| src/backend/screenshot.ts | c747784d37 | 26 | 独占预留及失败清理 |
| src/config.example.toml | 55c11ca722 | 23 | 模型与适配器示例一致 |
| src/config/profile.ts | be66ccda67 | 77 | 保存标记及 PID 复用边界 |
| src/config/store.ts | 7f4f218e29 | 80 | 显式清空优先，端点差异 |
| src/driver.py | 487888d835 → b0ddef0047 | 733 → 748 | 新帧边界、批次、单帧编码复用 |
| src/entries/commands.ts | 3f79c585cf | 48 | 11 条指引和 3 条诊断 |
| src/entries/format.ts | e1ffb3cf9a | 12 | 窗口文本摘要 |
| src/entries/mcpTools.ts | dea04dbaf7 → b20d34ded9 | 121 → 123 | 共用即时枚举入口 |
| src/entries/pages.ts | 1af5d02e9a | 41 | 分阶段保存提示 |
| src/entries/runtime.ts | aac4cd448f | 37 | 仅缓存宿主适配器 |
| src/freefall.ts | 1d7dce9a0b → 9bf79ad461 | 155 → 157 | 两次即时核对与 PID 透传 |
| src/install.ts | 0aadec78fc | 86 | 版本和平台门槛 |
| src/live.ts | 78b0432cca | 220 | 常驻生命周期与结果去图 |
| src/live_media.py | 0f6ce6b397 | 138 | 原始区域、预算及临时文件 |
| src/live_target.py | ab14285dbe | 44 | 前台与鼠标命中保护 |
| src/live_windows.py | 892bf76b67 → f2560caa02 | 76 → 77 | 严格枚举不因标题跳过 |
| src/main.ts | 16a474b63b | 15 | 宿主退出清理 |
| src/mcp.ts | e7c39de5a7 | 24 | 进程独立单例 |
| src/page/index.html | 07848736e4 | 36 | 加载前禁用 |
| src/page/page.css | 92a512fae4 | 39 | 禁用态显示 |
| src/page/page.ts | d8e720c98b | 96 | 失败重试和消息过滤 |
| src/windows.ts | 087da05beb → 3218b86015 | 55 → 56 | 截图错误终止 |
| scripts/ControlProbe.cs | 1c29698c7f | 53 | 测试窗口记录真实事件 |
| scripts/benchmark-frame-offline.py | 新增 5b99277e79 | 62 | 合成画面配对对照 |
| scripts/benchmark-live-offline.mjs | 38b0440fba | 82 | 依赖第二轮快照 |
| scripts/benchmark.mjs | 809549c178 | 37 | 实机计时包含等待 |
| scripts/build.mjs | 95b6b12ae5 | 72 | 驱动及辅助模块打包 |
| scripts/control-test.mjs | 50155c9281 | 203 | 有真实输入和模型路径 |
| scripts/drive-protocol.mjs | 18da408528 | 74 | 单次宿主协议 |
| scripts/live-fixture.py | 667ba5af52 → 07c670ce79 | 316 → 329 | 记录独立常驻枚举事件 |
| scripts/live-offline.mjs | 84407a9d9f | 152 | 替身管道与故障时钟 |
| scripts/verify-adapter.mjs | a60d240c66 → 3ff03933c6 | 113 → 126 | 两条通道的成功与失败 |
| scripts/verify-capture-media.py | 3c86909b14 | 135 | 部分文件及关闭故障 |
| scripts/verify-capture-screen.mjs | 9e529127f8 | 70 | 并发与异常清理 |
| scripts/verify-commands.mjs | b9fc85146a | 35 | 验证 ID，不验证标题 |
| scripts/verify-control-adapter.py | 75c4afeb06 → 464d058596 | 193 → 202 | 无标题进程及取消 |
| scripts/verify-control-fixture.mjs | d82719344e → 8a75886f4e | 181 → 182 | 子进程隔离与截图错误策略 |
| scripts/verify-live-driver.py | 9ec77e78d6 → fe20f084d2 | 498 → 532 | 注入竞态、变像素和缓存上限 |
| scripts/verify-live-offline.mjs | fb4c710eb1 | 251 | 迟到回复、断管及强杀 |
| scripts/verify-live.mjs | 1a7c4f7893 | 105 | 含真实桌面捕获 |
| scripts/verify-market.mjs | 3cb5830b36 | 52 | 本地扫描器和预期复核项 |
| scripts/verify-pages.mjs | 8a5b47dd7d | 124 | 临时主目录和配置回读 |
| scripts/verify-release-offline.mjs | 740eb34a3f | 188 | 内存 API，不测试传输 |
| scripts/verify-settings-offline.mjs | 85f567eb0b | 398 | 存储并发、故障和设置页替身 |
