# docs

本目录分为两部分，用来区分上游源文档和本 fork 分支新增文档：

- `upstream/`：随 [Vibe Research](https://github.com/simonlin1212/Vibe-Research) 底座继承的上游源文档（历史里程碑、模型接入、开发验证、发布清单等）。
- `fork/`：本 fork（Vibe AStock）分支新增的任务方案与设计文档。
- 本文件（`docs/README.md`）保留在根目录作为索引。

## upstream（上游源文档）

- Vibe AStock 从 v2.0.0 起和 Vibe Research 共用一套底座，`upstream/` 随底座来自 Vibe Research：
  带日期的里程碑文档、v1.x 版本号（如 v1.1.0、v1.2.0）和其中的 Codex 相关内容都是 **Vibe Research 的历史**，不是 Vibe AStock 独有的。
  Vibe AStock 旧版（v1.x，Python 程序）的文档在仓库 `v1.1.3` 标签下。
- 底座从 Vibe Research v2.1.0 起不再内置 Codex Harness：AI 来源改为本机已登录的订阅 CLI(Claude Code / Codex / WorkBuddy)与模型 API。
  带日期的里程碑文档里涉及 Codex 引擎、产品专用 Codex 登录、hooks 与 Responses 通道的内容都是 v1 历史。
- [source-delivery.md](upstream/source-delivery.md) — v1.2.0 源码交付：基于公开 v1.1.0 暂撤 Mac 客户端，保留源码与浏览器工作台。
- [issue-pr-triage-v1.2.0.md](upstream/issue-pr-triage-v1.2.0.md) — 2 个 Issue、6 个 PR 的处理范围、采纳与暂缓理由。
- 带日期的里程碑文档是历史记录，尤其 M32–M40 的客户端和安装验收不再代表当前交付范围；旧工具见公开 v1.1.0 标签。
- [AI接入与执行模式_v1_2026-09-04.md](upstream/AI接入与执行模式_v1_2026-09-04.md) — 历史方案；2026-10-09 起取消 Agent 开关，页面一律允许 AI 联网和调用工具，以 README 为准。
- [双引擎任务架构_v3_2026-09-04.md](upstream/双引擎任务架构_v3_2026-09-04.md) — 内部任务分层与历史实施记录：deterministic / quick / deep；不再代表用户要手动选择三种模式。
- [release-checklist.md](upstream/release-checklist.md) — 发布前清单:只能由维护者拍板 / 提供的事项(License、仓库地址、国产模型矩阵真测、模板易变字段核实)与发布时序(审计在 push 之前)。
- [model-access.md](upstream/model-access.md) — 模型接入指南：三家本机订阅 / 模型 API、执行方式、已实测与未实测、10 项兼容矩阵、远程访问和 provider 扩展。
- [development-validation.md](upstream/development-validation.md) — 开发验证：零模型回归与用本机订阅 / 模型 API 的真实联调。

## fork（本 fork 分支文档）

- [总任务书_历史数据与交割单与SQLite_2026-12-24.md](fork/总任务书_历史数据与交割单与SQLite_2026-12-24.md) — 主 Agent 总控任务书：角色边界、任务包、依赖波次、验收 Gate 与子 Agent 派发模板。
- [JSON转SQLite详细方案_2026-12-24.md](fork/JSON转SQLite详细方案_2026-12-24.md) — 本地数据层 JSON → SQLite 的接口兼容、表结构、迁移与测试方案。
- [历史数据包与交割单导入方案_2026-12-24.md](fork/历史数据包与交割单导入方案_2026-12-24.md) — v2 历史行情数据包评估、待补数据优先级与世纪证券交割单导入方案。

## 项目文档入口

- 编排器细节(状态机 / validator / 收工检查 / 大脑与受控工具 / 配置 / MCP / HTTP API / 批量 / 提醒 / 矩阵):[../orchestrator/README.md](../orchestrator/README.md)
- 数据源端点目录(自动生成):[../datasources/CATALOG.md](../datasources/CATALOG.md)
- 计算库契约:[../calc/SPEC.md](../calc/SPEC.md)
- provider 模板字段与约束:[../providers/README.md](../providers/README.md)
