# antumi-plugin-freefall

面向助手的 Freefall 桌面控制插件（Windows x64）。

## 能力

- **windows**：枚举可见窗口（真实进程名、PID、最小化状态、标题）。
- **submit / status / tasks**：单应用后台控制任务（走插件内置 `adapter.py` 适配器与官方 `freefall-windows.exe --private`，dry-run / background）。
- **live/drive 长驻会话**（0.4.0 起）：插件内嵌 drive 客户端 `driver.py`，用 Freefall 内置 Python 启动本地 brain，
  自己当客户端推屏、解析并注入真实鼠标键盘输入（Freefall `WindowsBackend`）。
  - `liveStart`：启动长驻会话（Drive 模式）。一次启动，多次复用，不要每个动作都重启。
  - `liveAct`：批量发送命令行（move/click/drag/scroll/type/press/wait/open 等，坐标为整虚拟屏截图像素，最长边 1280）。
  - `liveMode`：dry-run（模拟）/ background / drive（真实输入）切换。
  - `liveObserve`：取最新帧与会话状态，验证上一步实际效果。
  - `liveStatus` / `liveStop`：状态与停止（停止时释放按住的鼠标/按键）。
- **capture**：整屏截图（辅助诊断）。

## 平台支持

- **Windows x64**：完整支持（submit 单应用任务 + live/drive 长驻会话）。
- **macOS**：支持 live/drive 长驻会话（Freefall 官方 Quartz 注入 + 截屏）。submit 单应用任务是 Windows 专属（freefall-windows.exe --private），macOS 上调用会报明确错误。窗口枚举与整屏截图命令目前是 Windows 实现，macOS 上会提示改用 liveObserve。
- **Linux**：暂不支持。Freefall 的 Linux 客户端（AppImage）没有 brain 内置的 Python 输入后端，插件无法注入输入；调用任何启动命令会得到明确报错。
## 配置（submit 路径）

适配器配置完全外部化，插件包只带示例 config.example.toml，不含任何真实端点或模型名：

1. 插件设置 freefallConfig 填配置文件绝对路径（推荐，多机各配各的）。
2. 或放到 Freefall 官方路径 ~/.config/freefall/config.toml。
3. 都没有时 submit 报清晰错误；live/drive 路径不受影响，无需配置。

配置里的 [adapter] 校验表锁定 endpoint/provider/effort/decider/stt，适配器运行时拒绝任何与校验表不符的配置，防止把画面和输入发给错误的服务。
## Freefall 版本兼容

- 本插件 **只在 Freefall Windows x64 0.3.0 上验证过**，安装检测会读取
  `<安装目录>/brain/python/Lib/site-packages/freefall/__init__.py` 的 `__version__`，
  非 0.3.0 直接拒绝启动。
- 0.3.0 协议要点（0.4.0 live/drive 依赖）：WS 会话 `session.create`（owner HMAC 回证）、
  二进制帧头 `>BdI`（kind=1 JPEG）、`computer.commands` 事件由客户端执行并回
  `computer.command.results`、Drive 需要 owner 或 `drive_allowed`。
- Freefall 升级后：若上述协议未变，只需把 `installation()` 里的版本检查放宽并回归测试；
  若变了，先更新 `driver.py` 再发版。
- `submit` 路径使用插件内置适配器 `adapter.py`（0.4.0 起不再依赖本机 `~/.config/freefall/antumi.py`，存在旧文件时作为兜底）；模型端点由配置决定。live/drive 路径不依赖模型与网络。

## 开发

```powershell
npm install
npm run check        # typecheck + build（产物 dist/plugin/ + dist/*.zip）
npm run test:control # submit 路径回归（需要 Unity 等目标窗口）
node scripts/verify-live.mjs   # live/drive 端到端（真实移动鼠标）
```


