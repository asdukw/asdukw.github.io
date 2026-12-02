---
title: 14 性能优化：读懂计划、统计与批量加载
description: 按 PostgreSQL 19 官方 Chapter 14 精读性能排查：EXPLAIN/EXPLAIN ANALYZE、单列与扩展统计、JOIN 顺序控制、批量导入和非持久化设置。
sidebar:
  order: 1
---

性能问题通常不是一句「数据库慢」，而是某个执行节点比预期多读了页、多扫了行、多做了排序，或者 planner 基于错误统计选错了计划。

这一章的主线是：

```text
测量实际耗时
  → EXPLAIN 看计划
  → 对比估计行数与实际行数
  → 检查统计信息是否失真
  → 再决定改 SQL、加索引、调参数或改数据加载方式
```

`EXPLAIN` 是地图，`EXPLAIN ANALYZE` 是里程表；统计信息则是 planner 画地图时用的底图。底图错了，计划再漂亮也没用。

## 14.1 使用 EXPLAIN

PostgreSQL 为每条查询生成一个**查询计划**。计划是一棵树：

- 最底层是扫描节点，负责从表、索引、`VALUES`、函数等来源取行；
- 上层是连接、聚合、排序、Limit 等节点；
- 每个节点有自己的估算成本和输出行数；
- 最顶层节点的总成本，就是 planner 试图最小化的目标。

### 14.1.1 EXPLAIN 基础

最简单的例子：

```sql
EXPLAIN SELECT * FROM tenk1;
```

输出：

```text
Seq Scan on tenk1  (cost=0.00..445.00 rows=10000 width=244)
```

括号里的四个数字分别是：

| 字段 | 含义 |
| --- | --- |
| 启动成本 | 输出第一行之前要花的工作，例如排序准备 |
| 总成本 | 假设节点跑到完成时的总成本 |
| 估算行数 | 节点**输出**的行数，不是扫描的行数 |
| 行宽 | 输出行的平均字节数 |

成本单位是 planner 自定义的「代价单位」，不是毫秒。传统上把 `seq_page_cost` 设为 `1.0`，其他成本相对于它设置。比如 `tenk1` 有 345 个页、10000 行，默认 `seq_page_cost = 1.0`、`cpu_tuple_cost = 0.01`，顺序扫描成本约为：

```text
345 × 1.0 + 10000 × 0.01 = 445
```

要记住：

- 上层节点的成本包含所有子节点；
- 对扫描节点，`rows` 是过滤后的输出行数，通常小于扫描行数；连接、聚合节点的输出行数不一定小于输入行数；
- 成本只反映 planner 能通过换计划改变的部分，不包括结果转文本、网络传输等成本；
- 计划树要自下而上读「谁生产行」，自上而下读「最终要什么」。

常见的计划节点：

| 类别 | 节点 | 说明 |
| --- | --- | --- |
| 扫描 | `Seq Scan` | 顺序扫描整表 |
| 扫描 | `Index Scan` | 按索引顺序取行，再回表 |
| 扫描 | `Index Only Scan` | 只读索引，但仍可能检查 visibility map |
| 扫描 | `Bitmap Index Scan` + `Bitmap Heap Scan` | 先把候选行位置做成位图，再按物理顺序回表 |
| 连接 | `Nested Loop` | 外层每行驱动一次内层扫描 |
| 连接 | `Hash Join` | 一边建哈希表，另一边探测 |
| 连接 | `Merge Join` | 两边按连接键有序后归并 |
| 排序 | `Sort` / `Incremental Sort` | 全量排序 / 利用已有前缀顺序增量排序 |
| 聚合 | `Aggregate` / `GroupAggregate` / `HashAggregate` | 聚合与分组 |
| 其他 | `Limit`、`Materialize`、`Gather`、`Append`、`SubPlan`、`InitPlan` | 限流、物化、并行收集、分区追加、子计划 |

几个读计划时经常出现的细节：

- `Index Cond`：能在索引里完成的条件；
- `Filter`：取到行之后再过滤的条件；
- `Recheck Cond`：位图扫描回表后要重新确认的条件；
- `Rows Removed by Filter`：被 Filter 丢掉的行数；
- `Rows Removed by Index Recheck`：被索引重检丢掉的行数；
- `Heap Fetches`：index-only scan 仍需回表的次数；
- `Index Searches`：索引查找次数，`IN` 或 skip scan 可能产生多次；
- `Sort Method` / `Memory`：排序在内存还是磁盘，以及用了多少内存；
- `Hash` 的 `Buckets` / `Batches` / `Memory Usage`：哈希表规模和是否溢出到磁盘。

### 14.1.2 EXPLAIN ANALYZE

`EXPLAIN ANALYZE` 会**真正执行查询**，然后显示每个节点的实际行数和实际耗时，同时保留原来的估算值：

```sql
EXPLAIN ANALYZE
SELECT *
FROM tenk1 t1, tenk2 t2
WHERE t1.unique1 < 10 AND t1.unique2 = t2.unique2;
```

关键字段：

| 字段 | 含义 |
| --- | --- |
| `actual time=startup..total` | 实际耗时，单位毫秒 |
| `rows` | 每次循环的平均输出行数 |
| `loops` | 该节点被执行了多少次 |
| `Buffers` | 该节点及其所有子节点的非去重缓冲区计数（`shared` / `local` / `temp`） |
| `Planning Time` | 生成计划的时间，不含解析和重写 |
| `Execution Time` | 执行器启动、运行、关闭和触发器时间，不含解析、重写、规划 |

如果节点被执行多次（嵌套循环的内层、并行 worker），`actual time` 和 `rows` 都是**每次循环的平均值**。总耗时约等于 `actual time × loops`，总行数约等于 `rows × loops`。并行节点的总时间不能简单相加，因为多个 worker 是并行工作的。

`ANALYZE` 会隐式打开 `BUFFERS`；如果不想要，可以写 `BUFFERS OFF`。`BUFFERS` 主要看：

- `shared hit`：共享缓冲区命中；
- `shared read`：从磁盘读；
- `shared dirtied`：被修改的块；
- `shared written`：被写出的块。

不要把各节点的 buffer 数简单相加，否则会把子节点的计数重复计算一遍。

`EXPLAIN ANALYZE` 对 DML 也会真正修改数据。只想分析而不留下修改时，可以包在事务里再回滚：

```sql
BEGIN;
EXPLAIN ANALYZE UPDATE tenk1 SET hundred = hundred + 1 WHERE unique1 < 100;
ROLLBACK;
```

注意：sequence 不是事务性的，`nextval()` 产生的值不会因为 `ROLLBACK` 回退。`NOTIFY` 是事务性的，回滚后不会投递；真正不会回滚的是通过外部函数写文件、调用外部系统等非事务性副作用。`RAISE NOTICE` 这类客户端消息则会立即发出。

对于 DML，顶层会出现 `Insert`、`Update`、`Delete` 或 `Merge` 节点；下面的扫描节点负责找行，顶层节点负责真正写入。写入本身的耗时可能很大，但 planner 的成本模型通常不会把它算进去，因为无论选哪种计划，写入工作都差不多。

### 14.1.3 注意事项

`EXPLAIN ANALYZE` 的耗时和真实执行可能有两类偏差：

1. 它不把结果发给客户端，因此不含网络传输；除非指定 `SERIALIZE`，也不含结果转换成可显示格式的时间；
2. 计时本身有开销，尤其在 `gettimeofday()` 很慢的系统上。可以用 `pg_test_timing` 测量。

另外不要把小表上的结果外推到大表。planner 的成本不是线性的，表大小一变，计划可能完全不同。只有一页的表几乎总会走顺序扫描，因为读一页已经是下限，再读索引没有意义。

有些「估算和实际不一致」不是错误：

- `LIMIT` 会让节点提前停止，实际行数自然小于「跑完」的估算；
- Merge Join 可能提前停止读某个输入，或因为外层重复键反复扫描内层，实际行数统计会看起来偏大；
- `BitmapAnd` / `BitmapOr` 由于实现限制，实际行数总显示为 0；
- 分区表可能显示 `Subplans Removed: N`，表示执行器在运行时排除了不可能有结果的分区。

## 14.2 Planner 使用的统计信息

### 14.2.1 单列统计

planner 需要知道表有多大、条件能过滤掉多少行。最基础的信息在 `pg_class`：

```sql
SELECT relname, reltuples, relpages
FROM pg_class
WHERE relname LIKE 'tenk1%';
```

`reltuples` 是行数估算，`relpages` 是页数估算。它们不是实时更新的，通常由 `VACUUM`、`ANALYZE` 和部分 DDL 更新；如果只扫描了表的一部分，也是近似值。planner 会根据当前物理大小做缩放，但仍然只是估算。

更细的选择性信息在 `pg_statistic`，普通用户应查看视图 `pg_stats`：

```sql
SELECT attname, inherited, n_distinct, most_common_vals
FROM pg_stats
WHERE tablename = 'road';
```

重点字段：

- `n_distinct`：不同值数量；为负数时，绝对值表示「不同值个数 ÷ 行数」，例如 -1 表示唯一列；
- `most_common_vals`：最常见值；
- `histogram_bounds`：数值/有序类型的分布边界。

统计目标 `default_statistics_target` 默认是 100，决定 MCV 和直方图最多保存多少项。可以按列调整：

```sql
ALTER TABLE zipcodes ALTER COLUMN city SET STATISTICS 500;
ANALYZE zipcodes;
```

提高统计目标可能让估算更准，尤其是分布不规则时；代价是 `pg_statistic` 占空间、`ANALYZE` 和规划更慢。分布简单的列不需要盲目调高。

### 14.2.2 扩展统计

单列统计默认假设多个条件互相独立。这个假设在列相关时会严重低估行数。例如 `city` 和 `zip` 强相关，单独看两列的 selectivity 再相乘，会得到远小于真实值的估算。

PostgreSQL 支持多变量统计，但不会自动为所有列组合收集，需要显式创建 statistics object：

```sql
CREATE STATISTICS stts (dependencies)
ON city, zip FROM zipcodes;

CREATE STATISTICS stts2 (ndistinct)
ON city, state, zip FROM zipcodes;

CREATE STATISTICS stts3 (mcv)
ON city, state FROM zipcodes;

ANALYZE zipcodes;
```

三类扩展统计：

| 类型 | 解决的问题 |
| --- | --- |
| `dependencies` | 函数依赖，例如 zip 决定 city |
| `ndistinct` | 多列组合的不同值数量，例如 `GROUP BY a, b` |
| `mcv` | 多列最常见组合，修正多个等值条件同时出现时的估算 |

扩展统计由 `ANALYZE` 收集：统计对象定义在 `pg_statistic_ext`，收集结果在 `pg_statistic_ext_data`。它们适合列组合相关、且确实导致坏计划的情况；不要为所有组合都建，否则只是浪费 `ANALYZE` 和规划时间。

函数依赖统计只适用于「列 = 常量」或「列 IN 常量」这类简单等值条件，不适用于范围、`LIKE`、列与列比较、列与表达式比较。它还会假设相关条件彼此兼容，因此 `city = 'San Francisco' AND zip = '90210'` 这种实际零行的组合，不会被它识别为矛盾。

## 14.3 用显式 JOIN 控制 Planner

多表连接的计划空间增长很快。三张表还好，六到七张可能已经让规划变慢，超过十张通常不可能穷举所有连接顺序。PostgreSQL 在表多时会从穷举搜索切换到遗传算法搜索，由 `geqo_threshold` 控制。

对 inner join 而言，不同的连接顺序语义相同，但成本可能差很多。planner 通常会探索多种顺序；但以下情况会限制它：

- `FULL JOIN` 完全固定连接顺序；
- `LEFT JOIN` / `RIGHT JOIN` 会限制一部分顺序，但仍可能重排；
- `INNER JOIN`、`CROSS JOIN`、普通 `JOIN` 在语义上等同于把表列在 `FROM` 里，不会限制顺序。

如果默认计划不好，可以用显式 `JOIN` 嵌套表达你想要的顺序，并设置：

```sql
SET join_collapse_limit = 1;
```

这会让 planner 尊重 `JOIN` 的括号结构。例如：

```sql
SELECT *
FROM a
JOIN (b JOIN c ON b.ref = c.id) ON a.id = b.id;
```

它不一定比 planner 自己选得更好；前提是你确实知道更好的顺序。显式 JOIN 还能减少规划时间，尤其是在表很多时。

相关参数是 `from_collapse_limit`：如果展开后父查询的 FROM 项数不超过该值，planner 才会把子查询展开到父查询；超过则不展开。展开通常能得到更好的计划，但会增加连接搜索空间；不展开则规划更快，但可能错过优化。

经验上：

- 想让显式 JOIN 控制顺序：`join_collapse_limit = 1`；
- 想让显式 JOIN 和子查询行为一致：把 `join_collapse_limit` 设为与 `from_collapse_limit` 相同；
- 大多数普通查询不需要手动干预，先用 `EXPLAIN` 证明 planner 确实选错了。

## 14.4 批量加载数据

首次灌数据或大批量导入，和日常 OLTP 是两种负载。目标是最小化 WAL、索引维护、约束检查和提交次数。

### 14.4.1 关闭自动提交

多条 `INSERT` 时，用一个大事务包起来，最后只提交一次：

```sql
BEGIN;
-- 多条 INSERT
COMMIT;
```

逐行提交会让每行都做一次事务提交工作。大事务还有一个好处：中途失败会整体回滚，不会留下半批数据。

### 14.4.2 使用 COPY

`COPY` 针对大批量加载优化，通常比 `INSERT` 快得多；即使使用 prepared statement 并批量放在一个事务里，`COPY` 往往仍然更快。`COPY` 是单条命令，不需要为了它关闭 autocommit。

如果不能用 `COPY`，可以 `PREPARE` 一个 `INSERT`，反复 `EXECUTE`，减少重复解析和规划。

当 `wal_level = minimal` 且 `COPY` 与前面的 `CREATE TABLE` 或 `TRUNCATE` 在同一事务中时，新加载的数据可能不需要写 WAL：出错时直接删除新文件即可。其他 `wal_level` 下，普通表的 `COPY` 仍要写 WAL；unlogged / temp 表是例外。

### 14.4.3 删除索引

给新表灌数据，最快的方式通常是：

1. 建表；
2. `COPY` 导入；
3. 再建索引。

在已有数据上建索引，比每插一行维护索引快。

如果是往已有大表追加数据，也可以考虑先删索引、导入、再重建。但索引缺失期间，其他查询会变慢；唯一索引删除期间还会失去唯一性检查，要谨慎。

### 14.4.4 删除外键约束

外键检查可以批量做，逐行做更慢。灌大量数据时，删除外键、导入、再重建，可能更快。

更重要的是：已有外键时，每插入一行都要在待触发事件队列里放一条记录。几百万行可能把队列撑爆，导致大量换页甚至命令失败。因此大批量加载时，删除并重建外键有时不是「优化」，而是「必须」。

如果不能让约束暂时缺失，通常只能把加载拆成更小的事务。

### 14.4.5 提高 maintenance_work_mem

临时提高 `maintenance_work_mem` 可以加速：

- `CREATE INDEX`
- `ALTER TABLE ADD FOREIGN KEY`

它**不会**直接加速 `COPY` 本身。只有当你同时在建索引/外键时才有意义。

### 14.4.6 提高 max_wal_size

大量写入会触发比平时更频繁的 checkpoint。每次 checkpoint 都要把脏页刷到磁盘。临时提高 `max_wal_size` 可以减少 checkpoint 次数，从而加快批量加载。

### 14.4.7 关闭 WAL 归档和流复制

如果启用了 WAL 归档或流复制，并且判断「加载完成后重新做一次基础备份」比处理海量增量 WAL 更划算，应该在**加载前**临时设置：

- `wal_level = minimal`
- `archive_mode = off`
- `max_wal_senders = 0`

这些设置需要重启；关闭归档后，加载期间的 WAL 不进入归档、也不发给备库，旧基础备份不能再用于归档恢复或备库，备库需要重新做基础备份，存在数据丢失风险。加载完成后要恢复设置，并重新做基础备份。

### 14.4.8 加载后 ANALYZE

数据分布发生显著变化后，强烈建议跑 `ANALYZE`。否则 planner 还在用旧统计，可能选错计划。`VACUUM ANALYZE` 也可以；autovacuum 可能会自动做，但大批量导入后手动跑一次更可控。

### 14.4.9 pg_dump 注意事项

`pg_dump` 默认使用 `COPY`，完整 schema+data dump 通常会把数据放在建索引和外键之前，已经替你做了部分优化。恢复时还可以：

- 调大 `maintenance_work_mem` 和 `max_wal_size`；
- 如果使用归档/流复制，考虑恢复期间临时关闭；
- 用 `pg_dump` / `pg_restore` 的 `-j` 并行；
- 用 `-1` / `--single-transaction` 把整个恢复放进一个事务（但任何小错误会回滚全部，可能丢掉数小时工作）；
- 恢复后跑 `ANALYZE`。

`-1/--single-transaction` 不能和 `-j` 同时使用，也不能和 `--create` 同时使用；`pg_dump -j` 只能配合 directory 格式，`pg_restore -j` 只支持 custom/directory 归档。

data-only dump 仍然使用 `COPY`，但不会自动删/建索引，也通常不处理外键；需要你自己决定是否删索引、删外键。`--disable-triggers` 会**取消**外键验证，而不是延后验证，可能灌入坏数据。

## 14.5 非持久化设置

持久性保证已提交事务在崩溃或断电后仍然存在，但会带来开销。如果数据可以重建、丢失也无所谓，可以牺牲持久性换性能：

| 设置 | 作用 | 风险 |
| --- | --- | --- |
| 数据目录放到内存文件系统 | 去掉数据库磁盘 I/O | 容量受内存限制，重启即丢 |
| `fsync = off` | 不强制刷盘 | 操作系统崩溃可能丢数据或损坏 |
| `synchronous_commit = off` | 提交不等待 WAL 刷盘 | 数据库崩溃可能丢最近事务，但不会造成数据损坏 |
| `full_page_writes = off` | 不防部分页写 | 崩溃时可能损坏页面 |
| 提高 `max_wal_size` / `checkpoint_timeout` | 减少 checkpoint | `/pg_wal` 占用变大 |
| 使用 unlogged table | 不写 WAL | 崩溃后表会被清空，不 crash-safe |

官方说明，除明确列出的例外，这些设置下数据库软件崩溃仍能保持持久性；操作系统突然崩溃或断电才会带来数据丢失或损坏风险。例外是：内存文件系统重启即丢；`synchronous_commit = off` 可能在数据库崩溃时丢最近事务（但不会造成数据损坏）；unlogged table 崩溃后会被清空。除非数据是测试数据、缓存或可重建数据，否则不要打开这些选项。

## 性能排查实战顺序

### 1. 先拿到真实计划和真实数据量

```sql
EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT ...;
```

需要给程序解析时用：

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT ...;
```

不要只看 `EXPLAIN` 的成本估算，也不要在小规模测试数据上推断大表计划。

### 2. 找「估算 vs 实际」偏差最大的节点

先看每个节点的 `rows` 估算和 `actual rows`，再看 `loops`、`Buffers`、`Sort Method`、`Hash Batches`。真正的问题通常集中在某一两个节点。

常见信号：

| 现象 | 可能原因 |
| --- | --- |
| 实际行数远大于估算 | 统计信息过期、列相关、条件选择性估错 |
| `loops` 很大 | Nested Loop 选错，内层被反复执行 |
| `Rows Removed by Filter` 很大 | 条件不能走索引，或索引不匹配 |
| `Rows Removed by Index Recheck` 很高 | 索引是 lossy 的，例如 GiST/BRIN，需要回表精确检查 |
| `Heap Fetches` 很高 | index-only scan 受 visibility map 限制，可能需要 `VACUUM` |
| `Sort Method: external` | 排序溢出磁盘，考虑 `work_mem` 或索引 |
| `Hash Batches > 1` | 哈希表溢出，考虑 `work_mem` |
| `shared read` 高、`hit` 低 | 缓存不足或访问模式随机 |
| `Disabled: true` | 用了 `enable_*` 诊断参数，当前计划不是正常选择 |

### 3. 先修统计，再改 SQL

顺序建议：

1. `ANALYZE`；
2. 检查统计目标是否需要提高；
3. 列相关时建 `CREATE STATISTICS`；
4. 再检查索引、表达式、类型转换和 `WHERE` 写法；
5. 最后才考虑调 `work_mem`、`random_page_cost` 等参数。

直接改成本参数而不先修统计，通常只是把错误估算掩盖成另一种错误计划。

### 4. 需要时再干预 JOIN 顺序

只有 `EXPLAIN` 证明 planner 确实选错顺序，且你知道更好的顺序时，才用显式 `JOIN` + `join_collapse_limit = 1`。否则让 planner 自己搜。

### 5. 批量加载单独处理

批量导入不要套用 OLTP 的参数和流程：

- 大事务 / `COPY`；
- 先数据后索引；
- 必要时删外键、重建；
- 调 `maintenance_work_mem`、`max_wal_size`；
- 完成后 `ANALYZE`。

## 本章小结

- `EXPLAIN` 看计划树，`EXPLAIN ANALYZE` 看实际行数、耗时、循环次数和缓冲区。
- 成本是相对单位，不是毫秒；`rows` 是节点输出行数，不是扫描行数。
- 先看估算与实际行数的偏差，再决定是统计、索引、SQL 还是内存参数的问题。
- 单列统计不够时，用函数依赖、n-distinct、MCV 扩展统计修正相关性。
- 显式 JOIN 可以控制顺序和规划时间，但前提是你确实知道更好的顺序。
- 批量加载的核心是减少提交、索引维护、约束检查和 WAL。
- 非持久化设置只适合可丢、可重建的数据；不要拿生产数据赌。

## 原文

- [Chapter 14. Performance Tips](https://www.postgresql.org/docs/19/performance-tips.html)
- [14.1 Using EXPLAIN](https://www.postgresql.org/docs/19/using-explain.html)
- [14.2 Statistics Used by the Planner](https://www.postgresql.org/docs/19/planner-stats.html)
- [14.3 Controlling the Planner with Explicit JOIN Clauses](https://www.postgresql.org/docs/19/explicit-joins.html)
- [14.4 Populating a Database](https://www.postgresql.org/docs/19/populate.html)
- [14.5 Non-Durable Settings](https://www.postgresql.org/docs/19/non-durability.html)
