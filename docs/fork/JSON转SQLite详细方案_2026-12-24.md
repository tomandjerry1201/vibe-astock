# 本地数据层 JSON → SQLite 详细改造方案

- 日期：2026-12-24
- 状态：方案设计（未开始实施）
- 关联文档：`docs/fork/历史数据包与交割单导入方案_2026-12-24.md`
- 技术选型：Node 内置 `node:sqlite`（`DatabaseSync`），库文件 `<dataRoot>/data.sqlite3`

## 1. 目标与非目标

### 1.1 目标

1. 把 `.local/` 下分散的 JSON 应用数据统一存入 SQLite，减少文件锁、碎片化落盘、跨文件非原子写和损坏风险。
2. **对外接口零改动**：
   - HTTP API 的路径、方法、请求体、查询参数、响应 JSON 结构、错误码保持兼容；
   - MCP 工具名、参数、返回结构保持兼容；
   - desktop 前端调用的 `backend.ts` / `api.ts` 方法签名与返回类型保持兼容；
   - `service.ts` 及各领域模块对外导出的函数签名保持兼容。
3. 只替换存储实现，不改变业务口径：
   - 15 种台账种类与字段规则不变；
   - `hiddenFromAssistant` 隐私边界不变（交易流水、持仓等仍不进入 AI / MCP）；
   - 快照的 TTL / 失败不落盘 / key 规则不变；
   - 审计链的哈希算法、序号连续性、追加语义与「改不动」检测不变；
   - 个人模型 API Key 仍只存在浏览器 `localStorage`，不进后端数据库。
4. 保留可回滚路径：旧 JSON 文件不立即删除，迁移前自动备份，旧数据可恢复/导出。

### 1.2 非目标：继续留在文件系统的内容

以下数据不进入应用主库，继续保持文件：

| 路径 | 原因 |
|---|---|
| `.local/runs/<run-id>/` 全部运行产物（含 `manifest.json` / `events.jsonl` / `raw/` / `fetch/` / `calcs/` / `stages/` / `.vibe/`） | 方法论宪法 §4 磁盘契约；Python `calc`/`backtest` 按 `--run-dir` 读取 `raw/`、写 `calcs/`；`raw_hashes`、审计封存、报告下载、TOCTOU 校验、受控工具虚拟路径（`stages/x.json`、`report.md`）均基于文件；体量大、不可变、自包含 |
| `.local/knowledge/reports/` 中的原件与提取正文 | 用户上传的二进制/大文本文件；接口返回下载内容/预览路径；保留文件更简单，DB 只存索引 |
| `.local/mcp/<session>/fetch|raw/`、`.local/chat-web/*.md|*.json` | 取数/网页原始产物，证据 `raw_ref` 与 MCP 返回引用文件路径，属于审计与原始证据 |
| `.local/logs/<run-id>.log` | 子进程原始 stdout/stderr 日志，与 run 目录配套 |
| `.local/history/`（历史数据包与派生库） | 约 1.9GB 大表，独立库、独立备份、独立校验；不随应用日常备份膨胀 |
| `.local/config.json`、`api.token`、`access.token`、`auth.json`、`exa-key.json`、`sec-contact.json`、`providers/*.json` | 启动早期、Vite 代理、鉴权与取数环境变量需要读取；密钥/凭据与业务库分离；保持受限文件权限 |
| 生成型报告文件（`.md`/`.html`/`.log`：报告对比、批次摘要、hardtest 摘要、provider-matrix 摘要、alerts 对比、知识层 Markdown）以及 `.local/hardtests/_fixture/` | 人类可读产物 / 运行种子夹具，保留文件；对应的结构化 JSON 可选迁入 SQLite（见 P3） |
| `.local/import/<batch>/` | `ingest.ts` 的临时上传暂存目录，在 `finally` 中删除，不是持久存储 |
| 浏览器 `localStorage` | 模型 API Key、界面偏好按产品纪律只留浏览器 |

> 说明：旧文件锁/租约（`ledger/<kind>.json.lock`、通知 `tick.lock`、温度计 `.lock/`）不是业务数据，迁移后由 SQLite 事务或租约表替代，不再保留文件锁实现。

> 说明：`knowledge/companies/*.md` 与 `alerts/*.md` 这类人类可读报告是否入库见 §4.6，本方案默认保留 Markdown 文件，只把 JSON 索引/元数据入库。

## 2. 为什么可以做到「API 不变」

### 2.1 接口分层

当前存储访问集中在少数模块，HTTP/MCP 层不直接操作文件：

```
desktop 前端
  └─ backend.ts / api.ts ──HTTP──▶ orchestrator/src/api.ts
                                      └─ service.ts / finance/*_view.ts / notify.ts / ...
                                           └─ 存储模块（ledger.ts / snapshot.ts / notify.ts / report_library.ts / thermo_history.ts / shortline/*.ts ...）
                                                └─ .local/**/*.json   ← 只替换这一层
```

因此改造原则是：

- **保留所有 HTTP 路由与响应字段**；
- **保留 `service.ts` 暴露给 `api.ts` 的函数**；
- **保留存储模块对内的函数导出与返回结构**；
- 只在存储模块内部把 `fs` 读写换成 SQLite 查询；
- 不把数据库表结构、SQL、连接对象暴露给 `api.ts`、前端或 MCP。

### 2.2 会保持不变的代表性接口

| 领域 | 兼容的函数/接口层 | 说明 |
|---|---|---|
| 台账 | `service.ts` 的 `ledgerKinds / ledgerList / ledgerSnapshot / ledgerUpsert / ledgerInsertMany / ledgerReplace / ledgerRemove / ledgerCheck`，以及 `POST /ledger/...` 系列 | 返回的 `LedgerRecord` 形状不变 |
| 快照/取数 | `snapshot.ts` 的 `readSnapshot / writeSnapshot / listSnapshots / snapshotKey / snapshotUsable`，`service.ts` 的 `fetchEndpoint` | 响应仍含 `cached`、`fetched_at`、`envelope`、`out_dir` 等 |
| 交易日志/持仓 | `finance/holdings_view.ts` 的 `holdingsImportPreview / importTrades / holdingsAct` 等，`/view/holdings` | `ImportPreviewRow`、`ImportResult { backup, imported, ids }` 结构不变；`backup` 仍为字符串（语义改为数据库备份标识，或保留同格式名称） |
| 审计链 | `auditVerify / auditRegister / auditCheckHead`、`/audit/...` | 返回结构保持不变 |
| 通知/收件箱 | `notify.ts` 的 `loadSettings / saveSettings / inbox / state` 函数与 `/notify/...`、`/inbox/...` | `Settings / State / InboxItem` 结构不变 |
| 资料库 | `report_library.ts` 的 `list / upload / delete / preview / search / download`，`/reports/...` | `ReportRecord`、搜索结果、下载响应不变；原件/正文仍为文件 |
| 知识层 | `knowledge.ts` 的 `recallKnowledge / archiveKnowledge`，`/knowledge/...` | 若保留 Markdown 文件，`knowledge_recalled.path` 语义不变 |
| 热力/温度计 | `thermo_history.ts`、`service.ts` 的 `thermoSeries` | 观测结构和排序不变 |
| 短线 | `shortline/intraday.ts`、`shortline/watch.ts`、`/view/...` | 快照 payload 与告警返回结构不变 |
| 运行 | `runs/<run-id>/` 不迁移；`listRuns / compareRuns / getReport / getEvidence` 行为不变 | 最多新增可重建的 `runs_index` 缓存；API 不变 |
| MCP | `assistant_tools_mcp.ts`、`assistant_bridge.ts`、`run_tools_mcp.ts`、`ingest_tools_mcp.ts` | 工具注册与参数/输出不变 |

### 2.3 少量必须显式处理的兼容点

这些字段不属于「API 结构变化」，但实现时需明确：

1. **`backup` 字符串**（如 `ledger/持仓迁移备份-2026-10-09`）：
   - 保持响应字段为字符串，不改为对象；
   - 方案 A（推荐）：`ledger_backups.id` 直接存同名标签（`持仓迁移备份-2026-10-09`），`backup()` 返回该标签/或保持 `ledger/持仓迁移备份-...` 形式的备份标识，前端现有 API 类型不变；**需要同步调整前端文案**（Portfolio / VaImportCard / TradeCsvImport 中「目录路径」语义改为「本机数据库备份标识」），并提供 `scripts/export-ledger-backup.ts` 按标识导出 JSON 供人工恢复；
   - 方案 B：数据库备份文件放在 `.local/backups/<名称>/`，返回相对路径字符串，保留真实路径语义但增加少量备份文件；
   - 实施前确认，默认采用 A + 文案更新 + 导出脚本来保证可恢复性。
2. **运行目录、报告原件、资料库文件、MCP raw 文件路径**：继续是真实文件路径，响应里的 `path` / `raw_ref` / `out_dir` 保持原样。
3. **`corrupt` 类错误码**：SQLite 打不开或库损坏时仍映射为现有 `LedgerError("corrupt", ...)` / `ServiceError("notify_file_corrupt", ...)` 等，文案告知用户备份与恢复方法。
4. **并发锁语义**：`withLock` 的文件锁实现改为 SQLite 事务；对仍依赖旧文件锁的调用方逐个迁移，不保留双锁。

### 2.4 HTTP / MCP / 前端接口盘点结论

已完成 `orchestrator/src/api.ts`、`service.ts`、`desktop/src/verticals/finance/lib/backend.ts`、`api.ts` 与 MCP 工具面的只读盘点。结论：**所有 HTTP 路径、方法、请求参数、响应 JSON 形状、MCP 工具名与参数都可以保持不变**；只有「备份路径文案」需要 UI 文案适配（见 §2.3）。

#### 路由分组（`orchestrator/src/api.ts`）

| 分组 | 路径 | 存储相关字段/适配点 |
|---|---|---|
| 系统/认证/设置 | `GET /login`、`/ui`、`/ui/runs/:id`、`/health`、`GET /product`、`GET|POST /update`、`GET /local-agents`、`POST /local-agents/codebuddy/path`、`GET|POST /settings/:id`、`POST /settings/:id/test`、`GET /endpoints` | `/product` 暴露 `paths.data_root/python`（保持）；settings 返回 `source/masked/valid`（密钥仍可留文件或迁 `kv`，响应不变） |
| 取数/快照/页面 | `POST /fetch`、`GET|POST /page/:query`、`GET /series/:endpoint`、`GET /tools`、`POST /tool/:name`、`POST /guided-tool/:name` | `out_dir`（相对 `mcp/<session>`）、`envelope.evidence[].raw_ref`、`observations[].raw_ref` 均继续指向文件；`snapshots.payload` 中缓存的 `out_dir` 回放语义不变 |
| 研究/运行 | `POST /research`、`POST /research/cancel`、`DELETE /runs/:id`、`GET /runs`、`GET /alerts`、`GET /runs/:id/{status,report,compare,evidence,manifest,viewer}` | `run_dir` / `log` / `viewer` / `raw_ref` / manifest 中绝对路径 / `last_events` 中的运行配置——因为 runs 目录保留文件，全部不变 |
| 资料库 | `GET|POST /reports`、`POST /reports/:id/delete`、`GET /reports/:id/{download,preview}` | `ReportSummary` 与下载流不变；仅 `manifest.json` 索引改表，文件保留 |
| 台账 | `GET /ledger`、`GET /ledger/:kind`、`POST /ledger/:kind`、`POST /ledger/:kind/delete` | `kinds/labels/records/issues` 不变；损坏错误码保留，文案从 `<kind>.json` 改为数据库语义 |
| 审计 | `GET /audit`、`POST /audit/register`、`POST /audit/check-head` | `entries/head/head_text/chain_ok/problems/issues[].files/consistent` 不变；`files` 仍是 run 内相对路径 |
| 通知 | `GET /notify`、`POST /notify/:action` | `scheduler/jobs/settings(掩码)/inbox` 不变；损坏错误码保留、文案调整 |
| 视图 `/view/:id` | holdings、va_import、shortline_intraday、shortline_watch、journal* 及其它短线/研究视图 | 仅 `backup` 字符串语义需按 §2.3 处理；`va_import` 的 `default_dir`/`dir` 是旧版外部数据目录，保持原样；其余视图响应无路径 |
| 知识/对话/导入/辩论 | `GET /knowledge/:market/:symbol`、`POST /chat`、`POST /chat/confirm-research`、`POST /translate-headlines`、`POST /llm-probe`、`POST /import`、`POST /debate`、`POST /debate/:id/advance`、`POST /tasks`、`POST /tasks/resume` | 知识 `path` 保持 `.md` 路径（方案 A）；`/import` 的 `dir` 兼容字段保留（文件已临时清理）；任务结果内嵌 `out_dir`/`raw_ref`/`viewer` 形状保持 |

#### MCP / 助手工具

- `service.ts assistantTools`、`mcp.ts`、`assistant_bridge.ts`、`assistant_tools_mcp.ts`、`ingest_tools_mcp.ts`、`run_tools_mcp.ts` 的工具名、参数、schema 保持不变。
- 工具输出中暴露的 `out_dir`、`raw_ref`、`archive_ref`、`viewer`、`run_dir`、`log`、`path` 均继续对应现有文件布局；`read_ledger` 继续过滤 `hiddenFromAssistant` 六类并返回 `withheld`。
- `run_tools_mcp` 的虚拟文件路径（`stages/<stage>.json`、`report.md`、`fetch/*.json` 等）依赖 runs 目录文件契约，本方案不改 runs，因此不变。
- `ingest_tools_mcp` 依赖 `VRA_INGEST_DIR` 临时暂存文件，保持文件方式。

#### 前端实际读取的存储字段

审计前端调用点后确认，页面实际读取的存储相关字段只有：

- `backup`（`Portfolio.tsx`、`VaImportCard.tsx`、`TradeCsvImport.tsx`、`lib/api.ts`）；
- `/product` 的 `paths.data_root`、`paths.python`（`Settings.tsx`）；
- `va_import` 的 `default_dir` / `dir`（`VaImportCard.tsx`）；
- `raw_ref` / `out_dir` / `viewer` 等主要停留在类型层或由后端内部解析，页面未渲染真实路径。

因此前端改动面极小：只有 `backup` 展示文案与恢复说明需要同步调整，API 类型无需改。

### 2.5 迁移影响分级

| 等级 | 范围 | 处理 |
|---|---|---|
| **A. 零响应变化** | 台账、通知、审计、资料库、知识层（保留 .md）、温度计、短线视图、取数/快照、运行/报告/证据、MCP 工具 | 只替换存储模块内部；契约测试保证 |
| **B. 响应字段不变但语义/文案调整** | 持仓/旧版导入的 `backup` 字符串（目录路径 → 数据库备份标签）及前端提示文案；台账/通知/资料库损坏错误文案 | 字段类型/名称不变；更新 UI 文案与错误文案；保留相同格式的备份标签；提供导出脚本 |
| **C. 明确不迁移，保持原文件** | runs 全目录、报告原件/提取正文、MCP 取数/chat-web 产物、配置/凭据/启动文件、浏览器 localStorage、历史数据包独立库 | 接口和路径均不变 |

## 3. 数据库基础设施设计

### 3.1 文件位置与权限

- 主库：`<dataRoot>/data.sqlite3`
- 伴随文件：`data.sqlite3-wal`、`data.sqlite3-shm`
- 目录 `.local/` 与文件权限：主库与 WAL 文件 `0600`，目录 `0700`；打开前用 `lstat` 拒绝符号链接（沿用 `linkFree`/`NOFOLLOW_FLAG` 口径）。
- 启动 `PRAGMA quick_check`；损坏时拒绝写入并保留原文件，提示从 `.local/backups/` 恢复。
- 数据库版本：`PRAGMA user_version`（整数，migration 版本）。
  - 代码版本 < 数据库版本 → 拒绝启动，提示「数据库是更新版本创建的，请升级程序」，防止旧代码损坏新库。
  - 代码版本 > 数据库版本 → 按顺序执行 migration，每个 migration 在事务内完成。

### 3.2 连接与 PRAGMA

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

- `orchestrator/src/db.ts` 提供：
  - `openDb(dataRoot)`：按 `realpath(dataRoot)` 缓存单例连接；测试专用 `closeDb(dataRoot)` / `resetDbForTests()`；
  - `migrateDb(db)`：执行 migration 列表，记录/校验 `user_version`；
  - `tx(db, fn)`：`BEGIN IMMEDIATE` → `fn` → `COMMIT`；异常 `ROLLBACK`；对 `SQLITE_BUSY` 做有限重试；
  - `backupDb(dataRoot, dest)`：用 `node:sqlite` 的 `backup()`（Node 22.16+ / 24）或 `VACUUM INTO`；
  - `integrityCheck(dataRoot)`：`PRAGMA quick_check`。
- 多进程（API 服务、`run.ts` 研究子进程、CLI/MCP）共享同一库：SQLite WAL 支持多读单写；写事务保持短小，**事务内绝不等待网络、不调用模型、不运行取数子进程**。
- 若 `.local` 位于不支持 WAL 的文件系统（部分网络盘/同步盘），启动时检测失败并回退 `DELETE` journal 模式，日志说明。

### 3.3 表结构（v1）

#### 3.3.1 元数据与通用 KV

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL
) STRICT;
```

用途：`kv` 存小型非密钥状态（`update.json`、`agent-paths.json`、`sec-contact.json` 等可迁入项）；迁移标记 `meta.imported_from_json`、`meta.storage_version`。

#### 3.3.2 台账

```sql
CREATE TABLE ledger_records (
  kind       TEXT NOT NULL,
  id         TEXT NOT NULL,
  symbol     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  PRIMARY KEY (kind, id)
) STRICT;

CREATE INDEX idx_ledger_kind_symbol ON ledger_records(kind, symbol);
CREATE INDEX idx_ledger_kind_updated ON ledger_records(kind, updated_at);
-- 按业务查询需要补充表达式索引，例如：
-- CREATE INDEX idx_ledger_criterion_due ON ledger_records(json_extract(data,'$.due')) WHERE kind='criterion';
-- CREATE INDEX idx_ledger_verification_date ON ledger_records(json_extract(data,'$.date')) WHERE kind='verification';
```

- `data` 保存去掉 `id/kind/created_at/updated_at` 后的字段；读时重组为原 `LedgerRecord`。
- 领域字段仍由现有 AJV schema（`ledger_kinds.ts` + `plugin.ts`）校验，数据库只做 JSON 有效性兜底；避免 15 张宽表与插件契约重复维护。
- 15 种 kind 不变：`closed_position / trade / position / thesis / criterion / watch / note / verification / regime_event / shortline_review / shortline_weekly_review / journal_tag / journal_settings / mode_card / action`。
- 保持 `insertRecords` 的两条语义：
  - 整批校验、全写或全不写；
  - 同一批 `created_at` 按输入顺序逐条 +1ms。
- `upsertRecord` 的「同 id 更新/否则新增」、`replaceRecords` 的整组替换、`removeRecord` 的删除全部在事务内完成；不再需要 `saveVerified` 回读（SQLite 写成功即持久，但仍保留应用层校验）。
- 台账备份迁移为：

```sql
CREATE TABLE ledger_backups (
  id         TEXT PRIMARY KEY,          -- 沿用旧标签，如 持仓迁移备份-2026-10-09
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload))  -- { kind: [LedgerRecord, ...] }
) STRICT;
```

- 持仓迁移/旧版导入流程改为「先写 `ledger_backups`，再在同/后续事务写台账」，避免原「复制文件后中途失败」的中间态；返回的 `backup` 字符串保持不变。
- 删除 / 修改 / 新增台账后仍走 `audit_chain` 登记（见下）。

#### 3.3.3 审计链

```sql
CREATE TABLE audit_chain (
  seq     INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('run','ledger')),
  ref     TEXT NOT NULL,
  action  TEXT NOT NULL,
  content TEXT,
  files   TEXT CHECK (files IS NULL OR json_valid(files)),
  prev    TEXT NOT NULL,
  hash    TEXT NOT NULL UNIQUE
) STRICT;
```

- `appendAudit` 在 `BEGIN IMMEDIATE` 事务内读取最后一条的 `seq/hash`，计算并插入新行；并发进程由 SQLite 写锁串行化，避免「同号」问题。
- `verifyAudit / parseChain / checkHead` 从表读取并复用现有校验算法（`canonicalJson`、`entryHash`、`GENESIS` 不变）。
- 保留原语义：审计登记失败不阻塞台账保存（调用方吞错只记日志）；`run` 封存仍针对 runs 文件，只把登记行写入 `audit_chain`。
- 测试中模拟篡改：直接 `UPDATE audit_chain` 或通过测试辅助连接破坏行，验证 `verifyAudit` 报错；生产代码不提供修改/删除方法。

#### 3.3.4 快照缓存

```sql
CREATE TABLE snapshots (
  key            TEXT PRIMARY KEY,
  endpoint       TEXT NOT NULL,
  symbol         TEXT NOT NULL,
  fetched_at     TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  payload        TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

CREATE INDEX idx_snapshots_endpoint_symbol ON snapshots(endpoint, symbol);
CREATE INDEX idx_snapshots_fetched_at ON snapshots(fetched_at);
```

- 保留现有 `snapshotKey`（endpoint + symbol + 规范化 args 的 SHA-256 前 12 位）、内存 TTL、single-flight、`snapshotUsable` 逻辑。
- `schema_version` 不一致的旧行读取时视为过期（可删除/等待覆盖）。
- 大 payload 仍为 JSON 文本；若后续体积增长，可在不改接口的前提下改为压缩 BLOB（增加 `encoding` 列）。
- `listSnapshots` 直接 SQL 排序，不再扫描目录。

#### 3.3.5 通知与收件箱

```sql
CREATE TABLE notify_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  settings   TEXT NOT NULL CHECK (json_valid(settings)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE inbox_messages (
  id        TEXT PRIMARY KEY,
  at        TEXT NOT NULL,
  job       TEXT NOT NULL,
  job_label TEXT NOT NULL,
  title     TEXT NOT NULL,
  lines     TEXT NOT NULL CHECK (json_valid(lines)),
  link      TEXT,
  kind      TEXT NOT NULL,
  read      INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1))
) STRICT;
CREATE INDEX idx_inbox_at ON inbox_messages(at DESC);
CREATE INDEX idx_inbox_read ON inbox_messages(read);

CREATE TABLE notify_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL
) STRICT;
```

- `notify_settings` 存 settings（webhook URL/secret 等敏感字段），受 DB 0600 权限保护；仍不进入日志与 API 响应以外的范围。
- `notifyAction` / `tick` / `inbox` 的读写改为事务；`inbox` 上限 300 条与去重逻辑保持。
- 保留「损坏文件不能当默认值覆盖」的语义：SQLite 不可用/校验失败直接抛现有错误码，不用默认值写回。

#### 3.3.6 资料库与知识索引

```sql
CREATE TABLE reports (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  ext         TEXT NOT NULL,
  size        INTEGER NOT NULL,
  ts          INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  file        TEXT NOT NULL,
  text_file   TEXT NOT NULL,
  chars       INTEGER NOT NULL,
  pages       INTEGER,
  truncated   INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE report_symbols (
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  symbol    TEXT NOT NULL,
  PRIMARY KEY (report_id, symbol)
) STRICT;
```

- 原件与提取正文继续放 `.local/knowledge/reports/`；`manifest.json` 消失，改由表维护。
- 索引版本 `REPORT_INDEX_VERSION` 保留在 `meta` 或表列中；旧 manifest 迁移时校验。

知识层有两种可选实现，默认方案 A：

- **方案 A（保留 Markdown 文件）**：`knowledge/companies/<market>_<symbol>/latest.md` 与 `runs/<run-id>.md` 继续是文件（人类可读、`knowledge_recalled.path` 不变）；仅把 `knowledge/manifest.json` 索引迁入 `knowledge_index` 表或由目录扫描替代。
- **方案 B（正文入库）**：`knowledge_archives(market, symbol, run_id, as_of, status, body, created_at, PRIMARY KEY(...))`，召回时 SQL 取最新；`path` 变为虚拟标识。该方案会改变 `path` 字段语义并增大改动面，非必要不选。

```sql
-- 方案 A 的索引表（如需）
CREATE TABLE knowledge_index (
  market        TEXT NOT NULL,
  symbol        TEXT NOT NULL,
  dir           TEXT NOT NULL,
  as_of         TEXT NOT NULL,
  status        TEXT NOT NULL,
  last_run_id   TEXT,
  last_run_status TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (market, symbol)
) STRICT;
```

#### 3.3.7 温度计观测

```sql
CREATE TABLE thermo_observations (
  endpoint   TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  run_date   TEXT NOT NULL,
  as_of      TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  record_key TEXT NOT NULL,
  field      TEXT NOT NULL,
  value      REAL NOT NULL,
  unit       TEXT NOT NULL,
  period     TEXT NOT NULL,
  source     TEXT NOT NULL,
  raw_ref    TEXT,
  PRIMARY KEY (endpoint, run_id, record_key, field, as_of)
) STRICT;
CREATE INDEX idx_thermo_lookup ON thermo_observations(endpoint, record_key, field, as_of);
```

- 归档 `INSERT OR IGNORE` 实现同一 run 幂等；
- 查询按 `(endpoint, record_key, field, as_of)` 排序筛选，替代整文件解析与 `/tmp` 锁目录；`THERMO_MAX_OBS` 上限仍由写入端裁剪。

#### 3.3.8 短线盘中与告警

```sql
CREATE TABLE intraday_snapshots (
  day        TEXT NOT NULL,
  slot       TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (day, slot)
) STRICT;

CREATE TABLE intraday_status (
  day        TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (json_valid(status)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE watch_alerts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  day     TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX idx_watch_alerts_day ON watch_alerts(day);
```

- 保持现有返回对象与 `day` 校验；`alerts.ts` 生成的 run 对比报告若仍以文件给人看可保留 Markdown，JSON 结果可存 `run_alerts` 表（P3）。

#### 3.3.9 运行索引与辅助数据

```sql
-- 可重建缓存，不改变 runs/ 文件真相源
CREATE TABLE runs_index (
  run_id      TEXT PRIMARY KEY,
  symbol      TEXT,
  market      TEXT,
  status      TEXT,
  started_at  TEXT,
  finished_at TEXT,
  manifest    TEXT NOT NULL CHECK (json_valid(manifest)),
  indexed_at  TEXT NOT NULL
) STRICT;
CREATE INDEX idx_runs_symbol ON runs_index(symbol, started_at DESC);

CREATE TABLE doctor_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  generated_at TEXT NOT NULL,
  report       TEXT NOT NULL CHECK (json_valid(report))
) STRICT;

-- P3 迁移的辅助产物:
CREATE TABLE run_alert_diffs (
  symbol       TEXT NOT NULL,
  base_run_id  TEXT NOT NULL,
  next_run_id  TEXT NOT NULL,
  diffs        TEXT NOT NULL CHECK (json_valid(diffs)),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (symbol, base_run_id, next_run_id)
) STRICT;

CREATE TABLE batches (
  batch_id   TEXT PRIMARY KEY,
  summary    TEXT NOT NULL CHECK (json_valid(summary)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE hardtest_batches (
  batch_id   TEXT PRIMARY KEY,
  results    TEXT NOT NULL CHECK (json_valid(results)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE provider_matrix_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  profile    TEXT NOT NULL,
  stamp      TEXT NOT NULL,
  results    TEXT NOT NULL CHECK (json_valid(results)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE deep_task_runs (
  run_id            TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  route_fingerprint TEXT NOT NULL,
  symbol            TEXT,
  market            TEXT,
  report_ids        TEXT NOT NULL CHECK (json_valid(report_ids)),
  created_at        TEXT NOT NULL
) STRICT;

CREATE TABLE research_control (
  run_id      TEXT PRIMARY KEY,
  token       TEXT NOT NULL,
  state       TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE research_decisions (
  run_id     TEXT PRIMARY KEY,
  decision   TEXT NOT NULL CHECK (decision IN ('cancel','finalize')),
  created_at TEXT NOT NULL
) STRICT;

-- 需要跨进程租约时（通知调度 tick 等）
CREATE TABLE leases (
  name       TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
```

- `alerts.ts` 的 `alerts/<market>_<symbol>/<nextRunId>.json` 差异结果可迁入 `run_alert_diffs` 表，`.md` 对比报告继续作为文件；`batches/<batch>/summary.json` → `batches` 表（`summary.md` 文件保留）；`hardtests/<batch>/results.json` → `hardtests` 表（摘要/夹具保留）；`provider-matrix/<profile>/<stamp>/results.json` → `provider_matrix_runs` 表（`summary.md` 保留）；
- `task-runs/<runId>.json`（Deep 任务恢复绑定）→ `deep_task_runs` 表；
- `research-control/<runId>/owner.json` 与 `decision` 文件属于跨进程运行控制，可迁入 `research_control` / `research_decisions` 表（首写者胜、轮询取消都可用事务实现），或保留为运行时协调文件；默认放到 P3 迁移并在测试中验证取消/删除运行行为；
- `update.json`、`local-agents.json`、`sec-contact.json` 等小型状态：`update.json` 与 `local-agents.json` 可进 `kv`；`exa-key.json`、`auth.json`、`access.token`、`api.token`、`config.json`、`providers/*.json` 保留文件（启动/鉴权/密钥隔离）。
- `runs_index` 只做缓存；`listRuns` 可从索引读，异常时扫描 `runs/*/manifest.json` 重建；不改变 run 目录文件。
- `doctor_reports` 替代 `.local/doctor/*.json` 历史积压；接口返回结构不变。
- 其余低频产物（`batches` / `hardtests` / `provider-matrix`）在 P3 按同一模式迁移；Markdown/HTML 生成物、夹具与日志继续为文件。

## 4. 各存储模块改造对照

| 模块/功能 | 当前持久化 | 新持久化 | 保留的导出/行为 |
|---|---|---|---|
| `ledger.ts` | `ledger/<kind>.json` + 文件锁 + 回读 | `ledger_records` + `ledger_backups` | `listRecords / listRecordsChecked / upsertRecord / insertRecords / replaceRecords / removeRecord / listAll / listAllIssues / checkRecord`；`LedgerError` 错误码 |
| `audit_chain.ts` | `audit/chain.jsonl` + 文件锁 | `audit_chain` | `appendAudit / parseChain / verifyAudit / checkHead / chainFile`（`chainFile` 仅用于诊断/兼容时改为描述性路径或副本文本） |
| `snapshot.ts` | `snapshots/<key>.json` | `snapshots` | `readSnapshot / writeSnapshot / listSnapshots / snapshotKey / snapshotUsable / resetSnapshotMemory` |
| `notify.ts` | `notify/{settings,state,inbox}.json` | `notify_settings` / `notify_state` / `inbox_messages` | `loadSettings / saveSettings / tick / inbox / notifyAction / startScheduler` 等返回结构 |
| `report_library.ts` | `knowledge/reports/manifest.json` + 文件 | `reports` / `report_symbols` + 文件 | 列表/上传/删除/预览/搜索/下载结果不变 |
| `knowledge.ts` | `knowledge/manifest.json` + `.md` | `knowledge_index`（或保留目录扫描）+ `.md` | `recallKnowledge / archiveKnowledge`；`path` 仍指向 `.md` |
| `thermo_history.ts` | `knowledge/thermometers/<endpoint>.json` | `thermo_observations` | 观测顺序、幂等归档、召回结果与 extra 结构不变 |
| `shortline/intraday.ts` | `shortline/intraday/<day>/{slot}.json, status.json` | `intraday_snapshots` / `intraday_status` | `dayDir / slotFile` 等函数若仍被外部调用，可保留「写文件」或改为返回逻辑路径；优先确认调用方只经模块 API |
| `shortline/watch.ts` | `shortline/alerts/<day>.jsonl` | `watch_alerts` | alert 对象与查询顺序不变 |
| `holdings_view.ts` / `va_import.ts` | 备份目录 + 批量写 | `ledger_backups` + 事务批量写 | `MigrationResult / ImportResult` 字段不变；`backup` 仍为字符串（备份标识，见 §2.3）；`va_import` 写短线快照改走 DB 仓储，返回结构不变 |
| `alerts.ts` | `alerts/.../<next>.json` + `.md` | `run_alert_diffs` + 保留 `.md` | CLI 输出文件路径与 diff 返回结构不变 |
| `batch.ts` | `batches/<id>/summary.json` + `.md` | `batches` 表 + 保留 `.md` | `runBatch` / `collectRun` 返回结构不变 |
| `hardtest.ts` | `hardtests/<batch>/results.json` + `.md` + fixture | `hardtest_batches` 表 + 保留摘要/夹具文件 | CLI/结果对象不变 |
| `provider_matrix.ts` | `provider-matrix/.../results.json` + `.md` | `provider_matrix_runs` 表 + 保留 `.md` | CLI/结果对象不变 |
| `research_control.ts` | `research-control/<id>/owner.json`、`decision` | `research_control` / `research_decisions`（或运行时保留，P3 决定） | `reserveResearch / readResearchControl / updateResearchControl / requestResearchCancellation / researchDecision / removeResearchControl` 行为不变；取消轮询语义保持 |
| `deep_engine.ts` | `task-runs/<runId>.json` | `deep_task_runs` | 恢复绑定校验/删除语义不变 |
| `update_check.ts`、`local_agent_runtime.ts` 路径 | `.local/update.json`、`local-agents.json` | `kv`（或保留文件，P2/P3 决定） | 读写函数返回结构不变；如保留文件需列入例外清单 |
| `notify.ts` tick 锁 | `notify/tick.lock` | `leases` 表或进程内锁 | 防并发调度语义不变；测试改查租约/事务 |
| `service.ts` chat-web / mcp / logs | 文件 | 保留文件 | `archive_ref` / `out_dir` / raw 路径保持 |
| `runs/*` | 文件 | 保留文件；`runs_index` 缓存 | `listRuns / compareRuns / getReport / getEvidence / readRunFile` 行为不变 |
| `doctor.ts` | `doctor/*.json` | `doctor_reports`（P3） | 体检输出结构不变（保留 `dataRoot`/报告路径输出语义） |
| `config/auth/token/exa-key/sec-contact/providers` | 文件 | 保留文件 | 权限 0600、符号链接拒绝、响应掩码不变 |

### 4.1 跨文件一致性处理（保持可观察行为）

SQLite 能解决「一个 JSON 文件写到一半」，但多对象原来靠多次写文件的流程仍需显式安排：

- **台账 + 审计链**：保持现状语义——台账写入事务先提交，审计 `appendAudit` 独立事务写入，失败只记日志、不回滚台账；`appendAudit` 自身用 `BEGIN IMMEDIATE` 取最大 `seq/hash` 并插入，保证链连续。
- **持仓迁移/旧版导入**：先完成校验，再把备份写入 `ledger_backups` 并提交；然后在一个事务里完成批量台账/快照写入。这样写入失败时备份仍在（与旧行为一致），且台账不会半写；重试按旧 `migrated_from`/来源键幂等。
- **资料库（原件/正文文件 + 索引表）**：保留「先写文件、后写索引」的顺序；写入失败时删除刚写文件；删除时先将文件改名到 tombstone，索引事务删除成功后再 unlink；进程内互斥可保留，跨进程由 SQLite 事务补齐。
- **知识层**：Markdown 仍为文件；`latest.md` 最后写，索引更新使用事务；保留现有 `archiveRun` 返回 `{runFile, latestFile, gateRemoved}`。
- **通知**：`tick` 的 state 更新与 inbox 写入放在同一事务；`settings` 更新单独事务；`tick` 租约用 `leases` 表（或保留单一调度进程的短事务锁）。
- **温度计**：同批观测在事务中写入，唯一键 + `INSERT OR IGNORE` 实现同 run 幂等；单条非法观测按现有规则丢弃并计入 `dropped`；损坏历史不再产生 `.corrupt` 文件，读时跳过并保持 `unreadable` 报告语义（可另记 `thermo_quarantine` 表留存原始坏行）。
- **短线盘中**：`PRIMARY KEY(day, slot)` + `INSERT ... ON CONFLICT DO NOTHING` 保留「只建不覆盖」；状态表 upsert 保留 `slots` 结构；预警追加使用自增 `id` 保持时间顺序。
- **资料快照**：保留进程内 single-flight 与 TTL；写库为单条 upsert；继续只在取数成功且有效时写。

### 4.2 错误与损坏处理

- `SQLITE_CORRUPT` / `SQLITE_NOTADB` / `PRAGMA quick_check` 失败：
  - 不覆盖原库；
  - 写操作抛出对应领域错误（如 `LedgerError("corrupt", ...)`），读操作如实报错；
  - 提示从 `.local/backups/` 恢复或保留原库人工处理。
- `SQLITE_BUSY`：在 `busy_timeout` 内重试；耗尽后返回现有「服务忙/稍后重试」类错误，不伪装成成功。
- JSON 字段损坏（手工改库）：`json_valid` 约束 + 读取时解析校验，报错不静默丢记录。

## 5. 迁移与发布流程

### 5.1 一次性迁移工具

新增 `scripts/migrate-to-sqlite.ts`（或 `orchestrator/src/migrate_db.ts` + npm script）：

1. 检查无运行中的服务/锁（API 端口/锁文件/数据库写入者）；提示先停服务。
2. 备份将被迁移的旧文件到 `.local/legacy-json/<时间戳>/`（原样保留，不删除；可排除 `runs/`、大文件）。
3. 在 `data.sqlite3.tmp` 建库、执行 schema migration。
4. 导入顺序：
   - `ledger/*.json` → `ledger_records`（保持 id/created_at/updated_at；逐条按现有契约校验，坏记录写入迁移报告，不静默丢）；
   - `audit/chain.jsonl` → `audit_chain`（导入前先按现有解析器验证整条链，保留 `seq`；坏行按现有规则报告）；
   - `snapshots/*.json` → `snapshots`（丢弃 `schema_version` 不匹配的旧快照并报告）；
   - `notify/settings.json`、`state.json`、`inbox.json` → 三张表；
   - `knowledge/reports/manifest.json` → `reports` / `report_symbols`；
   - `knowledge/thermometers/*.json` → `thermo_observations`；
   - `shortline/intraday/...`、`shortline/alerts/*.jsonl` → 对应表；
   - `update.json`、`local-agents.json` → `kv`；
   - `alerts/<market>_<symbol>/*.json` → `run_alert_diffs`；`batches/*/summary.json` → `batches`；`hardtests/*/results.json` → `hardtest_batches`；`provider-matrix/*/*/results.json` → `provider_matrix_runs`；
   - `doctor/*.json` → `doctor_reports`；
   - `task-runs/*.json` → `deep_task_runs`；
   - `research-control/*/{owner.json,decision}` → `research_control` / `research_decisions`（若该阶段采纳 P3 迁移）；
   - 扫描 `runs/*/manifest.json` → `runs_index`（失败不阻塞，可重建）；
   - 不迁移：`runs/`、`knowledge/reports/` 文件、`chat-web/`、`mcp/`、`logs/`、`providers/`、`config/auth/token/exa-key/sec-contact`、`hardtests/_fixture`、临时 `import/`。
5. 校验：
   - 行数/记录数逐 kind 对比；
   - 记录内容深比较（忽略字段顺序）；
   - 审计链复算通过；
   - 快照 key 集合一致；
   - 调用现有 `service`/`ledgerSnapshot`/持仓重放/通知加载/报告列表等，对比迁移前快照结果。
6. `fsync` 后原子改名 `data.sqlite3.tmp` → `data.sqlite3`；写 `meta.imported_from_json = <timestamp>`；旧文件保留在 `legacy-json/`。
7. 重复执行幂等：若 DB 已存在且迁移标记存在，跳过并提示；若中途失败，保留原文件，用户可清理临时 DB 重试。

### 5.2 启动时自动迁移

- 服务启动检测 `data.sqlite3` 不存在且存在旧 JSON → 自动执行同一迁移并打印摘要；迁移失败则不启动/不覆盖旧文件。
- 若 DB 已存在 → 忽略 `legacy-json/` 与遗留旧文件，不双写。
- 发布说明提供手动命令与环境变量开关（如 `VRA_MIGRATE_ON_START=0` 可阻止自动迁移，便于先检查备份）。
- 迁移后至少保留一个版本的只读兼容：可增加 `scripts/export-sqlite-to-json.ts`，按需导出旧格式用于应急回滚。

### 5.3 分阶段实施（每阶段可独立验收）

| 阶段 | 范围 | 主要文件 | 验收 |
|---|---|---|---|
| **P0** | `db.ts`、迁移框架、连接缓存、事务/备份/权限/损坏处理、测试 helpers | 新增 `orchestrator/src/db.ts`、`orchestrator/src/db_migrations.ts`、`scripts/migrate-to-sqlite.ts` | 临时目录建库/迁移/回滚/并发/备份恢复/版本拒绝测试通过 |
| **P1** | 台账 + 审计链 + 快照迁移 | `ledger.ts`、`audit_chain.ts`、`snapshot.ts`、`holdings_view.ts`、`va_import.ts`、相关测试 | 15 种台账读写/校验/批量语义一致；持仓迁移/导入备份与事务正确；审计链篡改检测一致；快照 TTL/失败不落盘一致；HTTP API 合约无变化 |
| **P2** | 通知/收件箱、温度计、短线盘中/告警、资料库索引、知识索引、`update.json` / `local-agents.json` | `notify.ts`、`thermo_history.ts`、`shortline/intraday.ts`、`shortline/watch.ts`、`report_library.ts`、`knowledge.ts`、`update_check.ts`、`local_agent_runtime.ts` | 定时任务/租约、收件箱已读/上限、温度计幂等归档与坏数据旁路、盘中快照只建不覆盖、预警加载、资料库上传/检索/下载、知识召回回归通过 |
| **P3** | 辅助产物与运行时数据（`runs_index`、doctor、alerts diffs、batches、hardtests、provider-matrix、rewrite control、deep task bindings）及清理旧代码 | 对应模块 + `scripts/migrate-to-sqlite.ts` | 运行列表可重建；辅助模块 CLI/测试恢复；旧 `withLock`/JSON 写路径删除；文档更新 |
| **P4（可选）** | 历史数据包接入（另行方案）与现有主库解耦；FTS5 全文搜索、报告/知识全文入库 | 独立历史库/搜索 | 不影响 P1~P3 接口兼容 |

## 6. 测试策略

### 6.1 契约测试（防 API 回归）

- 对关键 HTTP 路由建立响应快照测试（在临时 dataRoot）：
  - 请求/响应 JSON 字段集合与类型不变；
  - 错误码与 HTTP 状态码不变；
  - 对含时间戳/ID 的字段做归一化后比较；
  - 特别覆盖：`/ledger/*`、`/view/holdings`、`/view/journal_env`、`/snapshots`/取数接口、`/reports/*`、`/notify/*`、`/inbox/*`、`/audit/*`、`/view/shortline*`。
- MCP 工具调用契约测试同样保持工具名/参数/schema 不变。

### 6.2 存储与迁移测试

- 每个存储模块的单元测试从「检查 JSON 文件内容」改为「调用模块 API / 查询 DB」；
- 迁移测试 fixture：构造旧 `.local`（15 种台账、审计链、快照、通知、温度计、短线、报告 manifest），执行迁移后逐项对比旧实现的读取结果；
- 幂等性：迁移执行两次不重复记录；
- 并发：两个 Node 子进程同时写台账/审计/通知，无丢失/同号；
- 恢复：`backup()` / `VACUUM INTO` 产出的副本可直接打开；删除 DB 后从备份恢复；
- 版本：旧代码遇到新 `user_version` 拒绝启动；
- 损坏：手改 `ledger_records.data` 为非法 JSON 或破坏 DB 文件，行为符合预期（不静默丢数、不覆盖）。

### 6.3 现有测试改造重点（盘点结果）

测试规模盘点：

| 测试组 | 文件数 | 用例数（约） | 与 `.local`/dataRoot 磁盘布局直接相关 |
|---|---:|---:|---|
| `orchestrator/test` | 120 | 1,446 | 约 51 个文件出现存储路径字面量；核心直接改文件约 15 个文件 |
| `desktop/test` | 84 | 420 | 5 个文件断言备份路径字符串；3 个文件创建临时 dataRoot |
| `calc/tests` | 10 | 114 | 0（只依赖 run 目录/临时路径约定，不访问 `.local`） |
| `backtest/tests` | 21 | 355 | 0 |
| `.agents/skills/data-access/scripts/tests` | 39 | 422 | 0（只用 `tmp_path` 作为取数 out_dir） |

总体原则：

- 保持 `orchestrator/test/helpers` 中临时 dataRoot 模式；但需为每个测试目录创建/关闭 DB，避免跨测试连接缓存污染；
- 断言「文件存在/内容」的测试改为查询模块 API 或使用测试专用 `dbRows()` helper；
- 断言备份目录路径字符串的测试（如持仓迁移 `持仓迁移备份-...`、旧版导入 `旧版导入备份-...`）若保留同格式的 `ledger_backups.id` 则无需改文案，只需改为断言 API 返回；
- 测试中故意写坏文件模拟损坏的用例，改为写坏 DB 行/测试连接；
- 不改变测试中与业务口径、隐私白名单、权限规则相关的断言。

**连接缓存与并行测试重点（来自盘点）**：

- 测试大量使用 `fs.mkdtempSync(path.join(os.tmpdir(), "vra-..."))` 并在 `finally` 中 `fs.rmSync(dataRoot, { recursive: true, force: true })`，没有共享 helper；SQLite 句柄未关闭时在 Windows 上会导致删除失败/报错。
- 必须提供 `openDb(dataRoot)` 按 `realpath(dataRoot)` 缓存、`closeDb(dataRoot)` / `closeAllDbs()` / 测试 `resetDbForTests()`；测试清理前关闭对应连接。不能按调用字符串缓存（`snapshot.test.ts` 明确断言 `a/unused/..` 这类等价路径共用缓存）。
- 现有模块级状态需保持/补齐 reset：`snapshot.ts` 的 `mem`、`notify.ts` 的串行队列/running/ticking/gateInflight、`report_library.ts` 的 `mutationTail`、`shortline/intraday.ts` 的 `capturing/tradingCache`、`shortline/watch.ts` 的 `states`；DB 连接缓存也加入同一清理约定。
- CI：Windows 专用步骤以 `--test-concurrency=1` 跑选定的契约/类型检查子集（`.github/workflows/cross-platform.yml`）；非 Windows 跑全量 orchestrator、typecheck、desktop build 等。WAL/锁/清理行为必须在 Windows 用例通过。

**最高 churn 测试文件（优先适配）**：

| 测试文件 | 耦合点 |
|---|---|
| `orchestrator/test/service_api_mcp.test.ts` | 直接改 `ledger/*.json`、把 `ledger/position.json` 换成符号链接、构造 runs/mcp/logs/api.token 链接、大量无绝对路径/无密钥断言 |
| `orchestrator/test/ledger.test.ts` | 读文件字节、损坏保留、`write_lost` 回读、文件锁死进程回收/活进程拒绝 |
| `orchestrator/test/notify.test.ts` | 直接读写 `notify/{settings,state,inbox}.json`、0600、符号链接拒绝、损坏不覆盖、`tick.lock` |
| `orchestrator/test/report_library.test.ts` | `knowledge/reports/manifest.json` 坏/旧 schema 重写、`texts/<id>.txt`、`reportFile` 返回路径、符号链接越界 |
| `orchestrator/test/thermo_history.test.ts` | 温度计序列文件校验/损坏旁路/锁目录/`.reclaim`/backfill 扫描 runs |
| `orchestrator/test/audit_chain.test.ts` | 直接篡改 `audit/chain.jsonl`（改/删/插/半行）、链头、只读核对字节、符号链接 |
| `orchestrator/test/holdings.test.ts` / `va_import.test.ts` | 备份目录存在/内容/README/命名冲突、旧版导入写 intraday 不覆盖 |
| `orchestrator/test/shortline_intraday.test.ts` | `shortline/intraday/<day>/*.json` 只建不覆盖、`.part` 清理、坏文件保留 |
| `orchestrator/test/shortline_watch.test.ts` | `shortline/alerts/<date>.jsonl` 追加/坏行/倒序/上限 |
| `orchestrator/test/knowledge_viewer.test.ts` | `knowledge/manifest.json` 锁、`latest.md`/`runs/<id>.md` frontmatter 不可信校验 |
| `orchestrator/test/journal*.test.ts`、`shortline_verify/weekly_review/review/history/verdicts/review_tiers`、`task_adapters/deep_engine` | 直接手改 ledger JSON 或 snapshots/report texts 播种数据 |
| `orchestrator/test/init_doctor.test.ts` | `.local` 目录布局、`config.json.bak`、`local-agents.json`、`api.token`、doctor 符号链接与权限探针 |
| `desktop/test/{portfolio_trades,trade_csv,audit_round3,va_import_card}.test.ts` | 断言 mock 响应里的备份路径字符串与 UI 文案 |

其余依赖 `runs/` 文件布局的测试（`batch_alerts`、`delete_run`、`run_compare`、`share_card`、`orchestrate`、`shortline_samples/structure` 等）因为 **runs 不迁移**，预计只需保持文件契约即可，不产生存储层重写。

### 6.4 隐私与合规回归

- `assistantLedgerSnapshot` / MCP `read_ledger` 仍过滤 `hiddenFromAssistant` 六类；
- 页面上下文仍不包含交易日志和持仓个股；
- 浏览器 `llmStore` 仍只存 `localStorage`，后端 DB 中不存在模型 API Key；
- 新增 `data/`（用户上传样本）与 `.local/` 的 gitignore/扫描检查，防止个人交易数据进入提交；
- `docs/` 方案与测试夹具不得包含真实账号、成交明细、密钥。

## 7. API 兼容影响清单（实施时核对）

> 本节在接口盘点后代为核对表：按当前代码，所有 HTTP 路由与 MCP 工具保持路径、方法、参数、响应结构不变；下列字段/行为需逐项验收。

| 关注点 | 现状 | SQLite 后 |
|---|---|---|
| HTTP 路由表 | `orchestrator/src/api.ts` 静态路径 | 不改 |
| 错误 JSON `{ error: { code, message } }` | 由 `ServiceError` 等映射 | 原有错误码保持不变；新增 DB 内部错误映射到已有错误码或新错误码（仅新增、不删改） |
| 台账记录结构 | `id/kind/created_at/updated_at` + 领域字段 | 不变 |
| `ImportResult.backup` | 字符串（目录相对路径） | 字符串（备份标签，格式保持）；若前端显示/复制路径需同步改为展示标签（UI 文案级变化） |
| 报告列表/下载 | `ReportSummary` + 文件下载 | 不变（文件仍在原路径） |
| 通知 settings/state/inbox | JSON 对象/数组 | 不变 |
| 审计值/链头 | 哈希字符串/文本 | 不变 |
| 快照/取数 | `cached/fetched_at/out_dir/envelope` | 不变（MCP/取数产物仍为文件） |
| 运行/报告/证据 | run 目录文件与读取函数 | 不变 |
| MCP 工具 | 工具列表/参数/返回 | 不变 |

具体路由/工具逐条清单在实施 P1 前以自动生成的契约测试固化。

## 8. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 外部 API 响应意外变化（字段顺序、空值、错误码） | 模块导出签名不变 + 契约快照测试 + 分阶段 PR，每阶段跑全量回归 |
| 测试大量依赖文件路径，改造量被低估 | 先盘点测试耦合（附录）；保留模块 API；提供 DB 测试 helper；分模块替换，避免一次性大重写 |
| 多进程写冲突（API、调度器、研究子进程） | WAL + `busy_timeout` + 短事务 `BEGIN IMMEDIATE`；不在事务内做网络/模型/子进程操作；并发测试覆盖 |
| 事务/锁语义变化导致台账或审计丢失 | 保持批量全有或全无；审计独立追加事务；迁移前后深比较；审计链复算 |
| 数据库损坏或误删 | 启动 `quick_check`；定期/写前备份；旧 JSON 保留 `legacy-json/`；不覆盖损坏文件 |
| 测试并行/连接缓存串库 | `openDb` 按真实 dataRoot 缓存 + 测试 teardown 关闭；测试临时目录唯一 |
| 版本升级/降级不兼容 | `PRAGMA user_version` 拒绝旧代码开新库；迁移前自动备份；提供 JSON 导出脚本 |
| 便携包升级复制 `.local` 时丢失 WAL 内容 | 进程优雅退出时执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并关闭连接；启动时 WAL 自动恢复；升级文案明确先停进程再复制整个 `.local`（含 `-wal`/`-shm` 如存在）；portable smoke 继续验证 `paths.data_root == <pkg>/.local` |
| 历史数据包 1.9GB 混入应用库 | 独立 `.local/history/` 库，不进应用主库与常规备份 |
| 隐私泄露（交易、密钥） | DB `0600`、目录 `0700`、拒绝符号链接；隐藏台账逻辑保留；`data/` 不提交；文档/夹具脱敏；`scripts/secret-scan.mjs` 跳过 `.local` 的规则不变 |
| 多进程/多客户端并发（API + MCP/CLI + 调度器） | 现状中 report_library / knowledge / shortline status / alerts / notifications 有些只有进程内锁或单写者假设；SQLite 事务统一这些写路径，减少跨进程竞争；`task-runs`/`research-control` 若迁库则用主键唯一/事务保持首写者胜语义 |
| 运行目录契约被误改 | 明确将 `runs/`、`raw/`、`fetch/`、`stages/`、`calcs/`、`.vibe/`、`events.jsonl` 排除在迁移范围外；审计封存、`runFiles`、`run_tools` 虚拟路径与 Python calc 依赖不变 |

## 9. 实施顺序建议（PR 拆分与文件清单）

1. **PR 1**：`db.ts` + migrations + `db.test.ts` + `scripts/migrate-to-sqlite.ts` 骨架与 schema v1；不接入业务模块。
   - 文件：新增 `orchestrator/src/db.ts`、`orchestrator/src/db_migrations.ts`（或 `db/migrations/001_init.sql`）、`orchestrator/test/db.test.ts`、`scripts/migrate-to-sqlite.ts`、导出脚本。
2. **PR 2**：`ledger.ts` + `audit_chain.ts` + `holdings_view.ts`/`va_import.ts` 备份改造 + 迁移测试；保留所有对外函数。
   - 改动：`ledger.ts`（`loadFile/saveFile/withLock/saveVerified` 换事务仓储，保留导出）、`audit_chain.ts`（`appendAudit/parseChain/verifyAudit/checkHead` 读表，保留纯函数/导出）、`holdings_view.ts`、`va_import.ts`；涉及测试：`ledger.test.ts`、`audit_chain.test.ts`、`holdings.test.ts`、`va_import.test.ts`、`service_api_mcp.test.ts`、`journal*.test.ts` 等直接手改台账/快照的用例。
3. **PR 3**：`snapshot.ts` 迁移 + 取数/短线快照回归。
   - 改动：`snapshot.ts`（连接缓存/内存 TTL 保留）；测试：`snapshot.test.ts`、`shortline_history.test.ts`、`review_tiers.test.ts`、`verdicts.test.ts`、`service_api_mcp.test.ts`。
4. **PR 4**：核心日常数据（P2）：`notify.ts`、`thermo_history.ts`、`shortline/intraday.ts`、`shortline/watch.ts`、`report_library.ts`、`knowledge.ts`、`update_check.ts`、`local_agent_runtime.ts`。
   - 涉及测试：`notify.test.ts`、`thermo_history.test.ts`、`shortline_intraday.test.ts`、`shortline_watch.test.ts`、`report_library.test.ts`、`knowledge_viewer.test.ts`、`task_adapters.test.ts`、`deep_engine.test.ts`、`update_check.test.ts`、`local_agent_runtime.test.ts`、`init_doctor.test.ts`（若迁 update/local-agents）。
   - 前端文案：`desktop/src/verticals/finance/pages/Portfolio.tsx`、`components/TradeCsvImport.tsx`、`components/VaImportCard.tsx`、`lib/api.ts`；对应 desktop 测试更新备份标识文案。
5. **PR 5**：P3 辅助（`doctor_reports`、`run_alert_diffs`、`batches`、`hardtest_batches`、`provider_matrix_runs`、`deep_task_runs`、`research_control`/`research_decisions`、`runs_index`）+ 删除旧 JSON 写路径与 `withLock` 死代码 + 文档/迁移/回滚说明 + 全量回归与桌面构建。

**不建议改动**：`orchestrator/src/api.ts` 的路由/处理器签名、`desktop/src/verticals/finance/lib/backend.ts` 的方法签名与类型、`service.ts` 对外返回对象形状、MCP 工具 schema。`api.ts` 只做传递调用，预期零改动或仅错误消息常量。

每阶段合并前必须通过：

```bash
cd orchestrator && npm test && npm run typecheck
cd ../desktop && npm test && npm run build
cd .. && python -m pytest calc/tests backtest/tests .agents/skills/data-access/scripts/tests -q
python -m mypy
```

（P1~P4 均需跑受影响模块测试；跨模块完成后跑全量。）

## 10. 附录：接口与存储盘点

### 10.1 HTTP 路由清单

完整路由与处理器映射已按 `orchestrator/src/api.ts`、`service.ts`、`notify.ts`、`views.ts`、`task_service.ts` 核对，分组见 §2.4。实施时把 §2.4 路由表转为契约测试清单（逐路由记录 method/path/请求字段/响应字段/错误码），防止迁移期间出现字段缺失或类型漂移。

### 10.2 兼容敏感字段明细

| 字段 | 产生处 | 暴露面 | SQLite 迁移策略 |
|---|---|---|---|
| `out_dir` | `service.ts fetchEndpoint` 结果；快照 payload 缓存 | `/fetch`、`/tasks`、MCP/assistant `fetch_endpoint` | 保留 `mcp/<session>/fetch|raw` 文件与字符串；不迁库 |
| `raw_ref` | `schemas.ts` 证据字段 | `/fetch`、`/page/*`、`/runs/:id/evidence`、`/series`、MCP 工具 | 保留相对路径；raw 文件仍落盘 |
| `archive_ref` / `archive_sha256` | `service.ts retrievePublicWeb` | `search_web`/`read_web_page` 工具输出 | 保留 `chat-web/*.json` 文件 |
| `backup` | `holdings_view.ts`、`va_import.ts` | `POST /view/holdings`、`POST /view/va_import`、前端展示 | 字段仍为字符串；使用 `ledger_backups.id` 同格式标签，更新 UI 文案与导出脚本 |
| `run_dir` / `log` | `service.ts startResearch` | `/research`、`/chat/confirm-research`、MCP `start_research` | runs/log 保留文件，不变 |
| `viewer` | `service.ts researchStatus` | `/runs/:id/status`、`/research/cancel`、任务结果 | 保留 `runs/<id>/viewer.html`，不变 |
| manifest 绝对路径 | `orchestrate.ts`、`merge.ts` | `GET /runs/:id/manifest` | runs 文件不变，路径不变 |
| `last_events` | `service.ts` 读取 events.jsonl | `/runs/:id/status`、`/research/cancel`、MCP `research_status` | 原样透传，不变 |
| `knowledge_recalled.path` / 知识 `path` | `knowledge.ts`、`service.ts knowledgeRecall` | `/knowledge/:market/:symbol`、manifest、MCP `knowledge_recall` | 方案 A 保留 Markdown 文件，路径不变 |
| `default_dir` / `dir`（旧版导入） | `va_import.ts` | `/view/va_import` | 外部旧版目录，保持不变；其写短线快照改走 DB 仓储 |
| `paths.data_root` / `paths.python` | `service.ts productInfo` | `/product`、设置页 | 配置仍由 `.local/config.json` 等提供，路径值不变 |
| `dir`（import 暂存） | `ingest.ts` | `POST /import` | 兼容字段保留（即使暂存目录在 finally 中删除） |
| `read_ledger` 输出 | `service.ts assistantTools` | MCP/助手 | 保持 `records` + `withheld` 结构，继续过滤 6 类 `hiddenFromAssistant` |

### 10.3 存储模块公开签名（必须保持）

- `ledger.ts`：`LedgerRecord`、`ENVELOPE_KEYS`、`LedgerError`、`kinds`、`labels`、`listRecords`、`listRecordsChecked`、`upsertRecord`、`checkRecord`、`insertRecords`、`replaceRecords`、`removeRecord`、`listAll`、`listAllIssues`；`withLock` 迁移后改为内部事务 helper 或保留兼容导出。
- `snapshot.ts`：`SNAPSHOT_SCHEMA`、`Consistency`、`DEFAULT_CONSISTENCY`、`snapshotKey`、`snapshotUsable`、`readSnapshot`、`writeSnapshot`、`listSnapshots`、`resetSnapshotMemory`。
- `notify.ts`：`loadSettings`、`tick`、`startScheduler`、`notifyOverview`、`notifyAction`、`localClock`、`inQuietHours`、`checkWebhookUrl`、`maskWebhookUrl`、`scrubSecrets`、`webhookRequest` 等。
- `report_library.ts`：`REPORT_MAX_BYTES`、`REPORT_MAX_TEXT_CHARS`、`REPORT_CONTEXT_MAX_CHARS`、`ReportRecord`、`addReport`、`listReports`、`removeReport`、`reportFile`、`reportText`、`searchReports(Async)`、`reportContext(Async)`、`reportRecallPlan`、`reportsForSymbol`、`reportCitations`。
- `knowledge.ts`：`recallKnowledge`、`archiveRun`、`buildArchiveMarkdown`、`truncateBySection`、`safeFmValue`、`sensitiveHits`、`shouldRecall`、`companyDir`、`knowledgeRoot`。
- `thermo_history.ts`：`ThermoObservation`、`ThermoLedgerFile`、`ThermoReadResult`、`thermoDir`、`thermoLedgerPath`、`readThermoLedger`、`appendThermoLedger`、`applyThermometerHistory`、`backfillThermoLedger`、`thermoLedgerOverview`、`thermoHistoryPromptBlock`、`readThermoHistoryFile`；其中显式接受 `file` 路径的导出需要保留兼容包装或同步改写调用方/测试。
- `audit_chain.ts`：`GENESIS`、`canonicalJson`、`fingerprint`、`runFiles`、`runSeal`、`ledgerSeal`、`parseChain`、`appendAudit`、`verifyAudit`、`registerAudit`、`formatHead`、`checkHead`；`AuditReport` 字段（`entries/head/head_text/chain_ok/problems/issues/consistent`）与 `formatHead` 输出文案保持。
- `shortline/intraday.ts`：`SLOTS`、`dayDir`、`writeNewJson`、`readStatus`、`loadDay`、`captureSnapshot`、`intradayBeat`、`shortlineIntraday`、`shortlineIntradayAct`、`resetIntradayCalendar`；`shortline/watch.ts`：`alertsFile`、`loadAlerts`、`shortlineWatchAct`、`shortlineWatchAlerts`、`resetWatchState`。
- `holdings_view.ts` / `va_import.ts`：`BACKUP_PREFIX`、`IMPORT_BACKUP_PREFIX`、`VA_IMPORT_BACKUP_PREFIX`、`backupDir`、`MigrationResult`、`ImportResult`、`migrateLegacy/adoptLegacy/discardLegacy/importTrades/previewImport` 等。

### 10.4 脚本、CI、便携包与安全约束

- `scripts/setup` / `scripts/setup-windows.ps1` 调 `init.ts` 创建 `runs/knowledge/providers/mcp` 和 `.local` 骨架；迁移后 DB 文件在 `.local` 内，初始化继续创建这些目录（有文件用途）；`config.json` 仍为引导配置。
- `scripts/portable/start-portable.{sh,ps1}` 与 `smoke.mts`：升级说明要求复制整个 `.local`；`/api/product` 的 `paths.data_root` 必须仍等于 `<pkg>/.local`；优雅退出时 checkpoint WAL，避免复制 `.local` 时遗漏 WAL 数据；smoke 测试继续通过。
- `doctor.ts`：`dataRoot` 写探针、`.gitignore` 覆盖 `.local` 检查、`api.token` 权限、符号链接保护继续有效；新增 DB 文件 0600/完整性/版本检查项。报告输出仍含 `dataRoot` 与报告路径（现有 CLI 行为）。
- `scripts/secret-scan.mjs` 跳过 `.local/`、`auth.json`、`exa-key.json`、`api.token` 等规则不变；新增的 DB 文件在 `.local/` 下；schema/migration/源码不得写死密钥或用户数据样例。
- `source_hygiene` / `pitfall_rules` / `assistant_ledger_privacy` / `service_api_mcp` 现有测试是隐私与 API 兼容的守门员：继续保证 `hiddenFromAssistant` 六类、响应不含 `data_root/sha256/text_file`、模型 API key 只在浏览器 `localStorage`。
- 桌面端 `update_notice` 等提示仍提及 `.local` 复制/备份；文案无需变化（升级仍复制 `.local`）。
