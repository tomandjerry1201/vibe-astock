# scripts

- `scripts/init`(→ `orchestrator/src/init.ts`):幂等初始化,只生成产品自己的 `.local/` 私有层(目录 / `config.json` 骨架 / `.gitignore` 含 `.local/`),**不碰任何 Agent CLI 的用户目录与登录**;已有配置不改,`--force` 才改(先备份)。选项:`--python P` `--provider <id>`(`cli-claude` / `cli-codex` / `cli-codebuddy` 或 `providers/` 里的模板 id)`--force` `--json`。
- `scripts/doctor`(→ `orchestrator/src/doctor.ts`):体检——Node 版本 / 产品配置链 / v1 旧配置残留 / 本机订阅 Agent(Claude Code / Codex / WorkBuddy 是否安装并已登录)/ 后台默认 AI 来源 / 研究宪法 / 研究技能 / Python 与取数依赖 / calc 自检 / 注册表 / 数据根写权限 / `.gitignore` / 密钥扫描 / `api.token` 权限 / `--net` 数据源连通;每项 ok · warn · fail · skip + 中文修复提示;报告写 `.local/doctor/<时间>.json`(路径相对化、脱敏);`--net` 会把那次取数写到 `.local/mcp/doctor/`;退出码 0 全 ok / 2 只有 warn / 3 有 fail。选项:`--net` `--json` `--python P`。
- `scripts/setup`:macOS / Linux 一键安装。创建 `.venv`、安装两端依赖、初始化产品私有层、启用 Git 推送前密钥扫描钩子并运行体检；`--skip-doctor` 可跳过最后一步。
- `scripts/set-password`(→ `orchestrator/src/set_password.ts`):设置局域网单用户登录的用户名与密码(默认用户名 `admin`);密码从 stdin 读取,只保存 scrypt 哈希到 `<数据根>/auth.json`(权限 0600),每次设置会轮换会话密钥。
- `scripts/secret-scan.mjs`:Git 推送前密钥扫描。检查待推送提交新引入的文件、提交说明和标签说明,拦截 `oc_sk_` / Exa / `sk-` / AWS / GitHub / Slack / 私钥 / `.local/` / `.env` / `auth.json` / `exa-key.json` 等敏感内容;测试夹具里的明显占位符(含 `fixture` / `example` / `abcdef` / `0123456789` 等)不误报。可手动运行 `node scripts/secret-scan.mjs --tree`(当前 HEAD)、`--worktree`(当前工作树含未跟踪文件)或 `--all`(全部历史)。
- `scripts/install-hooks`:把仓库的 `core.hooksPath` 设为 `.githooks`,启用 `.githooks/pre-push`(推送前自动执行 `scripts/secret-scan.mjs --pre-push`;发现疑似密钥直接阻止推送,并只打印脱敏片段)。`scripts/setup` 会自动启用。
- `scripts/start`:macOS / Linux 一键启动。本机端口与安装状态预检通过后，同时管理 API 和浏览器界面，真实健康检查通过才打开页面（默认 `http://127.0.0.1:5940`）；`--no-open` 不自动打开浏览器，Ctrl+C 同时关闭两端。`VRA_LAN=1` 时页面监听所有网卡并启用了单用户登录门(见 `desktop/lan-auth.ts`),未设置登录密码会拒绝启动;配合 nginx 反代时可加 `VRA_LAN_HOST=127.0.0.1`(只监听回环)与 `VRA_BASE_PATH=/a/`(挂在 `/a/` 子路径),并用 `VRA_PUSH_LINK_BASE=https://<host>/a` 让提醒推送里的链接指向对外地址。systemd 开机自启模板见 [`deploy/vibe-astock.service`](../deploy/vibe-astock.service)。
  - 端口(`orchestrator/src/startup_ports.ts`):页面默认 5940、API 默认 8770;默认端口被占用或被系统保留(EACCES,Windows 的 Hyper-V / WSL 预留段)时按固定顺序找:先往后 20 个,再试 +1 万 / +2 万 / +3 万 / +4 万各 20 个(不进 49152 以上),都不行才让系统分配;顺序固定是为了同样的占用每次换到同一个地址(浏览器里存的模型 API 设置和对话记录按地址分开)。终端说明换到了哪个;默认页面端口和紧挨着的 20 个上已经开着本产品时提示直接打开它;页面监听所有网卡时回环地址也要空着;换访问链接(`--rotate-access`)时两个端口都不自动换。
  - `--port <端口>` / `--api-port <端口>`(或环境变量 `VRA_UI_PORT` / `VRA_API_PORT`):固定端口,不能用时直接报错、不擅自换。选好的端口经 `VRA_UI_PORT` / `VRA_API_PORT` 传给 Vite 和 API。
  - `--remote`:远程访问模式，给云端 Agent 部署在自己的云电脑上、再把链接发给使用者用(见 [AGENTS.md](../AGENTS.md) §3)。先 `vite build`，再由 `vite preview` 在 `0.0.0.0:5940`(或 `--port` 指定的端口;远程模式不自动换页面端口)对外;**每个请求**(页面、静态资源、`/api`)都要先过访问口令(`desktop/remote-access.ts`)，本机 API 仍只听回环地址(默认 `127.0.0.1:8770`)。口令来自环境变量 `VRA_ACCESS_TOKEN`，否则用 `.local/access.token`(首次生成、权限 600、重启沿用)。
  - `--public-url <地址>`:云平台给页面端口(默认 5940)分配的公网**根地址**，用来直接拼出发给使用者的链接;只收 http(s)、不能带子路径，公网 http 会警告。
  - `--rotate-access`:换一条新的访问链接(要先停掉正在运行的服务;新服务起来后旧链接立即失效;口令来自环境变量时拒绝，请改变量的值)。
  - 远程模式目前只支持 macOS / Linux。

两者都是非验收型辅助工具,不改变研究运行的状态机。

开发期回归与真实模型联调见 [开发验证说明](../docs/upstream/development-validation.md)：
先跑零模型测试，再用真实大脑验证主流程；不修改使用者的默认接入。

## Windows

- `scripts\\setup-windows.cmd`:创建 `.venv`、安装 Python/Node 依赖、初始化、启用 Git 推送前密钥扫描钩子并运行体检。
- `scripts\\start.cmd`:同时启动本机 API 与浏览器 UI；任一进程异常退出会立即报错，按 Ctrl+C 或 UI 进程退出时会用 `taskkill /T` 收掉两棵子进程树。
  端口规则同 `scripts/start`;固定端口用 `scripts\\start.cmd -Port 6940 -ApiPort 9770`。
- `scripts\\init.ps1` / `scripts\\doctor.ps1`:PowerShell 版的同名入口，不依赖 WSL、Git Bash 或 `/bin/sh`。
- `api.token` 会断开 NTFS ACL 继承，只授权当前 Windows 用户 SID；doctor 会读取真实 ACL，不用 Unix mode 假判。
