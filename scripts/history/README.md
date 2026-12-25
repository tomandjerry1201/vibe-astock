# scripts/history — 历史数据归档、补全、体检、刷新与缺口评估

本目录只服务 Track H 的本地历史数据底座,产物全部落在 `.local/history/`(已被 git 忽略,不入库、不进入 AI/MCP)。
脚本本身**不包含任何个人交易代码、金额或持仓**;交割单只在运行时由 `--statement` 路径读取。

## 文件

| 文件 | 用途 |
|---|---|
| `archive_pack.py` | H-01:v2 原始数据包归档与校验(MD5/SHA-256、4 库 `quick_check`、表行数/日期范围、manifest 对照、校验清单与报告) |
| `backfill_etf.py` | H-02:运行时从合并交割单解析 ETF/LOF 代码,调用已登记 data-access 端点补 2025-01-02~2026-12-24 日线,写入 `backfill.sqlite3` 并输出缺口报告 |
| `verify_backfill.py` | H-02 独立校验:DB `quick_check`、逐行从原始响应复算、3 位小数价格精度、raw 引用可追溯、报告与缺口一致性 |
| `build_derived.py` | H-03:只读原始包构建 `derived.sqlite3`(交易日历、六项每日读数、昨日涨停股表现),写临时文件 `quick_check` 后原子替换 |
| `check_history.py` | H-07:只读体检(pack 4 库 `quick_check` + verify 清单一致性、derived 行数/范围/status/meta、backfill 行数/缺口),输出 `health_report.json/.md`;缺失/损坏/不完整非零退出 |
| `refresh_history.py` | H-07:每日收盘后维护入口;先核对原始包,再调用 `build_derived.py` 原子重建(临时文件体检通过才替换),失败保留旧派生库并记 `refresh_log.jsonl`;支持 `--check` 只体检、`--report` 输出摘要 |
| `gap_report.py` | H-06:基于实际库表统计的缺口评估报告(`gap_report.json/.md`),逐项 `available/partial/missing/accepted_gap/not_in_scope`;静态评估已登记端点历史能力,不联网、不补数 |

## H-01 归档与校验

```bash
python3 scripts/history/archive_pack.py
# 已存在归档损坏时,显式要求原子重建(旧目录改名保留为 pack-20261224-v2.corrupt-<时间>):
python3 scripts/history/archive_pack.py --force
```

- 默认输入:`data/连板_数据包_20261224_v2.zip` + `data/连板_数据包_20261224_v2.json`(只读打开,不修改 `data/`)。
- 默认归档:`.local/history/pack-20261224-v2/`(文件 0444 / 目录 0555,只读);4 个 DB + `README.md`。
- 输出:`.local/history/pack-20261224-v2.verify.json`、`.local/history/pack-20261224-v2.verify.md`。
- 幂等:归档已存在且校验通过(含与上次 SHA-256 清单对照)时复用,不重复解压;校验失败非零退出。
- 处理策略:已存在但缺失/损坏/哈希漂移时默认报错且不改动;`--force` 先解压到同目录 staging 并完整校验,通过后才替换。

## H-02 ETF/LOF 日线补全

```bash
python3 scripts/history/backfill_etf.py --statement data/20261224_交割单查询_合并去重.xls
# 重取并原子替换(仍只替换成功取到的 code+adjustment;失败保留旧数据):
python3 scripts/history/backfill_etf.py --statement data/20261224_交割单查询_合并去重.xls --force
# 独立校验:
python3 scripts/history/verify_backfill.py --statement data/20261224_交割单查询_合并去重.xls
```

- 代码提取:运行时读取交割单(GB18030 制表符、`="..."` 单元格)的证券代码列,按通用沪深基金号段
  (`15/16/18/50/51/52/56/58` 开头)筛出 ETF/LOF;代码清单不写进仓库脚本或文档。
- 取数:只调用 `.agents/skills/data-access/scripts/fetch_endpoint.py` 的已登记端点:
  主源 `tx_kline`(腾讯),备源 `ths_kline`(同花顺);同时补 `adjustment=none`(不复权)与 `adjustment=qfq`(前复权)。
  默认使用 `.venv/bin/python` 运行取数脚本(不存在时回退当前解释器)。
- 产物:
  - `.local/history/backfill.sqlite3`:`daily_bars`(主键 `code,date,adjustment`)、`code_status`、`fetch_attempts`、`meta`;
  - `.local/history/backfill_raw/<code>/<adjustment>/<run_id>-<endpoint>/`:
    `fetch/<endpoint>.json` 信封 + `raw/` 原始传输响应与 `extracted_*.json` 全表;
  - `.local/history/backfill_report.json`:聚合摘要 + 本地明细(代码/缺口日期),本地私有、不入库;
  - 终端只打印聚合数字(代码数/行数/缺口数),不打印个人代码。
- 口径与精度:
  - `open/high/low/close` 按源原值写入 SQLite `REAL`,不做 2 位舍入(ETF/LOF 3 位小数保留);
  - `volume` 为源原始计数,`volume_unit` 标明 `tx_kline=手`、`ths_kline=份`(不做换算);
  - `amount` 可为空;为空时行 `status='missing_amount'` 并在缺口报告标缺,不填 0;
  - 本任务日线不包含基金单位净值(NAV);若后续补充 NAV,空值同样保留 NULL 并在缺口报告标缺,不填 0;
  - 每行带 `source`、`endpoint`、`raw_ref`(指向 `backfill_raw/` 内 extracted 文件)、
    `raw_transport_refs`(传输层原始响应列表)、`fetched_at`;
  - 缺失交易日按归档 `zt_pool.db` 的 `meta_daily` 交易日历分类:上市前无行情(`pre_listing_no_bar`)、
    区间内源未返回(`missing_dates`,可能停牌/源缺失)、末笔之后无行情(`missing_dates_after_last`);
    全部如实列缺口,不编造、不填 0。
- 幂等:已成功入库且 `raw_ref` 仍存在的 `(code, adjustment)` 默认跳过(不联网、不新增行/raw 目录);
  `--force` 重取成功后按主键原子替换该对数据,失败则保留旧数据。
- 退出码:`0` 全部代码有数据(允许已列明的缺口日期);`2` 部分代码取数失败;`3` 全部无数据或参数/交割单错误。

## H-07 体检、原子刷新与 doctor 检查(2026-12-24)

```bash
# 只读体检:pack 4 库 quick_check + verify 清单 + derived + backfill;输出 health_report.json/.md
python3 scripts/history/check_history.py
python3 scripts/history/check_history.py --json            # stdout 输出完整 JSON
python3 scripts/history/check_history.py --hash            # 额外复核原始包 SHA-256(较慢)
# 只体检不重建(等价复用 check_history.run_checks)
python3 scripts/history/refresh_history.py --check
# 默认刷新:先核对原始包 → 调用 build_derived.py 输出到同目录临时文件 → 临时派生库体检通过才原子替换
python3 scripts/history/refresh_history.py --report        # 摘要写 .local/history/refresh_report.json
```

- **只读体检 `check_history.py`**:
  - 原始包:4 个 DB + README 存在、非符号链接、`PRAGMA quick_check=ok`、关键表存在;
    `pack-20261224-v2.verify.json` 存在/可解析/`ok=true`,与 manifest 关键字段自洽
    (`entries`、`zip_md5`、`zip_size`、`packed_at`)且文件大小与当前归档一致;`--hash` 才复核 2.2GB 文件 SHA-256。
  - 派生库:存在、`quick_check=ok`、`schema_version=1`、关键表齐全;`trading_days` / `daily_readings` /
    `settled_pool` 行数(当前 480 / 480 / 30,834)、日期范围 `2025-01-02~2026-12-24`、
    `daily_readings.status` 分布(当前 `ok=98, partial=382`);`meta` 关键字段、计数、日期与 pack 校验清单
    (`pack_manifest_sha256` / `pack_zip_sha256`)一致。
  - 补全库:存在、`quick_check=ok`、`meta/daily_bars/code_status/fetch_attempts` 齐全;`daily_bars` 行数/代码数/
    复权口径/范围(当前 18,800 行 / 20 码 / none+qfq)、空值;`backfill_report.json` 存在时交叉核对聚合摘要。
  - 只读:不修改任何历史库、原始包、个人台账/交割单;仅原子写自己的 `health_report.json` 与 `health_report.md`。
  - 退出码:`0` 通过(允许新鲜度提示);`1` 缺失/损坏/不完整;`2` 参数错误。`--json` 输出完整 JSON,`--quiet` 静默。
  - 原生 `python3` 即可(标准库);原始包 `quick_check` 在慢盘上约 2~3 分钟,`--hash` 另增约 1~2 分钟。
- **原子刷新 `refresh_history.py`**:
  - 默认先 `check_pack` 核对原始包,失败则不启动重建、旧派生库原样保留;
  - 构建到同目录隐藏临时文件(`build_derived.py` 自身再写 `.tmp` 并 `quick_check`),对临时派生库做
    `check_derived` 体检通过后才 `os.replace` 替换正式 `derived.sqlite3` 并重写 `derived_report.json`;
    任何失败都清理临时产物、**保留旧派生库**;
  - 失败时终端/日志明确打印「失败保留旧数据」,追加 `.local/history/refresh_log.jsonl`(成功/失败均记录
    `source_date`/`local_date`/`stale`/`rows`/`preserved_old`/`error`);`--report [PATH]` 输出摘要
    (默认 `.local/history/refresh_report.json`);
  - 幂等:重复执行同一数据包得到相同的 `trading_days/daily_readings/settled_pool` 行数、数值、范围与 status 分布
    (仅 `built_at`/`computed_at` 等时间戳变化);不改原始包、不改 `schedule.ts` 定时任务语义。
  - `--check` 只体检不重建;退出码同体检。
- **数据新鲜度**:
  - 当前源包 `source_date=2026-12-24`。体检/刷新报告始终比较 `source_date` 与本地日期(Asia/Shanghai),
    本地日期更晚时提示「历史库停在源包日期 YYYY-MM-DD(本地日期 …,落后 N 天),需更新源包或后续接入每日增量;
    本轮未自动伪造新日期数据」,不假装已更新到今日,不修改历史库日期。
  - **后续缺口(本轮未做)**:未实现从 `.local/snapshots/cn_shortline_daily-*.json` 做超出源包日期的可选增量入库;
    后续如需接入,应只补 `source_date` 之后的日期、行标 `snapshot-derived`/`partial`、不覆盖 pack 已有日期且保持幂等。
    定时接入建议在文档中评估,本轮未修改 `close_fetch`/`schedule.ts`。
- **doctor 检查项 `history_store`**(`orchestrator/src/finance/plugin.ts` 的 `doctorChecks` 追加,
  `orchestrator/src/finance/history_store.ts::historyStoreHealth` 只读实现):
  - 不调用 Python 子进程;只用 `node:sqlite` 只读检查 `derived.sqlite3`(约 5MB quick_check)与可选 `backfill.sqlite3`;
  - 新用户无历史库 → `skip`(detail「历史数据包未安装(可选能力…)」),不抬高退出码;
  - 仅有原始包而派生库缺失 → `warn`;派生库存在但损坏 / `schema_version` 不符 / 缺表 → `fail`;
  - 完整 → `ok`,detail 写日期范围、交易日/读数/样本行数、`source_date`、schema 版本与原始包 4 库齐全状态;
  - detail 仅含聚合数字与路径,不含个人交易数据。既有检查项顺序不变,新项追加在 `thermo_history` 之后。

## H-06 缺口评估报告(2026-12-24,不补数)

```bash
python3 scripts/history/gap_report.py          # 写 gap_report.json/.md 并打印条目摘要
python3 scripts/history/gap_report.py --json   # stdout 输出完整 JSON
```

- 只读统计 pack/derived/backfill 实际库表,输出 `.local/history/gap_report.json`(本地私有)与 `gap_report.md`;
  每项带 `id/title/status/source/counts/reason`,状态为
  `available`(已具备) / `partial`(部分覆盖) / `missing`(缺失) / `accepted_gap`(已接受/客观无数据不补) /
  `not_in_scope`(不在补数范围)。
- 汇总口径(2026-12-24 实测):
  - **已具备**:480 个交易日(2025-01-02~2026-12-24);`zt_daily` 30,896 行/480 天(东财 16,354 行/236 天、
    通达信 14,542 行/244 天,2026-09-16 为通达信补录);`tdx_zt_daily` 32,656 行/480 天;`tdx_zb_daily` 16,541 行/480 天;
    `kline_daily` 2,241,089 行/4,797 码/480 天(v2 回补 2026-09-17~12-24,窗口 65 天单日 4,687~4,707 只);
    `lhb_daily` 39,625 行/480 天、`lhb_seat` 395,916 行/480 天;`index_daily` 50,590 行/10 指数;
    H-02 ETF/LOF 补全 20 码、18,800 行(36 对 ok/4 对 partial,0 失败);派生 `daily_readings` 480 天(ok 98/partial 382)、
    `settled_pool` 30,834 行。
  - **缺口/部分**:
    - P1-1 无跌停池(原始包包内无对应表;已登记 `em_dt_pool` 仅单日 `date`,本轮未回填;不伪造,列缺口);
    - P1-2 `meta_daily.red_ratio/active/up/down` 仅 84/480 天有值(2026-08-18 起)、`jinji_count` 仅 89/480 天有值
      (2026-08-14 起),用户已接受北交所/ST 不补,保持空;`seal_sum` 148 天空;
    - P1-3 `index_daily.amount` 全空(50,590/50,590 空),跨市场每日成交额/成交额榜历史缺失;
    - P2 板块资金流、两融、指数估值、国债收益率、强势股原因、新闻/公告/研报历史均未补(本轮只做静态端点评估);
    - P3 `zt_unified` 仅 26,475 行/412 天(止于 2026-09-11,缺 68 天,可重建未做);`zb_daily` 完整字段仅 101 天
      (2026-07-29 起),更早 379 天仅 `tdx_zb_daily`(派目标 partial);`kline_st` 1,934,782 行/464 天止于
      2026-12-22(缺 16 个交易日);`kline_amount` 表内无 NULL/0,但相对 `kline_daily` 缺 123,776 个 (股,日) 行;
      `kline_turnover.outstanding_share` 有 193,928 行空;v2 README 记录 555 个停牌 (股,日)/44 只无行情
      (`kline_daily.is_suspended=1` 实际 5,240 行/718 只),不补造;
    - 北交所/ST 全量历史按用户决定不补(实际 `kline_daily` 含 92 号段 32 码/2,227 行、`kline_st.is_st=1` 313 码/65,342 行;
      派生如需严格 A 股口径按代码/名称过滤并标注);
    - 2026-12-24 之后每日增量未实现(源包为快照;`refresh_history.py` 只重建不改日期;列为后续缺口)。
  - **端点评估**(静态、未联网、未新增端点):`em_dt_pool` 单日 date、`em_board_fund_flow` 仅当前 5/10 日、
    `em_market_margin` days 5~250(无起止日期)、`index_valuation` 仅近期、`ths_hot_reason` 单日 date、
    `em_turnover_rank`/`sina_turnover_rank` 当前榜;`chinabond_yield_curve` 支持 start/end(360 天切片)、
    `cn_shortline_turnover_top`/`tdx_daily_package` 支持按交易日取(单日下载约 2.7MB/~10 秒),本轮均只评估未纳入。
    详细逐项见 `gap_report.json` 的 `endpoint_assessment`。

## 隐私与边界

- 上述脚本只处理公开行情类历史数据,不读取个人交割单、持仓、成交、台账;不打印/不写入个人代码或金额明细。
- `.local/history/` 下所有报告与数据库均为本地私有、被 `.gitignore` 忽略,不得提交、打包或发送给第三方。
- 历史派生数据来源一律标 `archive-derived` / `local-history`;缺失保持 NULL 或 `status=partial/missing`,不填 0、不编造。
