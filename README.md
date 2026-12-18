# antumi-plugin-freefall

面向助手的 Freefall 桌面控制插件。Windows 提供完整能力（单应用后台任务、live/drive 长驻会话、
窗口枚举、屏幕截图），macOS 支持 live/drive 会话，Linux 明确拒绝。需要 Freefall 0.3.0
（已在 Windows x64 验证），其他版本会拒绝启动。

## 能力

- **windows**：枚举可见窗口（真实进程名、PID、最小化状态、标题）。
- **submit / status / tasks**：单应用后台控制任务，走插件内置 adapter.py 适配器与官方
  freefall-windows.exe --private，支持 dry-run / background。
- **live/drive 长驻会话**（0.4.0 起）：插件内嵌 drive 客户端 driver.py，用 Freefall 内置 Python
  启动本地 brain，自己当客户端推屏、解析并注入真实鼠标键盘输入。
  - liveStart：启动长驻会话（Drive 模式）。一次启动，多次复用，不要每个动作都重启。
  - liveAct：批量发送命令行（move/click/drag/scroll/type/press/wait/open 等，
    坐标为整虚拟屏截图像素，最长边 1280）。
  - liveMode：dry-run（模拟）/ background / drive（真实输入）切换。
  - liveObserve：取最新帧的元数据（模式、帧序号、JPEG 大小），不含图像。
  - liveFrame：取最新帧的图像（MCP 图像内容块），看画面、找坐标、
    验证上一步实际效果都用它；坐标就是这张图的像素（最长边 1280）。
  - liveStatus / liveStop：状态与停止（停止时释放按住的鼠标/按键）。
- **capture**：整屏截图落盘（辅助诊断），返回文件路径与 live 坐标换算比例。

## 配置入口

两层配置，内容一致、保存位置不同：

1. 侧栏 Freefall 页面（0.4.1 起，推荐）：主窗口左侧栏点 Freefall 图标进入，
   可编辑 3 个字段并保存、测试连接。保存值写在 Antumi 插件数据里，插件命令优先使用。
2. 设置 - 插件 - Freefall 行菜单 - 设置：宿主画的 3 个字段表单
   （freefallExe / freefallConfig / freefallEndpoint），保存到宿主设置。

读取顺序：侧栏页面保存的值、插件设置、内置默认（自动查找安装、默认配置路径）。
设置窗口的左侧导航是宿主固定的，插件无法在其中加条目，侧栏页面是插件能提供的直达入口。

## 平台支持

- Windows x64：完整支持（submit 单应用任务 + live/drive 长驻会话 + 窗口枚举 + 截图）。
- macOS：live/drive 长驻会话（Freefall 官方 Quartz 注入 + 截屏）。submit 单应用任务是
  Windows 专属（freefall-windows.exe --private），macOS 调用会得到明确报错；
  窗口枚举与整屏截图命令目前是 Windows 实现，macOS 上提示改用 liveObserve。
- Linux：不支持。Freefall 的 Linux 客户端（AppImage）没有 brain 内置的 Python 输入后端，
  插件无法注入输入；调用任何启动命令会得到明确报错。

## 配置文件（submit 路径）

适配器配置完全外部化，插件包只带示例 config.example.toml，不含任何真实端点或模型名：

1. 侧栏页面或插件设置 freefallConfig 填配置文件绝对路径（推荐，多机各配各的）。
2. 或放到 Freefall 官方路径 ~/.config/freefall/config.toml。
3. 都没有时 submit 报清晰错误；live/drive 路径不受影响，无需配置。

配置里的 [adapter] 校验表锁定 endpoint/provider/effort/decider/stt，适配器运行时拒绝任何与
校验表不符的配置，防止把画面和输入发给错误的服务。

## Freefall 版本兼容

- 本插件只在 Freefall Windows x64 0.3.0 上验证过，安装检测会读取
  安装目录 brain/python/Lib/site-packages/freefall/__init__.py 的 __version__，
  非 0.3.0 直接拒绝启动。
- 0.3.0 协议要点（0.4.0 live/drive 依赖）：WS 会话 session.create（owner HMAC 回证）、
  二进制帧头 BdI（kind=1 JPEG）、computer.commands 事件由客户端执行并回
  computer.command.results、Drive 需要 owner 或 drive_allowed。
- Freefall 升级后：若上述协议未变，只需放宽 src/install.ts 里的版本检查并回归测试；
  若变了，先更新 src/driver.py 再发版。
- submit 路径使用插件内置适配器，模型端点由配置决定；
  live/drive 路径不依赖模型与网络。

## 代码结构

    src/
      main.ts           Antumi 插件入口：声明 pages + commands，注册退出清理
      mcp.ts            MCP 服务入口：注册 freefall_control 工具
      entries/          两个入口共享的装配层
        commands.ts     插件命令实现（id 与 manifest 对应）
        pages.ts        侧栏设置页的 getSettings / saveSettings / testConnection
        mcpTools.ts     MCP 工具注册表
        runtime.ts      引擎缓存、live 会话句柄、notice 包装、退出清理
        format.ts       窗口列表的文本摘要
      backend/          桌面控制核心（无 UI 概念）
        desktop.ts      submit 引擎构建与连接测试
        screenshot.ts   整屏截图落盘
      config/
        store.ts        配置读取/校验/保存（页面存储与插件设置的合并规则）
      freefall.ts       Desktop 引擎（MCP 客户端包装 submit 路径）
      live.ts           LiveDrive 长驻会话（driver.py 的 Node 侧）
      install.ts        安装探测与版本校验（Windows / macOS / Linux 分支）
      windows.ts        Win32 窗口枚举与 PowerShell 截图
      page/             侧栏设置页 UI（IIFE 打包）
      driver.py         live/drive 驱动（跑在 Freefall 内置 Python 里）
      adapter.py        submit 适配器（MCP server + 一次性 vision 客户端）

依赖方向：entries 引用 config 和 backend，config 不依赖任何引擎，backend 只引用核心模块。

## 开发

    npm install
    npm run check                    # typecheck + build（产物 dist/plugin/ + dist/*.zip）
    npm run test:control             # submit 路径回归（真实窗口控制，需要 .NET Framework）
    node scripts/verify-adapter.mjs  # submit 适配器连接回归
    node scripts/verify-live.mjs     # live/drive 端到端（真实移动鼠标）
    node scripts/verify-pages.mjs    # 侧栏设置页协议回归（无需 UI）

## 发布

正式版本走 GitHub Actions：

1. 把 package.json 与 manifest.json 的版本一起升到新值，提交并推送。
2. 推送匹配版本的标签，例如 v0.4.1 对应 0.4.1：

       git tag v0.4.1
       git push origin v0.4.1

3. Release 工作流在 ubuntu-latest 上 npm ci + npm run check，校验标签与版本一致，
   生成 SHA-256，创建正式 Release 并上传插件 ZIP 与 .sha256。检查通过后直接发布，
   无需人工确认；Antumi 只把正式 Release 当作安装源（跳过草稿与预发布）。

日常 CI（ci.yml）在 push 到 main 和 PR 时只跑 npm ci + npm run check，不发布任何东西。
