---
title: 13 并发控制：MVCC、隔离级别与锁
description: 按 PostgreSQL 19 官方 Chapter 13 精读并发控制：MVCC 快照、三种隔离级别、表锁/行锁/咨询锁、死锁、应用层一致性与索引并发。
sidebar:
  order: 1
---

并发控制要解决的问题不是「怎么让 SQL 跑得快」，而是「多个事务同时读写时，谁应该看到什么、谁应该等待、冲突时谁回滚」。

PostgreSQL 的主要答案是 **MVCC**（Multiversion Concurrency Control，多版本并发控制）：每次查询看一个数据快照，读不阻塞写，写也不阻塞读。只有在需要更强约束或特定冲突点时，才使用显式锁。最严格的 Serializable 也是在这个基础上加监控，而不是把读全部变成阻塞锁。

这一章可以按四条主线读：

1. **隔离级别**决定你看到的快照和可能遇到的异常；
2. **显式锁**决定冲突时谁等谁；
3. **应用层一致性**决定业务规则该用 Serializable 还是手写锁；
4. **失败处理与索引并发**决定线上能不能稳定运行。

## 13.1 引言

PostgreSQL 内部用 MVCC 维护一致性。每条 SQL 语句看到一个「过去某个时间点」的数据版本，而不是底层数据的当前状态。这样，并发事务更新同一行时，语句不会看到对方做到一半的中间状态，从而提供事务隔离。

MVCC 的核心优势是：**读锁和写锁不冲突**。查询数据不需要等待写入，写入也不需要等待查询。PostgreSQL 即使提供最严格的 Serializable，也仍然保持「读不阻塞写、写不阻塞读」这个保证——靠的是 Serializable Snapshot Isolation（SSI），而不是传统两阶段锁。

PostgreSQL 也提供表级锁、行级锁和咨询锁（advisory lock），用于 MVCC 不够用或需要显式管理冲突点的场景。但通常正确使用 MVCC 比到处加锁性能更好。

## 13.2 事务隔离

SQL 标准定义四个隔离级别：

- Read Uncommitted
- Read Committed
- Repeatable Read
- Serializable

标准用「哪些异常不允许出现」来定义它们：

| 异常 | 含义 |
| --- | --- |
| dirty read | 读到另一个未提交事务写入的数据 |
| nonrepeatable read | 同一事务再次读同一行，发现被另一个已提交事务改过 |
| phantom read | 同一事务再次执行同一查询，发现满足条件的行集合变了 |
| serialization anomaly | 一组事务成功提交后的结果，不符合任何一种串行执行顺序 |

PostgreSQL 可以接受四种隔离级别，但内部只实现三种：**Read Uncommitted 的行为等同于 Read Committed**。因为对 MVCC 架构来说，这是唯一合理的映射。

另外，PostgreSQL 的 Repeatable Read 比 SQL 标准要求更强：它不允许 phantom read。标准只规定最低保证，提供更强保证是允许的。

| 隔离级别 | PostgreSQL 实际行为 |
| --- | --- |
| Read Uncommitted | 等同于 Read Committed |
| Read Committed | 每条语句一个快照；不出现 dirty read；可能出现 nonrepeatable read、phantom read、serialization anomaly |
| Repeatable Read | 整个事务一个快照；不出现 dirty/nonrepeatable/phantom；仍可能出现 serialization anomaly |
| Serializable | 在 Repeatable Read 基础上检测危险模式；不出现上述异常；可能因 serialization failure 回滚 |

设置隔离级别：

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- 或
SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;
```

有一个经常被忽略的特殊点：**sequence 不是事务性的**。`nextval()` 的变更立即对其他事务可见，而且即使事务回滚也不会回退。`serial` / `identity` 列的计数器也是这样。不要把 sequence 当成可以回滚的业务数据。

### 13.2.1 Read Committed

Read Committed 是 PostgreSQL 的默认隔离级别。

一个不带 `FOR UPDATE/SHARE` 的 `SELECT`：

- 只看到查询开始前已提交的数据；
- 看不到未提交数据；
- 也看不到查询执行期间其他事务新提交的数据；
- 但能看到本事务之前尚未提交的修改。

因此，同一个事务里的两条 `SELECT` 可能看到不同数据，只要另一事务在两条语句之间提交了修改。

`UPDATE`、`DELETE`、`SELECT FOR UPDATE`、`SELECT FOR SHARE` 在找目标行时也只找「命令开始时已提交」的行。但如果目标行已经被另一个并发事务更新、删除或加锁，当前命令会等待对方提交或回滚：

- 对方回滚：当前命令继续处理原来的行；
- 对方提交且删除：当前命令忽略这一行；
- 对方提交且更新：当前命令在**更新后的版本**上重新检查 `WHERE`，如果仍匹配，就基于新版本执行。

这意味着单条写命令可能看到同一行的一个「未来版本」，却看不到其他行上的并发变化。对简单、目标明确的操作没问题；对复杂搜索条件就可能不一致。

例如账户转账，两条 `UPDATE` 各自只改一个确定账户，看到目标行的新版本是合理的：

```sql
BEGIN;
UPDATE accounts SET balance = balance + 100.00 WHERE acctnum = 12345;
UPDATE accounts SET balance = balance - 100.00 WHERE acctnum = 7534;
COMMIT;
```

但复杂条件可能出问题。假设 `website` 表有 `hits = 9` 和 `hits = 10` 两行：

```sql
BEGIN;
UPDATE website SET hits = hits + 1;
-- 另一个会话执行：DELETE FROM website WHERE hits = 10;
COMMIT;
```

`DELETE` 最后不会删掉任何行。它开始时只看到 `9` 和 `10`，但 `9` 被跳过；等它拿到锁时，`10` 已经变成 `11`，不再满足条件。结果是：更新前后都有一行 `hits = 10`，但 `DELETE` 没有生效。

`INSERT ... ON CONFLICT` 也各有规则：`DO UPDATE` 会插入或更新冲突行，`DO SELECT` 会插入或返回冲突行，`DO NOTHING` 可能因并发事务而跳过。冲突可能来自当前快照不可见的事务，命令会等待并处理。`MERGE` 在并发更新后会基于新版本重新评估匹配条件；如果 join 条件不再成立，会转去 `NOT MATCHED` 分支，目标行被并发删除则走 `NOT MATCHED [BY TARGET]`，并发 INSERT 撞唯一索引会直接报错。这类语义细节很多，实际写业务时应尽量让条件简单，或者直接用更高隔离级别/显式锁。

Read Committed 适合大量简单 OLTP 操作，简单、快；但它不适合依赖单条复杂语句获得全局一致视图的业务规则。

### 13.2.2 Repeatable Read

Repeatable Read 只看到快照建立前已提交的数据，整个事务看到稳定的快照。每个查询仍能看到本事务之前未提交的修改。

和 Read Committed 的关键区别是快照的起点：

- Read Committed：每条语句开始时取快照；
- Repeatable Read：事务中第一条非事务控制语句（`SELECT`、`INSERT`、`UPDATE`、`DELETE`、`MERGE`）开始时取快照，之后一直用它。

所以同一事务里的多条 `SELECT` 结果稳定，不会看到快照建立后其他事务提交的修改。PostgreSQL 的实现也不允许 phantom read，这是比 SQL 标准更强的保证。

但 Repeatable Read 仍然可能出现 serialization anomaly。它是 *Snapshot Isolation*，不是真正的串行化。

如果 Repeatable Read 事务试图更新或锁定一行，而这一行在快照建立后被其他事务更新/删除/锁定，会发生什么？

- 对方回滚：当前事务可以继续；
- 对方提交且确实更新/删除了该行：当前事务回滚，报：

```text
ERROR: could not serialize access due to concurrent update
```

这是因为 Repeatable Read 不能修改「快照建立后已被别人改过」的行。应用必须回滚整个事务并从头重试；第二次会看到新的已提交版本，逻辑上就不再冲突。

在 Repeatable Read 下，只有写事务可能需要重试；只读事务不会产生 serialization conflict。

Repeatable Read 能保证事务看到一个稳定的数据库视图，但不保证这个视图与某个串行执行顺序一致。例如一个只读事务可能看到「批次控制记录已更新为完成」，却没看到同批次的一条明细记录，因为它读到了控制记录的旧版本。要强制业务规则，通常需要显式锁住相关对象。

在 PostgreSQL 9.1 之前，请求 Serializable 得到的就是今天 Repeatable Read 的行为。要保留旧版 Serializable 行为，现在应该请求 Repeatable Read。

### 13.2.3 Serializable

Serializable 模拟「所有已提交事务按某个顺序一个接一个执行」的效果。它和 Repeatable Read 的实现基本相同，额外做的是**监控危险的读写依赖模式**：

- 监控本身不引入额外阻塞；
- 检测到可能导致 serialization anomaly 的模式时，会让其中一个事务回滚；
- 回滚错误通常是：

```text
ERROR: could not serialize access due to read/write dependencies among transactions
```

SQLSTATE 是 `40001`。

经典例子：`mytab` 初始有两类数据：

```text
class | value
------+------
    1 |    10
    1 |    20
    2 |   100
    2 |   200
```

事务 A 计算 `class = 1` 的 `SUM` 得到 30，并插入一行 `class = 2, value = 30`。
事务 B 计算 `class = 2` 的 `SUM` 得到 300，并插入一行 `class = 1, value = 300`。

两个事务都提交，结果不符合任何一种串行顺序：

- 如果 A 先执行，B 应该算出 330；
- 如果 B 先执行，A 应该算出 330。

Repeatable Read 下两个都可能提交；Serializable 下会回滚其中一个，打破这个环。

PostgreSQL 用 **predicate lock**（谓词锁）来判断并发读写的依赖关系。它不会阻塞，也不会导致死锁，而是在 `pg_locks` 里以 `SIReadLock` 形式出现。谓词锁的数量和查询计划有关；多个细粒度锁可能被合并成更粗的页锁/关系锁，以控制内存。

Serializable 事务读到的数据在成功提交前不能视为有效；这对只读事务也成立，唯一例外是 `SERIALIZABLE READ ONLY DEFERRABLE`，它在开始读取前就等到一个保证无冲突的快照。

只读事务通常可以在启动时判断自己不会造成冲突，从而不加谓词锁；SIRead 锁有时需要保留到事务提交之后，直到重叠的读写事务结束。`SERIALIZABLE READ ONLY DEFERRABLE` 是 Serializable 唯一会比 Repeatable Read 多阻塞的场景。

Serializable 的性能建议：

- 能声明 `READ ONLY` 就声明；
- 控制连接数，使用连接池；
- 事务只包含完整性所需的最小逻辑；
- 不要留下长时间 `idle in transaction`；
- 不再需要时，移除显式锁、`SELECT FOR UPDATE`、`SELECT FOR SHARE`；
- 谓词锁内存不足时，调大 `max_pred_locks_per_transaction`、`max_pred_locks_per_relation`、`max_pred_locks_per_page`；
- 顺序扫描总是需要关系级谓词锁，可能提高失败率；可以评估降低 `random_page_cost`、提高 `cpu_tuple_cost` 来鼓励索引扫描，但要把查询整体耗时一起算进去。

Serializable 还有一个反直觉点：即使你在插入前先查过键不存在，也可能收到唯一约束冲突。原因是并发的 Serializable 事务可能同时插入同一个键。要避免这类 SSI 引起的误报，所有可能插入冲突键的 Serializable 事务都应该先检查键是否存在；如果键真被并发插入，仍然会收到真正的 `23505`，需要按业务决定是否重试。

## 13.3 显式锁

PostgreSQL 提供表级、行级和页级锁。大多数 SQL 命令会自动获取合适的锁；当 MVCC 不够用时，也可以显式加锁。当前锁可以在 `pg_locks` 里查看。

### 13.3.1 表级锁

表级锁有 8 种模式。名字里虽然带 `ROW`，但 `ROW SHARE`、`ROW EXCLUSIVE` 仍然是**表级锁**，只是历史命名。

两个事务不能在同一张表上同时持有冲突模式的锁；但一个事务不会和自己冲突，比如它可以先拿 `ACCESS EXCLUSIVE`，再拿 `ACCESS SHARE`。

| 模式 | 冲突对象 | 常见自动获取场景 |
| --- | --- | --- |
| `ACCESS SHARE` | 仅 `ACCESS EXCLUSIVE` | `SELECT` 等只读操作 |
| `ROW SHARE` | `EXCLUSIVE`、`ACCESS EXCLUSIVE` | `SELECT FOR UPDATE/SHARE` |
| `ROW EXCLUSIVE` | `SHARE`、`SHARE ROW EXCLUSIVE`、`EXCLUSIVE`、`ACCESS EXCLUSIVE` | `UPDATE`、`DELETE`、`INSERT`、`MERGE` |
| `SHARE UPDATE EXCLUSIVE` | 自身、`SHARE`、`SHARE ROW EXCLUSIVE`、`EXCLUSIVE`、`ACCESS EXCLUSIVE` | `VACUUM`（非 FULL）、`ANALYZE`、`CREATE INDEX CONCURRENTLY`、`REINDEX CONCURRENTLY` 等 |
| `SHARE` | `ROW EXCLUSIVE`、`SHARE UPDATE EXCLUSIVE`、`SHARE ROW EXCLUSIVE`、`EXCLUSIVE`、`ACCESS EXCLUSIVE` | `CREATE INDEX`（非 CONCURRENTLY） |
| `SHARE ROW EXCLUSIVE` | `ROW EXCLUSIVE`、`SHARE UPDATE EXCLUSIVE`、`SHARE`、自身、`EXCLUSIVE`、`ACCESS EXCLUSIVE` | `CREATE TRIGGER`、部分 `ALTER TABLE` |
| `EXCLUSIVE` | 除 `ACCESS SHARE` 外全部 | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| `ACCESS EXCLUSIVE` | 所有模式 | `DROP TABLE`、`TRUNCATE`、`REINDEX`（非 CONCURRENTLY）、`CLUSTER`、`VACUUM FULL` 等 |

最重要的结论：**只有 `ACCESS EXCLUSIVE` 会阻塞普通 `SELECT`**。这也是为什么线上 `TRUNCATE`、`VACUUM FULL`、`REINDEX`（非 CONCURRENTLY）、某些 `ALTER TABLE` 很危险：它们可能拿 `ACCESS EXCLUSIVE`，把读也挡住。

锁通常在事务结束前一直持有。如果在 savepoint 之后获取锁，回滚到该 savepoint 会立即释放这些锁；PL/pgSQL 异常块中获取的锁也遵循同样规则。

### 13.3.2 行级锁

行级锁只阻塞**写者和加锁者**，不阻塞普通查询。行锁在事务结束或 savepoint 回滚时释放。

四种行锁从强到弱：

| 模式 | 行为 |
| --- | --- |
| `FOR UPDATE` | 锁定行，阻止其他事务更新、删除、加锁；`REPEATABLE READ`/`SERIALIZABLE` 下如果行在快照建立后变过会报错 |
| `FOR NO KEY UPDATE` | 比 `FOR UPDATE` 弱，不阻塞 `FOR KEY SHARE`；普通不修改键值的 `UPDATE` 会拿它 |
| `FOR SHARE` | 共享锁，阻止更新/删除/强锁，但允许其他 `FOR SHARE`/`FOR KEY SHARE` |
| `FOR KEY SHARE` | 最弱，阻止删除和修改键值，但不阻止普通 `UPDATE` 或其他弱锁 |

冲突关系可以记成：

| 请求 \ 已有 | `KEY SHARE` | `SHARE` | `NO KEY UPDATE` | `UPDATE` |
| --- | --- | --- | --- | --- |
| `KEY SHARE` |  |  |  | X |
| `SHARE` |  |  | X | X |
| `NO KEY UPDATE` |  | X | X | X |
| `UPDATE` | X | X | X | X |

`FOR UPDATE` 会让选中的行「像要更新一样」被锁住，其他事务对这些行的 `UPDATE`、`DELETE`、`FOR UPDATE`、`FOR NO KEY UPDATE`、`FOR SHARE`、`FOR KEY SHARE` 都会等待。`DELETE` 自动获取 `FOR UPDATE` 锁；修改某些列（有可用于外键的唯一索引）的 `UPDATE` 也会获取它。

PostgreSQL 不在内存里记录「锁定过哪些行」的清单，所以一次锁多少行没有硬上限。但加锁可能产生磁盘写入：`SELECT FOR UPDATE` 会修改行以标记锁。

### 13.3.3 页级锁

页级共享/排他锁用于控制共享缓冲池中表页的读写，通常在取出一行或更新一行后立即释放。应用开发一般不需要直接关心页锁，这里只需要知道它存在。

### 13.3.4 死锁

死锁发生在两个或多个事务互相持有对方想要的锁时。最简单的例子：

- 事务 1 锁表 A，然后想锁表 B；
- 事务 2 锁表 B，然后想锁表 A。

PostgreSQL 会自动检测死锁，并中止其中一个事务；具体中止哪个不可预测，不能依赖。

死锁不一定需要显式 `LOCK`。行级锁也会死锁：

```sql
-- 事务 1
UPDATE accounts SET balance = balance + 100 WHERE acctnum = 11111;
-- 事务 2
UPDATE accounts SET balance = balance + 100 WHERE acctnum = 22222;
UPDATE accounts SET balance = balance - 100 WHERE acctnum = 11111;
-- 事务 1 再执行
UPDATE accounts SET balance = balance - 100 WHERE acctnum = 22222;
```

两组更新顺序相反，就会形成环。

最好的防御是**所有应用按一致的顺序获取锁**。在上面的例子里，如果两个事务都先更新 11111、再更新 22222，就不会死锁。另一个原则是：如果某个对象最终需要强锁，就在第一次加锁时直接拿最强模式，不要先拿弱锁再升级。

如果无法提前保证顺序，就在死锁错误 `40P01` 时重试整个事务。没有检测到死锁时，锁等待会一直持续；因此不要长时间保持事务打开，尤其不要在事务中等待用户输入。生产上应配置 `lock_timeout`、`statement_timeout` 和 `idle_in_transaction_session_timeout`。

### 13.3.5 咨询锁

咨询锁（advisory lock）是应用自定义语义的锁，系统不检查你锁的东西到底代表什么，只负责按标识符加锁/释放。它适合 MVCC 不太自然的场景，例如模拟悲观锁、做跨进程互斥。

咨询锁有两种：

| 类型 | 生命周期 | 说明 |
| --- | --- | --- |
| 会话级 | 显式释放或会话结束 | 不服从事务语义；事务回滚后锁仍在；解锁也立即生效 |
| 事务级 | 事务结束自动释放 | 更像普通锁；没有显式 unlock |

同一个会话可以重复获取同一把咨询锁；每次获取都需要对应一次释放，计数归零才真正释放。会话级和事务级对同一个标识符也会按预期互相阻塞。会话已经持有某把锁时，它再次请求总是成功，即使其他会话正在等待。

咨询锁也显示在 `pg_locks` 里。所有锁共享内存池，池大小受 `max_locks_per_transaction` 和 `max_connections` 影响；配置不当会导致服务器无法再授予锁。实际可授予的咨询锁数量通常在几万到几十万之间，取决于配置。

使用咨询锁时要小心 SQL 表达式求值顺序，尤其是带 `LIMIT` 的查询：

```sql
-- 危险：LIMIT 不保证在 pg_advisory_lock 之前执行
SELECT pg_advisory_lock(id) FROM foo WHERE id > 12345 LIMIT 100;

-- 安全：先选出 100 行，再对结果加锁
SELECT pg_advisory_lock(q.id)
FROM (
  SELECT id FROM foo WHERE id > 12345 LIMIT 100
) q;
```

危险写法可能锁住应用没预期的行，而且这些锁会一直保留到会话结束。

## 13.4 应用层的数据一致性检查

用 Read Committed 实现复杂业务规则通常不可靠，因为视图随每条语句变化；即使是单条语句，也可能在写冲突时看到部分新数据。

Repeatable Read 提供稳定视图，但仍有 **read/write conflict**：

- 事务 A 写数据，事务 B 读同一数据，B 看不到 A 的未提交修改；
- 如果 B 又写数据供 C 读，C 又写数据供 A 读，就可能出现环；
- 快照隔离不会检测这种环，业务规则可能因此失效。

Serializable 在 Repeatable Read 之上监控这种危险模式，检测到环就回滚一个事务。

### 13.4.1 用 Serializable 保证一致性

如果所有写入、以及所有需要一致视图的读取都使用 Serializable，应用不需要额外的锁逻辑。只要单个事务单独执行是正确的，那么任意 Serializable 并发组合要么产生等价结果，要么某个事务回滚。

实践建议：

- 用框架统一重试 `40001`；
- 可以把 `default_transaction_isolation` 设为 `serializable`；
- 用触发器或应用层检查，防止其他代码绕过 Serializable；
- 读多写少、冲突少的场景，Serializable 往往比大量显式锁更简单。

Serializable 只读事务也可能收到 `40001`；不要在事务成功提交前把读到的结果返回给用户或写入外部系统。

但 Serializable 的保护不扩展到 hot standby 或 logical replica。hot standby 最高只能到 Repeatable Read；logical replica 的订阅端虽然可以本地使用 Serializable，但跨节点的 Serializable 保护同样不成立。只读查询可能看到短暂的、与任何串行执行不一致的状态。官方建议这类环境考虑在主库使用 Repeatable Read + 显式锁。

### 13.4.2 用显式阻塞锁保证一致性

如果允许非 Serializable 写，要保证一行在读取后不会被并发修改，必须使用：

```sql
SELECT ... FOR UPDATE;
SELECT ... FOR SHARE;
LOCK TABLE ... IN ... MODE;
```

`SELECT FOR UPDATE`/`FOR SHARE` 只锁返回的行；`LOCK TABLE` 锁整张表。

一个关键区别：**`SELECT FOR UPDATE` 只是暂时阻止其他事务修改/删除该行；它不保证事务提交后别人不会修改。** 如果业务要求「这行已经被我处理，别人不能再改」，你必须真正执行一次 `UPDATE`（即使值没变），否则锁释放后，等待的事务仍会继续执行冲突操作。

全局一致性检查更麻烦。例如银行要检查一张表的贷方总和等于另一张表的借方总和：

- Read Committed 下连续执行两次 `SELECT sum(...)` 不可靠，因为第二次可能包含第一次之后提交的事务；
- Repeatable Read 下两次查询看到同一快照，但这个快照只包含快照建立前已提交的效果；
- 如果事务自己又改了数据，检查结果会更难解释；
- 需要「当前真实状态」时，可以 `LOCK TABLE ... IN SHARE MODE`（或更强），确保没有其他事务的未提交修改。

在 Repeatable Read 下用显式锁，还有一个顺序问题：快照在第一条查询/数据修改语句时冻结。如果先查再锁，锁可能是在旧快照之后才拿到的；应该**先加锁，再查询**。也可以在 Read Committed 下做这类检查，因为每条语句都会取新快照。

## 13.5 序列化失败处理

Repeatable Read 和 Serializable 都可能产生序列化错误，应用必须准备重试。错误消息会因场景不同而变化，但 SQLSTATE 固定为：

```text
40001  serialization_failure
```

死锁错误：

```text
40P01  deadlock_detected
```

也建议重试。

某些唯一键冲突 `23505` 和排他约束冲突 `23P01` 也可能适合重试，但要更谨慎：它们可能是永久性业务错误，不一定是瞬时冲突。比如应用先查主键不存在，再插入同一个新主键，另一个实例并发插入，就会得到唯一键冲突；这本质上是序列化失败，但服务器不一定能看出因果关系。

重试必须重试**整个事务**，包括决定执行哪些 SQL、使用哪些值的应用逻辑。PostgreSQL 不提供自动重试，因为服务器无法保证重试逻辑正确。

重试也不保证一次成功；高冲突下可能需要多次。遇到冲突的 prepared transaction 时，可能必须等它提交或回滚才能继续。

## 13.6 注意事项

有些命令不是 MVCC-safe，目前包括：

- `TRUNCATE`
- 表重写形式的 `ALTER TABLE`
- 带 `CONCURRENTLY` 的 `REPACK`

这些命令提交后，使用旧快照的并发事务可能看到表是空的。只有「在命令开始前没有访问过该表」的事务才会遇到；访问过的事务至少持有 `ACCESS SHARE` 锁，会阻塞重写/截断。因此连续查询同一张表不一定看到明显矛盾，但目标表和其他表之间可能出现可见不一致。

hot standby 目前不支持 Serializable，最高只支持 Repeatable Read。主库全部用 Serializable 写，可以保证从库最终一致；但从库上的 Repeatable Read 查询可能看到短暂的、与主库任何串行执行都不一致的状态。

系统目录的内部访问不使用当前事务的隔离级别。新创建的表等对象对并发的 Repeatable Read/Serializable 事务可见，但表中的行不一定可见；显式查询系统目录时，高隔离级别下又可能看不到并发创建对象的行。

## 13.7 锁与索引

PostgreSQL 对表数据提供非阻塞读写，但不是所有索引访问方法都一样：

| 索引类型 | 锁粒度 | 释放时机 | 备注 |
| --- | --- | --- | --- |
| B-tree、GiST、SP-GiST | 页级共享/排他锁 | 每取/插一行后立即释放 | 并发最高，不会因此死锁 |
| Hash | 哈希桶级共享/排他锁 | 整个桶处理完才释放 | 并发比索引级好，但锁持有更久，可能死锁 |
| GIN | 页级共享/排他锁 | 每取/插一行后立即释放 | 一个值可能产生多个索引键插入，单次插入工作量大 |

B-tree 仍然是并发应用的首选：它不仅并发性能最好，功能也比 Hash 多。标量数据优先 B-tree；非标量数据再用 GiST、SP-GiST 或 GIN。

## 生产落地：怎么选

### 隔离级别

- **简单 OLTP、单行操作**：Read Committed 通常足够；
- **一个事务内多次读取、需要稳定视图**：Repeatable Read；
- **余额、库存、预约、唯一性等强业务不变量**：Serializable，并统一重试 `40001`；
- **只读报表**：优先声明 `READ ONLY`；需要事务内稳定快照用 Repeatable Read；能接受启动等待、想避免 SSI 冲突可用 `SERIALIZABLE READ ONLY DEFERRABLE`。

不要把 Serializable 当成「更安全所以全开」：没有统一重试机制时，它只会把并发冲突变成线上错误。

### 锁

- 读-改-写用 `SELECT ... FOR UPDATE`，但记住锁释放后别人仍可修改；需要持久保护时必须实际 `UPDATE`；
- 多对象操作固定加锁顺序，第一次就取最终需要的强锁；
- 事务尽量短，不要在处理用户输入时持有事务；
- 设置 `lock_timeout`、`statement_timeout`、`idle_in_transaction_session_timeout`；
- 用 `pg_locks` 和 `pg_stat_activity` 排查阻塞，生产上优先找「谁持有锁、谁在等锁」；
- 跨进程互斥可以用咨询锁，但优先事务级咨询锁，避免会话级锁泄漏。

### DDL 与索引

- `TRUNCATE`、`VACUUM FULL`、`REINDEX`（非 CONCURRENTLY）、`CLUSTER` 会拿 `ACCESS EXCLUSIVE`，要安排维护窗口；
- `CREATE INDEX CONCURRENTLY` 拿 `SHARE UPDATE EXCLUSIVE`，允许读写，但耗时更长、失败可能留下无效索引；
- 索引本身也有并发控制；B-tree 最适合高并发标量写入，Hash 的桶锁可能死锁，GIN 的写放大要计入成本。

## 本章小结

- MVCC 让读不阻塞写、写不阻塞读；快照决定你看到什么。
- PostgreSQL 实际只有三种隔离级别：Read Uncommitted 等同 Read Committed；Repeatable Read 是快照隔离且不允许 phantom；Serializable 用 SSI 检测危险依赖。
- Read Committed 每条语句一个新快照，写命令可能看到目标行的新版本；复杂条件不可靠。
- Repeatable Read 整个事务一个快照；遇到并发行变更会报 `could not serialize access due to concurrent update`，必须重试整个事务。
- Serializable 不额外阻塞，但可能因读写依赖回滚；`40001` 必须由应用重试。
- 显式锁解决特定冲突：表锁看冲突矩阵，行锁只阻塞写者和加锁者，死锁靠一致顺序和重试。
- 线上三件事：短事务、固定锁顺序、统一重试；DDL 和索引并发要单独评估。

## 原文

- [Chapter 13. Concurrency Control](https://www.postgresql.org/docs/19/mvcc.html)
- [13.1 Introduction](https://www.postgresql.org/docs/19/mvcc-intro.html)
- [13.2 Transaction Isolation](https://www.postgresql.org/docs/19/transaction-iso.html)
- [13.3 Explicit Locking](https://www.postgresql.org/docs/19/explicit-locking.html)
- [13.4 Data Consistency Checks at the Application Level](https://www.postgresql.org/docs/19/applevel-consistency.html)
- [13.5 Serialization Failure Handling](https://www.postgresql.org/docs/19/mvcc-serialization-failure-handling.html)
- [13.6 Caveats](https://www.postgresql.org/docs/19/mvcc-caveats.html)
- [13.7 Locking and Indexes](https://www.postgresql.org/docs/19/locking-indexes.html)
