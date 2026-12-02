---
title: PostgreSQL 笔记
description: 从索引、全文检索、并发控制到性能优化，按官方文档章节梳理 PostgreSQL 的存储、事务与执行计划。
sidebar:
  label: PostgreSQL 笔记
  order: 4
---

这个系列不按「SQL 语法大全」组织，而是沿着 PostgreSQL 官方文档的主题章节，把「它为什么这样设计、什么时候该用、代价在哪里」串起来。

先写索引，是因为索引同时连接了三个最常遇到的问题：查询为什么慢、写入为什么变慢、`EXPLAIN` 里为什么没走索引。把这一章读透，再看查询计划、MVCC 和 `VACUUM` 会顺很多。接着写全文检索，是因为它把上一章的 GIN/GiST、表达式索引和操作符类真正落到一个完整功能里。并发控制回答多个事务同时读写时谁看到什么、谁等待；性能优化则把这些线索收束成一套排查方法。

## 阅读路线

### 第 11 章 · 索引

- [11 索引：从 B-tree 到覆盖索引](/notes/postgresql/chapter-11/lec-01/)——索引类型、多列与排序、组合索引、唯一/表达式/部分索引、index-only scan、操作符类与使用诊断

### 第 12 章 · 全文检索

- [12 全文检索：从 tsvector 到 GIN](/notes/postgresql/chapter-12/lec-01/)——`tsvector`/`tsquery`、查询解析、ranking、headline、GIN/GiST、parser/dictionary 与配置调试

### 第 13 章 · 并发控制

- [13 并发控制：MVCC、隔离级别与锁](/notes/postgresql/chapter-13/lec-01/)——快照隔离、Serializable/SSI、表锁与行锁、死锁、咨询锁、应用层一致性与索引并发

### 第 14 章 · 性能优化

- [14 性能优化：读懂计划、统计与批量加载](/notes/postgresql/chapter-14/lec-01/)——`EXPLAIN`/`ANALYZE`、统计信息、JOIN 顺序、批量导入与非持久化设置

### 后续计划

- 表访问方法与存储布局：heap、TOAST、HOT、页与元组
- 例行维护：`VACUUM`、`ANALYZE`、autovacuum、表膨胀
- 备份恢复、高可用、监控与日常运维

## 阅读建议

- 没系统用过索引的，先按第 11 章的顺序读；后半章会反复回到「B-tree 的左前缀」和「planner 按成本选计划」这两条主线。
- 已经会写 `CREATE INDEX` 的，可以重点看 11.3、11.5、11.8、11.9：这四节最容易出现「索引建了但没用上」或「索引反而拖慢写入」。
- 全文检索不要只记函数名：先理解 token → lexeme → `tsvector` 的流水线，再看 GIN 索引和 ranking，排查时用 `ts_debug` 比猜快。
- 并发控制先分清「隔离级别解决什么」和「显式锁解决什么」：前者决定快照，后者决定冲突时谁等谁；Serializable 不是免费的，必须配重试。
- 性能优化按「计划 → 估算 vs 实际 → 统计 → SQL/索引 → 参数」的顺序排查，不要一上来就调 `work_mem` 或成本常数。
- 所有示例都以 PostgreSQL 19 的官方文档为基准；旧版本可能没有 skip scan、`NULLS NOT DISTINCT` 或 `INCLUDE` 的某些行为。
