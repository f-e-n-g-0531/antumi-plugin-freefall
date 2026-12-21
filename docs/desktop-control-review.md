# 桌面控制复核记录

2026-12-21，插件 0.5.0 本地工作树，基于 3b005a2。Windows x64，Freefall 0.3.0，Node 26.15.0，双显示器。Windows 前台控制通过下列测试，整体排查仍有开放项。

## 复核范围

通过 Antumi 列出并读取当时可见的 49 条会话记录，按通用控制需求整理。历史接口不提供工具输出，不能证明每次旧故障的根因。旧管道失效、更新源超时和目标应用内逻辑分别归入宿主、分发和业务问题。对插件检查重复启动、窗口定位、拖动、热键、用户中断、反馈延迟、后台权限、配置和数据去向。没有将其他控制工具的失效归因于 Freefall。

逐文件通读 src 的 24 个文件、scripts 的 9 个文件及两个工作流，另核查清单、构建配置和说明。下表记录本次工作树文件的 SHA-256 前 16 位。第三方依赖实现和生成的打包代码不属于插件自有源码。锁文件按生成数据处理，解析全部 147 条依赖，检查版本、来源、完整性字段和安装脚本标记，未逐行人工通读锁文件。包声明 MIT 与 LICENSE 的 Apache 2.0 不一致，保留原状，未自行更换授权。

## 可复现测试

所有操作通过构建产物的 MCP 入口执行。测试窗只生成控件并记录事件。前台测试会占用真实键鼠。计时单位为毫秒，偶数次取中间两项均值，单次结果仅供参考。

| 工作 | 次数 | 优化前 | 优化后 |
| --- | ---: | ---: | ---: |
| 冷启动枚举窗口 | 1 | 5230.05 | 151.52 |
| 启动并停止 | 3 | 3857.36 | 743.10 |
| 启动至首帧 | 1 | 860.49 | 622.59 |
| 常驻枚举窗口 | 3 | 5341.65 | 2.16 |
| 只取状态 | 11 | 2.46 | 1.12 |
| 模拟操作并取帧 | 7 | 665.58 | 233.48 |
| 同屏双窗口真实操作 | 6 | 658.45 | 496.83 |
| 双屏真实操作 | 6 | 无对应接口 | 480.66 |

对照为本轮优化前的本地 0.5.0，非已发布版。两个包的 SHA-256 分别为 `24A22EF2BF34932F3AD490C593A4967F525FB320904F1939C9B67675B434CA20` 和 `9547BBE9FDE1AC48866C6354A34FE26C3748623924743F326B7E75DB8F90F8AA`。ZIP 包含 12 项，已逐项比对 dist/plugin 及检查本机标识。哈希对应当次产物，重新打包时间戳可能变化。

模拟批次包含移动、100 ms 等待、再次移动、100 ms 稳定等待和取帧。真实批次交替操作同进程两个独立窗口，计时覆盖点击输入框、等待 100 ms、Ctrl+A、输入 8 个字符、点击应用、稳定等待 100 ms、取帧及读取控件记录。屏幕选择、窗口发现、拖动、滚轮和故意指定错误句柄的检查另行执行，未计入。旧版只核对进程，新版同时核对窗口。旧文本框首次验证出现插入而非替换，测试窗改为收到 Ctrl+A 才明确全选，两版均使用相同处理逻辑。帧检查只验证有新的图像，业务结果以控件落盘为准。

运行 `npm run check`，再运行 test:host、test:live、test:drive、test:windows、test:displays 和 benchmark 对应的 npm 脚本。保留初版解压目录时可用 `node scripts/control-test.mjs --pair --baseline` 和 `node scripts/benchmark.mjs dist/review-original/mcp.mjs` 对照。原始耗时如下。

| 测项 | 优化前 | 优化后 |
| --- | --- | --- |
| windows cold | 5230.05 | 151.52 |
| start | 3855.78, 3857.36, 3868.9 | 788.69, 743.1, 740.02 |
| start to first frame | 860.49 | 622.59 |
| windows live | 4828.61, 5341.65, 5399.25 | 5.48, 2.16, 2.02 |
| observe | 3.49, 2.58, 2.27, 2.02, 1.91, 2.29, 2.77, 2.93, 2.21, 2.46, 2.75 | 1.27, 1.14, 1.03, 1.15, 1.45, 1.18, 1.05, 0.95, 1.12, 1.03, 0.97 |
| batch | 419, 665.91, 655.63, 664.56, 677.11, 690.49, 665.58 | 229.49, 232.98, 234.97, 234.41, 233.48, 251.2, 229.65 |
| 双窗口真实输入 | 599.81, 670.02, 669.27, 664.49, 628.88, 652.4 | 492.27, 517.61, 501.39, 488.34, 491.15, 506.52 |
| 双屏真实输入 | 无 | 501.39, 501.37, 488, 473.32, 467.82, 468.26 |

## 风险和核实结果

| 范围 | 证据和结论 |
| --- | --- |
| 启动与退出 | test:live 验证并发启动、启动期间停止、并发停止及重启。常驻复用进程，停止时保留当前连接所需信息。回归结束未发现该测试目录的驱动残留。 |
| 窗口发现 | test:windows 验证按进程和标题筛选以及前台状态。常驻时直接调用 Win32，独立枚举依赖内置 Python。受限进程可能没有进程名，不能用于按名称提交。 |
| 错误目标 | test:live 拦截错误 PID。两个双窗口用例每轮各拒绝 6 次错误 HWND 键盘输入和 6 次错误 HWND 点击。拖动和滚轮分别核对实际控件事件。 |
| 批次一致性 | test:live 拒绝错误语法、无 PID 的句柄、未配对 hold 和预计超过时限的请求。执行中切模式被拒绝。返回新帧，状态缓存无图片。 |
| 确认与恢复 | test:drive 验证 Enter 确认被拒绝，之后点击生效。普通 Esc 可发送，测试用持续按下的 Esc 触发中断，原批次未写文件，恢复后点击生效。liveStop 打断等待，超过原定时间仍无追加点击。 |
| 多屏与录制 | test:displays 验证两屏键鼠。test:live 验证越界屏幕、录制期间切屏被拒绝、PNG 尺寸与 GIF 16 帧。未上传录制内容。 |
| 配置 | test:host 模拟宿主存储及独立 MCP，核对逐字段合并、保存、回读、拒绝 HTTP 与含身份信息的地址、启动时使用指定安装路径。测试使用临时用户目录。 |
| 模型服务 | 本地连接、复用、停止通过。使用示例 TOML 离线检查地址不一致、HTTP、带身份信息或查询参数的地址均被拒绝。没有调用外部模型。 |
| 宿主生命周期 | 宿主规范规定单次命令没有共享内存。test:host 通过真正的 main 入口验证 listTasks 与 listWindows。长驻操作在同一 MCP 服务完成。清除命令端缓存时请求关闭旧适配器。 |

## 开放项

- 仅在 Windows x64 实测。macOS 的安装布局、Quartz、Retina 与屏幕权限，以及 Linux 拒绝路径缺少对应系统实机证据。
- 真实后台任务需要向外部模型发送窗口内容，本次未运行 test:control。客户端最终按名称定位，双重 PID 检查不能消除提交后进程变化。提权窗口、最小化窗口和特殊捕获窗口未重测。
- 前台检查与输入非原子操作。长文本分段中、拖动途中仍可能发生焦点变化。Esc 轮询可能漏掉短按。未覆盖不同进程之间的文件拖放、热插拔屏幕、硬超时和强杀期间的按键释放或大文件编码。
- 配置文件按系统用户共享，宿主存储与文件之间没有跨存储事务。当前测试未覆盖保存过程中的磁盘故障、宿主实际安装更新、崩溃清理和多实例同时写入。

## 文件清单

| 文件 | SHA-256 前缀 |
| --- | --- |
| `scripts/benchmark.mjs` | `0C651A74E2122E8B` |
| `src/config/profile.ts` | `A773F6CC38B1C7D9` |
| `src/live_media.py` | `881D53F745EF648D` |
| `src/live_target.py` | `2345C3B322899BC2` |
| `src/live_windows.py` | `CD2D43E4B52C7BA4` |
| `.github/workflows/ci.yml` | `90B81B1AE2A4600C` |
| `.github/workflows/release.yml` | `B4D3F4C06368A45B` |
| `.gitignore` | `EFF91733E83D4BEA` |
| `LICENSE` | `1EB85FC97224598D` |
| `README.md` | `777876D71840E29E` |
| `manifest.json` | `CCB88A722CFE9007` |
| `package-lock.json` | `6DFD0A853A91D23C` |
| `package.json` | `0894E99895C1FCF3` |
| `scripts/ControlProbe.cs` | `47067E1FD8738CC0` |
| `scripts/build.mjs` | `2DEBA428B19B34DF` |
| `scripts/control-test.mjs` | `E1B14DFDD4ACE96B` |
| `scripts/drive-protocol.mjs` | `77371293562E4125` |
| `scripts/verify-adapter.mjs` | `83A797520E7D48E4` |
| `scripts/verify-commands.mjs` | `3CC70B7FABE952A8` |
| `scripts/verify-live.mjs` | `FF0390F063D927A7` |
| `scripts/verify-pages.mjs` | `364BEACE13600F25` |
| `src/adapter.py` | `BA38FE41BFC5DABD` |
| `src/backend/desktop.ts` | `C6E4707696A0B955` |
| `src/backend/screenshot.ts` | `92C1398751D2C644` |
| `src/config.example.toml` | `7C3B3B8AD5B7DA48` |
| `src/config/store.ts` | `A0B14969CEF537CB` |
| `src/driver.py` | `32558CEE8E8E9123` |
| `src/entries/commands.ts` | `DFB1CA958880B537` |
| `src/entries/format.ts` | `1EDCAD9FBBCD8CAA` |
| `src/entries/mcpTools.ts` | `5D8A75EABEBC7AB3` |
| `src/entries/pages.ts` | `C29F8D150AFC1E54` |
| `src/entries/runtime.ts` | `0E0A8B6F2D884BF0` |
| `src/freefall.ts` | `E72DD4A196977C19` |
| `src/install.ts` | `88442549324415E7` |
| `src/live.ts` | `998BE8978CBE287F` |
| `src/main.ts` | `595CCB2B3AFD6721` |
| `src/mcp.ts` | `55A37D087D498F5E` |
| `src/page/index.html` | `C3BA25EE0CE9DFFB` |
| `src/page/page.css` | `A7106C7AFDE89DA5` |
| `src/page/page.ts` | `A89DDA59F7E52F43` |
| `src/windows.ts` | `429B5A2E9D02AE9D` |
| `tsconfig.json` | `F5295765719CA641` |
| `tsconfig.page.json` | `621A0BB8CB976541` |
