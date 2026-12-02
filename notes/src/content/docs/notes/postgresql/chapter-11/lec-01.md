---
title: 11 索引：从 B-tree 到覆盖索引
description: 按 PostgreSQL 19 官方 Chapter 11 的顺序精读索引：索引类型、多列与排序、组合扫描、唯一/表达式/部分索引、index-only scan、操作符类、排序规则与使用诊断。
sidebar:
  order: 1
---

索引是 PostgreSQL 里最容易被「先加一个再说」的东西，也是最容易让写入变慢的东西。它的本质不是缓存，而是从表数据派生出来、由数据库自动维护的辅助数据结构：读的时候帮你缩小范围，写的时候让你多维护一份数据。

本章按官方 Chapter 11 的顺序展开。先记住三个判断，后面每一节都可以放回这三条里：

1. **能不能用**：查询里的操作符、表达式和谓词，是否和索引匹配？
2. **值不值得用**：planner 估算的返回行数、数据分布和访问方式，是否让索引比顺序扫描更便宜？
3. **维护代价有多大**：索引占多少空间，插入、更新、删除要多写多少？

> 本章依据 PostgreSQL 19 官方文档。`current` 会随版本变化，文中的 skip scan、`NULLS NOT DISTINCT` 等能力在旧版本上不一定存在。

## 11.1 引言：索引解决什么问题

假设有一张表：

```sql
CREATE TABLE test1 (
    id integer,
    content varchar
);
```

应用反复执行：

```sql
SELECT content FROM test1 WHERE id = 42;
```

如果没有索引，PostgreSQL 只能把 `test1` 从头到尾扫一遍，逐行判断 `id` 是否等于 42。当表很大、命中行很少时，这种顺序扫描（sequential scan）做了大量无用功。

如果提前在 `id` 上建了索引：

```sql
CREATE INDEX test1_id_index ON test1 (id);
```

数据库就可以用一棵搜索树快速定位到匹配项，而不必读完整张表。书末索引是个好类比：读者先查「关键词 → 页码」，再翻到对应页，而不是从第一页读到最后一页。作者要预判读者会查什么，数据库设计者也要预判应用会按什么条件查。

索引名可以自由选择，但应该让人以后能看懂它是做什么的。删除索引用：

```sql
DROP INDEX test1_id_index;
```

索引可以随时增删。创建之后不需要手工维护：表被修改时，PostgreSQL 会自动更新索引；查询时，planner 认为走索引更便宜才会走。这里有两个关键词：

- **自动维护**不等于「免费」：每次写入都可能要改索引。
- **可以走**不等于「一定走」：最终由基于成本的优化器决定。

统计信息会影响这个决定，所以应该定期执行 `ANALYZE`。它会收集列的数据分布，让 planner 能估算「这个条件大概返回多少行」。没有统计信息时，优化器只能猜，猜出来的成本通常不可靠。大批量导入数据后手动跑一次 `ANALYZE` 很常见；autovacuum 也会负责一部分统计信息更新。

索引不只服务于 `SELECT`。带搜索条件的 `UPDATE`、`DELETE` 也能利用索引；如果索引列参与连接条件，连接查询也可能显著变快。

从形式上看，PostgreSQL 索引最适合优化这种形状的条件：

```text
被索引的列  <可索引操作符>  比较值
```

例如 `id = 42`、`created_at >= '2026-01-01'`。这里的「可索引操作符」不是任意操作符，而是该索引的操作符类（operator class）支持的成员。比较值不能是 volatile 表达式，也不能引用被索引的表本身：前者每次求值可能不同，后者在扫描开始前拿不到常量比较值，两者都会让索引无法预先定位。

有些条件可以通过等价变换变成这种形状。例如原来的写法是：

```text
比较值  <操作符>  被索引的列
```

如果这个操作符存在一个「交换子」（commutator），并且交换后的操作符属于索引的操作符类，planner 就可以把条件翻转成可索引形式。

### 生产环境里的建索引

在大表上建索引可能很慢。默认的 `CREATE INDEX` 允许并发读，但会阻塞写入，直到索引建完。对线上表，这通常不可接受，可以使用：

```sql
CREATE INDEX CONCURRENTLY idx_name ON table_name (column_name);
```

并发建索引允许写入继续，但代价是耗时更长，而且失败时可能留下无效索引，需要清理。它也不能在事务块里执行。是否值得用，要看表的大小、写入压力和可接受的维护窗口。

最后一条经常被忽略：索引会拖慢数据修改，还可能阻止 HOT（heap-only tuple）更新。很少使用或从不使用的索引应该删掉，而不是「留着以防万一」。

## 11.2 索引类型

PostgreSQL 核心提供 B-tree、Hash、GiST、SP-GiST、GIN、BRIN 六种索引访问方法，另外还有 `bloom` 等扩展。默认的 `CREATE INDEX` 建的是 B-tree；要选其他类型，用 `USING`：

```sql
CREATE INDEX name ON table_name USING HASH (column_name);
```

每种索引不是「同一种东西的不同写法」，而是不同的数据结构，适合不同的查询形状。

| 类型 | 核心结构 | 最擅长 | 关键限制 |
| --- | --- | --- | --- |
| B-tree | 平衡搜索树 | 等值、范围、排序、前缀匹配 | 不是所有类型/操作符都默认支持 |
| Hash | 32 位哈希表 | 简单等值查询 | 只支持 `=`，不支持范围与排序 |
| GiST | 通用搜索树框架 | 几何、全文检索、最近邻 | 能力由操作符类决定，首列选择性很重要 |
| SP-GiST | 空间分区树框架 | 四叉树、k-d 树、基数树等非平衡结构 | 能力由操作符类决定 |
| GIN | 倒排索引 | 数组、JSONB、全文检索的「包含/存在」 | 通常不擅长范围扫描，写入维护更重 |
| BRIN | 块范围摘要 | 与物理顺序强相关的超大表 | 粒度粗，相关性差时效果很差 |

### 11.2.1 B-tree

B-tree 是默认索引，也是绝大多数场景的首选。它要求数据能按某种顺序排列，因此可以处理等值和范围查询。planner 会在索引列参与这些比较时考虑 B-tree：

```text
<   <=   =   >=   >
```

`BETWEEN`、`IN` 这类由上述比较组合出来的条件也能用 B-tree。索引列上的 `IS NULL` 和 `IS NOT NULL` 同样可以用 B-tree。

模式匹配有一点特殊：只有当 `LIKE` 或 POSIX 正则的模式是常量，并且锚定在字符串开头时，B-tree 才可能使用。例如 `col LIKE 'foo%'`、`col ~ '^foo'` 可以，`col LIKE '%bar'` 不行，因为前缀未知，无法在有序树中定位范围。

如果数据库不使用 C locale，想让 `LIKE`/正则走 B-tree，通常需要专门的操作符类，例如 `text_pattern_ops`、`varchar_pattern_ops`。`ILIKE` 和 `~*` 也有类似限制：只有模式以不受大小写转换影响的非字母字符开头时，才可能利用 B-tree。

B-tree 还能按索引顺序返回数据，所以它不仅能过滤，也可能省掉一次排序。这一点在 11.4 展开。

### 11.2.2 Hash

Hash 索引保存的是索引列值的 32 位哈希码，因此只适合简单等值比较：

```text
=
```

它不支持范围查询，也不能按顺序返回结果。因为索引里存的是哈希码而不是原始值，找到候选行后仍然需要回表确认，所以它也不支持 index-only scan。Hash 的典型价值是：等值查询很多、索引键很大、B-tree 索引显得太重时，Hash 可能更小。

### 11.2.3 GiST

GiST 不是「一种具体的索引」，而是一套通用搜索树框架。它允许不同的操作符类实现不同的索引策略，因此能支持的操作符取决于你用的操作符类。

PostgreSQL 标准发行版里包含面向二维几何类型的 GiST 操作符类，支持 `<<`、`&<`、`&>`、`>>`、`<<|`、`&<|`、`|&>`、`|>>`、`@>`、`<@`、`~=`、`&&` 等操作符。它也能优化最近邻搜索，例如：

```sql
SELECT * FROM places
ORDER BY location <-> point '(101,456)'
LIMIT 10;
```

这会找出距离目标点最近的十个地点。能否这样做，取决于操作符类是否提供距离排序操作符。

GiST 的灵活性来自「把索引能力交给操作符类」，代价也是这个：你必须知道某个类型、某种查询到底有没有对应的操作符类。

### 11.2.4 SP-GiST

SP-GiST 和 GiST 一样是框架，但它面向的是空间分区产生的非平衡结构，例如四叉树、k-d 树、基数树（trie）。它适合「把空间或前缀不断切开」的查询。

标准发行版包含二维点的 SP-GiST 操作符类，支持 `<<`、`>>`、`~=`、`<@`、`<<|`、`|>>` 等操作符。和 GiST 一样，SP-GiST 也能在操作符类支持时做最近邻搜索。

GiST 与 SP-GiST 的区别可以粗略理解为：GiST 更强调通用的平衡搜索树框架，SP-GiST 更强调空间分区和非平衡结构。具体选哪个，仍然要看数据类型、操作符类和实际查询。

### 11.2.5 GIN

GIN 是倒排索引（inverted index）。它适合「一个值里包含多个组成部分」的数据，例如数组、JSONB、全文检索的 `tsvector`。倒排索引会为每个组成部分建立条目，因此查询「是否包含某个元素」时很快。

以数组为例，标准发行版的 GIN 操作符类支持：

```text
<@   @>   =   &&
```

它擅长包含、被包含、重叠和相等判断。标准数组/JSONB GIN 操作符类通常不用于「按范围找连续值」这类查询；它的强项是「值里面有没有这个组件」。需要范围行为时应优先考虑 B-tree，`btree_gin` 只适合特殊的组合场景。

GIN 的写入维护通常比 B-tree 重，因为一个逻辑行可能产生很多索引条目。读多写少、包含查询多的场景更适合它。

### 11.2.6 BRIN

BRIN 是 Block Range INdex 的缩写。它不为每一行保存索引项，而是为表中连续的物理块范围保存摘要。对具有线性排序顺序的类型，最常见的摘要就是每个块范围内的最小值和最大值。

因此 BRIN 支持：

```text
<   <=   =   >=   >
```

它最适合「列值与行的物理存储顺序高度相关」的表。例如日志表按时间追加写入，`created_at` 与物理块顺序基本一致，那么查某个时间范围时，BRIN 可以快速排除大量不相关的块。

BRIN 的索引非常小，但粒度很粗：摘要说「这个块范围可能有匹配」，仍然要回表检查具体行。如果数据打乱后插入，相关性变差，BRIN 的效果会迅速下降。

## 11.3 多列索引

索引可以建在多列上。例如：

```sql
CREATE TABLE test2 (
  major int,
  minor int,
  name varchar
);

CREATE INDEX test2_mm_idx ON test2 (major, minor);
```

目前只有 B-tree、GiST、GIN、BRIN 支持多个键列（key columns）。`INCLUDE` 列是另一回事，支持范围不同：B-tree、GiST、SP-GiST 可以带 included columns。一个索引最多 32 列，`INCLUDE` 列也算在内；这个上限可以在编译 PostgreSQL 时调整。

多列索引最重要的规则是 **B-tree 的左前缀**。假设索引是 `(a, b, c)`：

- `WHERE a = 1` 能用。
- `WHERE a = 1 AND b = 2` 能用。
- `WHERE a = 1 AND b = 2 AND c = 3` 能用。
- 在 PG18 之前，`WHERE a = 1 AND c = 3` 只能用 `a` 来缩小扫描范围，`c` 只能在索引项里继续检查；启用 skip scan 后，如果 `b` 的不同值很少，`c = 3` 也可能参与每次索引查找。
- `WHERE b = 2` 单独使用时，PG18 之前不能用这棵 B-tree 有效定位；PG18 起可能由 skip scan 利用，但前提仍然是 `b` 之外的前导列不同值足够少。

更精确地说：前导列的等值条件，加上第一个没有等值条件的列上的不等式条件，会用来限定索引扫描的区间。更右侧的列仍会在索引中被检查，因此能减少回表次数，但不一定能减少索引本身的扫描量。

举例，索引 `(a, b, c)`，查询：

```sql
WHERE a = 5 AND b >= 42 AND c < 77
```

扫描区间大致是 `a = 5 AND b >= 42`；`c < 77` 会在索引项上过滤，但不会把扫描起点和终点进一步收窄。

### skip scan

较新的 PostgreSQL（18 起）支持 B-tree 的 skip scan。它可以在前导列缺少等值条件时，内部生成「前导列等于某个值」的等值条件，反复做索引查找。

例如索引 `(x, y)`，查询 `WHERE y = 7700`。如果 `x` 的不同值很少，planner 可能认为「对每个 `x` 值分别查 `x = N AND y = 7700`」比全表扫描更便宜。这样即使没有 `x` 的条件，也可能用上索引。

但如果 `x` 的不同值很多，重复查找的次数会爆炸，planner 通常宁愿顺序扫描。skip scan 不是「任何缺失前导列都能用索引」的万能钥匙。

skip scan 也可以在已有部分条件时选择性使用。例如索引 `(a, b, c)`、条件 `a = 5 AND b >= 42 AND c < 77`，扫描会从当前 `a = 5`、`b = N` 分组中第一个 `c >= 77` 的位置，跳到下一个分组 `a = 5`、`b = N + 1` 的起点。`c >= 77` 的行本来就不需要回表，但索引内部是否跳过它们、跳了是否划算，仍由 planner 估算。

### 其他索引类型的多列行为

- **GiST**：查询可以用索引列的任意子集，但第一列对「要扫多少索引」最重要。第一列不同值很少时，GiST 往往效果不佳，即使后面的列很有选择性。
- **GIN**：查询用哪一列都一样，列顺序不影响搜索效率。
- **BRIN**：同样与列顺序基本无关；如果多个 BRIN 索引只有 `pages_per_range` 不同，才会考虑拆成多个。

多列索引要克制使用。大多数场景单列索引就够，超过三列的索引除非查询形态极其固定，否则往往收益有限，还会增加空间和写入成本。

## 11.4 索引与 ORDER BY

索引除了找行，还可能直接按某种顺序返回行，从而省掉显式排序。PostgreSQL 当前支持的索引类型里，只有 B-tree 能提供普通 `ORDER BY` 的有序输出；其他索引返回匹配行的顺序是实现相关的，不能依赖。GiST/SP-GiST 的最近邻距离排序是操作符类提供的特例，见 11.2。

planner 会在两条路里选：

1. 扫描一个顺序匹配的索引，直接得到 `ORDER BY` 需要的顺序。
2. 顺序扫描表，再显式排序。

如果查询要读表中很大一部分，显式排序往往更快，因为顺序访问的磁盘 I/O 更少。索引更适合只取少量行的查询。

一个非常重要的特殊情况是 `ORDER BY ... LIMIT n`。显式排序必须处理所有数据才能确定前 `n` 行；如果索引正好匹配排序，取到前 `n` 行就可以停，不必扫完剩下的数据。分页查询、排行榜查询经常吃这个红利。

默认的 B-tree 按升序、NULL 在最后存储（相同键之间用表的 TID 作为决胜列）。因此正向扫描满足：

```sql
ORDER BY x
-- 等价于 ORDER BY x ASC NULLS LAST
```

反向扫描满足：

```sql
ORDER BY x DESC
-- 等价于 ORDER BY x DESC NULLS FIRST
```

因为 `ORDER BY x DESC` 的默认 NULL 位置就是最前。

建索引时可以调整排序：

```sql
CREATE INDEX test2_info_nulls_low ON test2 (info NULLS FIRST);
CREATE INDEX test3_desc_index ON test3 (id DESC NULLS LAST);
```

单列索引里，`ASC`/`DESC` 和 `NULLS FIRST`/`NULLS LAST` 的组合看起来有冗余，因为反向扫描能覆盖另一套顺序。但多列索引不一样：索引 `(x, y)` 正向扫描满足 `ORDER BY x, y`，反向扫描满足 `ORDER BY x DESC, y DESC`，却不能满足 `ORDER BY x ASC, y DESC`。如果这种混合方向很常见，就需要把索引定义成 `(x ASC, y DESC)` 或 `(x DESC, y ASC)`。

这类非默认排序的索引比较专用，维护成本也真实存在。是否值得，取决于对应查询出现的频率。

## 11.5 组合多个索引

一次索引扫描只能使用同一个索引中、用 `AND` 连接的条件。例如索引 `(a, b)` 可以处理 `WHERE a = 5 AND b = 6`，但 `WHERE a = 5 OR b = 6` 不能直接靠这一个索引完成。

PostgreSQL 可以把多个索引（甚至同一个索引的多次使用）组合起来。做法是：

1. 对每个需要的索引分别扫描，生成一张记录「哪些表行匹配」的位图。
2. 按查询需要把位图做 `AND` 或 `OR`。
3. 最后按位图访问真实表行。

例如：

```sql
WHERE x = 42 OR x = 47 OR x = 53 OR x = 99
```

可以拆成四次 `x` 索引扫描，再把结果做 `OR`。如果 `x` 和 `y` 各有独立索引，`WHERE x = 5 AND y = 6` 也可以分别扫描两个索引，再把位图做 `AND`。

位图访问表行时按物理顺序进行，因为位图就是按物理位置组织的。这减少了随机 I/O，但也意味着原来索引提供的顺序丢了；如果查询还有 `ORDER BY`，通常需要再排序。并且每多扫一个索引就多一份时间，所以 planner 有时宁愿只用其中一个索引做普通索引扫描。

### 多列索引还是多个单列索引

这是索引设计里最常见的取舍之一。假设工作负载有三种查询：

- 只按 `x` 查；
- 只按 `y` 查；
- 同时按 `x` 和 `y` 查。

几种方案：

| 方案 | 适合 | 代价 |
| --- | --- | --- |
| 分别建 `x`、`y` 两个索引 | 前两种查询；第三种靠位图组合 | 同时查两列时通常不如多列索引 |
| 建一个 `(x, y)` 多列索引 | 同时查两列最快 | 只查 `y` 时通常不好用，除非 `x` 的不同值很少、skip scan 有效 |
| `(x, y)` 加 `y` 单列索引 | 同时查两列、只查 `y` 都照顾到 | 索引更多，写入更重 |
| 三个索引都建 | 三种查询都很多、表读远多于写 | 空间和写入成本最高 |

如果只查 `y` 很少见，通常不值得为它多建一个索引；如果表几乎只读、三种查询都常见，三个索引才可能合理。关键不是「索引越多越快」，而是按查询频率和写入成本做权衡。

## 11.6 唯一索引

唯一索引既加速查找，也约束数据。语法是：

```sql
CREATE UNIQUE INDEX name ON table (column [, ...])
  [ NULLS [ NOT ] DISTINCT ];
```

目前只有 B-tree 能声明为唯一索引。索引声明为唯一后，多行不能有相同的索引值。

默认情况下，唯一索引不把 NULL 视为彼此相等，所以一列里可以出现多个 NULL。`NULLS NOT DISTINCT` 会改变这一点，把 NULL 当成相等值，于是最多只能有一个 NULL。

多列唯一索引只有在所有索引列都相等时才拒绝重复。例如 `(a, b)` 上允许 `(1, NULL)` 和 `(1, NULL)` 并存（默认 NULL 不等于 NULL），但不允许两行都是 `(1, 2)`。

定义主键或唯一约束时，PostgreSQL 会自动创建对应的唯一索引。这个索引就是约束的执行机制。不要再手动给唯一列建一个普通索引，那只是重复。

## 11.7 表达式索引

索引列不一定是表里的原始列，也可以是由一列或多列计算出来的标量表达式。例如常见的大小写不敏感查询：

```sql
SELECT * FROM test1 WHERE lower(col1) = 'value';
```

可以建：

```sql
CREATE INDEX test1_lower_col1_idx ON test1 (lower(col1));
```

这样查询就能用索引。如果把索引声明为 `UNIQUE`，它会阻止 `col1` 仅大小写不同的行，也能阻止完全相同的行。于是表达式索引可以表达普通唯一约束表达不了的规则。

另一个例子：

```sql
SELECT * FROM people
WHERE (first_name || ' ' || last_name) = 'John Smith';
```

可以建：

```sql
CREATE INDEX people_names
ON people ((first_name || ' ' || last_name));
```

`CREATE INDEX` 通常要求表达式外层加括号；如果只是单个函数调用，括号可以省略。

表达式索引的维护成本较高：每次插入行，或发生非 HOT 更新时，都要重新计算表达式并写入索引。但查询时不会重新计算，因为索引里已经存了结果。因此它适合「读比写更频繁」的场景。

表达式索引要生效，查询里的表达式必须能匹配索引定义。`lower(col1) = 'value'` 能用 `lower(col1)` 索引，`col1 = 'value'` 通常不能。索引表达式使用的函数还必须是 `IMMUTABLE` 的，否则同一输入可能产生不同结果，索引无法保持一致。

## 11.8 部分索引

部分索引（partial index）只为满足谓词的那部分行建索引。谓词是建索引时写的 `WHERE` 条件：

```sql
CREATE INDEX access_log_client_ip_ix ON access_log (client_ip)
WHERE NOT (client_ip > inet '192.168.100.0'
           AND client_ip < inet '192.168.100.255');
```

这个例子只索引组织外部的访问来源。因为查询外部 IP 时本来就不会命中组织内网的那些行，把它们排除出索引可以减小索引体积、减少写入维护。

部分索引常见的四类用途：

1. **排除常见值**：某个值占表中很大比例，查它本来就不会走索引，不如不索引。
2. **排除不关心的值**：例如订单表里绝大多数已开票，只对少量未开票订单建索引。
3. **做条件唯一约束**：只要求满足谓词的行唯一，例如只允许每个 `(subject, target)` 有一条成功记录。
4. **影响 planner 选择**：在极端数据分布下，让某些查询看不到某个索引。但这是偏门用法，普通优化不应依赖它。

第二个例子：

```sql
CREATE INDEX orders_unbilled_index ON orders (order_nr)
WHERE billed IS NOT TRUE;
```

它能服务：

```sql
SELECT * FROM orders
WHERE billed IS NOT TRUE AND order_nr < 10000;
```

也能服务一个完全不涉及 `order_nr` 的查询：

```sql
SELECT * FROM orders
WHERE billed IS NOT TRUE AND amount > 5000.00;
```

后一个查询会扫描整个部分索引来找出未开票订单。它不如在 `amount` 上建部分索引高效，但如果未开票订单很少，仍然可能划算。

而下面这个查询不能用它：

```sql
SELECT * FROM orders WHERE order_nr = 3501;
```

因为 order 3501 可能是已开票的，也可能是未开票的；查询没有保证一定满足部分索引的谓词。

### 谓词匹配不是定理证明

部分索引要能用，查询的 `WHERE` 必须在逻辑上蕴含索引谓词。PostgreSQL 只做简单的推理，例如能识别 `x < 1` 蕴含 `x < 2`；更复杂的等价变形通常识别不了。谓词必须与查询 `WHERE` 条件中的某一部分精确匹配，或者能由简单不等式关系推出，否则 planner 不会认为索引可用。

匹配发生在查询规划阶段，不是运行阶段。因此，当参数化条件本身需要用来蕴含部分索引谓词时，planner 不能使用该部分索引：`x < ?` 对某些参数值可能蕴含 `x < 2`，但对所有可能参数值并不成立。若查询另有条件精确匹配谓词（例如 `billed IS NOT TRUE`），预编译查询仍可能使用部分索引。

索引列和谓词列不需要相同，但谓词只能涉及被索引表自己的列，并且使用的函数要满足索引对不可变性的要求。

### 不要拿一堆部分索引替代分区

一个常见误区是按分类建很多互不重叠的部分索引：

```sql
CREATE INDEX mytable_cat_1 ON mytable (data) WHERE category = 1;
CREATE INDEX mytable_cat_2 ON mytable (data) WHERE category = 2;
CREATE INDEX mytable_cat_3 ON mytable (data) WHERE category = 3;
-- ...
```

这通常是个坏主意。更好的做法往往是一个普通多列索引：

```sql
CREATE INDEX mytable_cat_data ON mytable (category, data);
```

把 `category` 放前面，查询时先按分类缩小范围。虽然大索引可能多下探几层，但比 planner 逐个检查大量部分索引便宜得多。如果表大到单个索引确实不合适，应改用表分区（partitioning），而不是手工堆部分索引。

部分索引体现的是「你至少和 planner 知道得一样多」：你知道哪些值常见、哪些行不关心、哪些查询最重要。这个判断需要经验，也可能随数据分布变化而失效，所以要定期复核。多数情况下，部分索引相对普通索引的优势很小；只有明确的分布或负载理由才值得用。

## 11.9 Index-only scan 与覆盖索引

PostgreSQL 里所有索引都是二级索引（secondary index）：索引和表的主数据区（heap）分开存储。普通索引扫描找到索引项后，还要回 heap 取整行。索引项通常挨得很近，但它们指向的 heap 行可能散落在各处，因此回表会产生随机 I/O。

index-only scan 的目标是：只读索引，不访问 heap。要成立，有两个基本条件：

1. **索引类型支持**。B-tree 总是支持；GiST 和 SP-GiST 只在部分操作符类上支持；GIN、BRIN 等不支持。底层要求是索引能物理存储、或者能重建每个索引项对应的原始值。GIN 的索引项通常只保存原值的一部分，所以不行。
2. **查询只引用索引里有的列**。例如表有 `x`、`y`、`z`，索引是 `(x, y)`：

```sql
-- 可能 index-only scan
SELECT x, y FROM tab WHERE x = 'key';
SELECT x FROM tab WHERE x = 'key' AND y < 42;

-- 不能：z 不在索引里
SELECT x, z FROM tab WHERE x = 'key';
SELECT x FROM tab WHERE x = 'key' AND z < 42;
```

但还有第三个现实条件：MVCC 可见性。索引项里没有「这行对当前快照是否可见」的信息，只有 heap 里有。PostgreSQL 为每个 heap 页维护一个 visibility map，记录该页上的行是否全部足够旧、对所有当前和未来事务都可见。index-only scan 找到候选索引项后，会检查对应 heap 页的 all-visible 位：

- 位是 1：行可见，可以直接返回索引里的数据，不访问 heap。
- 位是 0：必须去 heap 确认可见性，index-only scan 的优势就没了。

visibility map 比 heap 小几个数量级，通常常驻内存；但如果表刚更新过、页还不是 all-visible，index-only scan 仍然会回表。`VACUUM` 会帮助设置这些位。因此，index-only scan 最适合「大部分行不常变」的表。

### 覆盖索引与 INCLUDE

为了让常用查询只读索引，可以建覆盖索引（covering index）。传统做法是把查询需要的列都放进索引键：

```sql
CREATE INDEX tab_x_y ON tab (x, y);
```

但如果 `y` 只用于返回、不用于过滤，把它放进键里会增大索引、影响排序和多列语义。PostgreSQL 提供 `INCLUDE`：

```sql
CREATE INDEX tab_x_y ON tab (x) INCLUDE (y);
```

`y` 是 payload 列，不是搜索键。它可以是索引本身不支持的类型，因为索引机制不解释它，只存储它。如果索引是唯一的：

```sql
CREATE UNIQUE INDEX tab_x_y ON tab (x) INCLUDE (y);
```

唯一性只约束 `x`，不约束 `x, y` 的组合。

使用 `INCLUDE` 要保守，尤其是宽列：

- 索引元组可能超过索引类型允许的最大尺寸，导致插入失败。
- payload 列会复制表中的数据，让索引变大、扫描变慢。
- 如果表更新频繁、visibility map 经常不是 all-visible，最终还是得回 heap；这时把宽列放进索引没有收益。

当前 `INCLUDE` 只支持 B-tree、GiST、SP-GiST，而且 included column 不能是表达式。

在 `INCLUDE` 出现之前，人们常把 payload 列写成普通尾部索引列，例如 `(x, y)`，即使从不拿 `y` 做 `WHERE`。这能工作，但这类列不能用来实现「只对 x 唯一」的约束；把 payload 列放在前导位置更是不明智。

B-tree 还有后缀截断（suffix truncation）：上层索引页会去掉非键列；如果键列前缀已经足够描述下层元组，也会截断一个或多个尾部键列。`INCLUDE` 明确把列标记为非键列，能可靠地让上层元组保持较小。

### 表达式索引与部分索引的特殊情况

原则上，表达式索引也可以做 index-only scan。例如索引 `f(x)`，查询 `SELECT f(x) FROM tab WHERE f(x) < 1;` 可以只读索引。但当前 planner 的判断比较保守：它要求查询需要的所有「列」都能从索引获得。上面的例子里 `x` 只出现在 `f(x)` 中，但 planner 仍可能认为需要 `x`，从而放弃 index-only scan。可以在索引里加上 `INCLUDE (x)` 作为 workaround：

```sql
CREATE INDEX tab_f_x ON tab (f(x)) INCLUDE (x);
```

另一个限制是：planner 不一定会把不在可索引 `WHERE` 中的 `f(x)` 也匹配到索引列。简单查询通常没问题，连接查询里更容易失效。

部分索引也可以做 index-only scan。例如：

```sql
CREATE UNIQUE INDEX tests_success_constraint
ON tests (subject, target)
WHERE success;
```

查询：

```sql
SELECT target FROM tests
WHERE subject = 'some-subject' AND success;
```

`success` 不在索引结果列里，但索引谓词已经保证所有条目都满足 `success = true`，所以计划不需要再检查它。PostgreSQL 9.6 及以后能识别这种情况。

判断是否真的走了 index-only scan，看 `EXPLAIN ANALYZE` 里的 `Index Only Scan` 和 `Heap Fetches`。如果 `Heap Fetches` 很高，说明 visibility map 没帮上忙，收益可能有限。

## 11.10 操作符类与操作符族

索引定义可以为每个索引列指定操作符类（operator class）：

```sql
CREATE INDEX name ON table (
  column opclass [(opclass_options)] [sort options] [, ...]
);
```

操作符类决定这个索引在该列上能用哪些操作符、用哪些比较函数。例如 `int4` 的 B-tree 索引默认使用 `int4_ops`，它包含 `int4` 的比较函数。多数情况下默认操作符类就够。

需要操作符类的根本原因是：同一个数据类型可能有多种有意义的排序方式。例如复数可以按绝对值排序，也可以按实部排序；可以为两种行为各定义一个操作符类，建索引时选择合适的那一个。操作符类决定基本排序，之后还可以用 `COLLATE`、`ASC`/`DESC`、`NULLS FIRST`/`NULLS LAST` 调整。

PostgreSQL 还内置了一些非默认操作符类，最重要的是模式匹配相关的：

- `text_pattern_ops`
- `varchar_pattern_ops`
- `bpchar_pattern_ops`

它们分别用于 `text`、`varchar`、`char`。和默认操作符类的区别是：它们严格按字符逐个比较，而不是按 locale 相关的排序规则比较。因此，在非 C locale 下，它们适合 `LIKE` 和 POSIX 正则这类模式匹配查询：

```sql
CREATE INDEX test_index ON test_table (col varchar_pattern_ops);
```

注意：如果还希望普通的 `<`、`<=`、`>`、`>=` 查询也能用索引，通常还需要一个默认操作符类的索引。`xxx_pattern_ops` 不能支持这些不等式查询；等值查询则可以用。同一个列上可以建多个不同操作符类的索引。如果数据库使用 C locale，就不需要这些 pattern ops，默认操作符类的索引已经能支持模式匹配。

查看系统里定义了哪些操作符类：

```sql
SELECT am.amname AS index_method,
       opc.opcname AS opclass_name,
       opc.opcintype::regtype AS indexed_type,
       opc.opcdefault AS is_default
FROM pg_am am, pg_opclass opc
WHERE opc.opcmethod = am.oid
ORDER BY index_method, opclass_name;
```

`psql` 里还有更方便的 `\dAc`、`\dAf`、`\dAo`。

操作符类本身只是一个更大结构——操作符族（operator family）——的子集。当多个数据类型行为相似时，可以把它们的操作符类放进同一个操作符族，并定义跨类型操作符，让索引支持跨类型的比较。跨类型操作符属于操作符族，但不属于其中某一个单独的操作符类。

一个直观理解：

- **操作符类**：某个类型在某种索引方法下的「能力包」。
- **操作符族**：把兼容类型的「能力包」组织在一起，让它们可以互相比较。

查看操作符类所属的族：

```sql
SELECT am.amname AS index_method,
       opc.opcname AS opclass_name,
       opf.opfname AS opfamily_name,
       opc.opcintype::regtype AS indexed_type,
       opc.opcdefault AS is_default
FROM pg_am am, pg_opclass opc, pg_opfamily opf
WHERE opc.opcmethod = am.oid AND
      opc.opcfamily = opf.oid
ORDER BY index_method, opclass_name;
```

## 11.11 索引与排序规则

每个索引列只能支持一种排序规则（collation）。如果同一个列需要按多种排序规则查询，就可能需要多个索引。

例如：

```sql
CREATE TABLE test1c (
    id integer,
    content varchar COLLATE "x"
);

CREATE INDEX test1c_content_index ON test1c (content);
```

索引自动使用底层列的排序规则。因此：

```sql
SELECT * FROM test1c WHERE content > 'constant';
```

默认使用列的 collation，可能用这个索引。但如果查询显式指定另一种排序规则：

```sql
SELECT * FROM test1c
WHERE content > 'constant' COLLATE "y";
```

原来的索引不能加速这个查询；如果这类查询足够重要，可以为 `"y"` 再建一个索引：

```sql
CREATE INDEX test1c_content_y_index
ON test1c (content COLLATE "y");
```

排序规则影响的不只是显示顺序，还影响比较结果和索引中的排序，因此它直接决定索引是否可用。

## 11.12 检查索引使用情况

PostgreSQL 索引不需要像某些系统那样手工重建或调优，但仍然必须检查实际工作负载到底用了哪些索引。

单条查询用 `EXPLAIN` 看计划，用 `EXPLAIN ANALYZE` 看实际执行时间和行数。整个服务器的索引使用统计可以从累计统计系统里查，例如 `pg_stat_user_indexes` 的 `idx_scan`。不过要注意：统计计数不是判断索引价值的唯一依据，低使用率也可能只是统计周期不够长。

官方给出了一套很实用的排查顺序：

1. **先跑 `ANALYZE`**。没有统计信息，planner 只能使用默认假设，几乎必然不准。看索引使用情况前不跑 `ANALYZE`，基本等于白看。
2. **用真实数据实验**。测试数据只能告诉你测试数据需要什么索引。尤其不要用很小的数据集下结论：从 10 万行里选 1000 行可能值得索引，从 100 行里选 1 行通常不值得，因为 100 行可能只占一个磁盘页，顺序读一页已经是最快的方式。
3. **注意测试数据的分布**。值过于相似、完全随机、或按顺序插入，都会让统计信息偏离真实数据。
4. **需要时强制走索引做诊断**。可以临时设置 `enable_seqscan = off`、`enable_nestloop = off` 来强烈不建议使用这些计划（并不能完全禁止）。如果这样仍然走顺序扫描，通常说明索引根本不可用，或者查询条件与索引不匹配。
5. **对比有索引和没索引的实际耗时**。如果强制后走了索引，有两种可能：planner 本来是对的，索引确实不划算；或者成本估算不准。用 `EXPLAIN ANALYZE` 看实际行数、循环次数和耗时。
6. **成本估算不准时，分两头查**。总成本来自每个计划节点的单位成本乘以选择性估算；单位成本可以用运行时参数调整，选择性估算则依赖统计信息。可以先用 `ALTER TABLE ... ALTER COLUMN ... SET STATISTICS` 提高统计目标，然后对该表执行 `ANALYZE`（或等 autoanalyze）真正收集统计信息，再考虑调整成本常数。仍不理想时，才考虑显式强制，并把它当作诊断手段而不是长期方案。

一个更现代的日常做法是：

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT ...;
```

`BUFFERS` 能看出实际读了多少块、命中多少缓存，对判断「索引看起来走了，但 I/O 更差」很有帮助。

## 本章小结

把第 11 章压缩成几句话：

- 默认先用 B-tree；等值、范围、排序、前缀匹配大多归它管。
- Hash 只做等值；GiST/SP-GiST 是框架，能力看操作符类；GIN 擅长「包含/存在」；BRIN 适合与物理顺序强相关的超大表。
- 多列 B-tree 的核心是左前缀；等值列放前面，范围列放后面，别指望缺失前导列时一定能用索引。
- 索引不仅能过滤，还能提供 `ORDER BY` 顺序；`LIMIT` 会放大这个优势。
- 多个索引可以通过位图组合，但会失去顺序并增加扫描成本。
- 唯一索引、表达式索引、部分索引都是「在特定约束或查询形态下」的工具，不是越多越好。
- index-only scan 的关键不是「有覆盖索引」就完事，还要看索引类型、查询列和 visibility map。
- 最后，一切用 `EXPLAIN (ANALYZE, BUFFERS)` 和真实数据验证；索引设计的终点是实际负载，不是语法。

## 原文

- [Chapter 11. Indexes](https://www.postgresql.org/docs/19/indexes.html)
- [11.1 Introduction](https://www.postgresql.org/docs/19/indexes-intro.html)
- [11.2 Index Types](https://www.postgresql.org/docs/19/indexes-types.html)
- [11.3 Multicolumn Indexes](https://www.postgresql.org/docs/19/indexes-multicolumn.html)
- [11.4 Indexes and ORDER BY](https://www.postgresql.org/docs/19/indexes-ordering.html)
- [11.5 Combining Multiple Indexes](https://www.postgresql.org/docs/19/indexes-bitmap-scans.html)
- [11.6 Unique Indexes](https://www.postgresql.org/docs/19/indexes-unique.html)
- [11.7 Indexes on Expressions](https://www.postgresql.org/docs/19/indexes-expressional.html)
- [11.8 Partial Indexes](https://www.postgresql.org/docs/19/indexes-partial.html)
- [11.9 Index-Only Scans and Covering Indexes](https://www.postgresql.org/docs/19/indexes-index-only-scans.html)
- [11.10 Operator Classes and Operator Families](https://www.postgresql.org/docs/19/indexes-opclass.html)
- [11.11 Indexes and Collations](https://www.postgresql.org/docs/19/indexes-collations.html)
- [11.12 Examining Index Usage](https://www.postgresql.org/docs/19/indexes-examine.html)
