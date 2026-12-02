---
title: 12 全文检索：从 tsvector 到 GIN
description: 按 PostgreSQL 19 官方 Chapter 12 精读全文检索：tsvector/tsquery、查询解析、ranking、headline、GIN/GiST、parser、dictionary 与配置调试。
sidebar:
  order: 1
---

PostgreSQL 的全文检索（Full Text Search，FTS）不是 `LIKE '%keyword%'` 的升级版。`LIKE` 做的是字节/字符子串匹配；全文检索先把文本拆成词法单元（token），再归一化成词元（lexeme），最后按「文档是否包含这些词元」来匹配。它关心的是词，不是子串。

这带来三个直接好处：

- 在使用词干提取配置（例如 `english`）时，搜索 `satisfy` 能找到 `satisfies`、`satisfied` 等同源形式；
- 可以按相关度排序，而不是只返回一堆命中行；
- 可以用 GIN/GiST 索引加速，不必每次扫描全部文档。

整章的机制可以压缩成一条流水线：

```text
原始文本
  → parser 切成 token，并标注类型
  → dictionary 归一化成 lexeme，丢掉停用词
  → tsvector（词元 + 位置 + 权重）
  → @@ 与 tsquery 匹配
  → ts_rank / ts_rank_cd 排序
  → ts_headline 生成摘要
```

> 本章依据 PostgreSQL 19 官方文档。文中的函数、默认值和限制都按当前版本书写；旧版本可能略有差异。

## 12.1 引言

全文检索要解决的是：给定一批自然语言文档和一个查询，找出满足查询的文档，并可选地按相关度排序。最简单的模型把查询看成一堆词，把相关度看成查询词在文档中出现的频率。

PostgreSQL 早就有 `~`、`~*`、`LIKE`、`ILIKE` 这些文本操作符，但它们不适合做现代搜索：

- 没有语言学支持。正则很难处理 `satisfy` / `satisfies` 这类派生形式；
- 没有相关度排序。命中几千条时，用户不知道该先看哪条；
- 没有索引支持。每次搜索都要处理全部文档。

全文索引的做法是**预处理文档并保存索引**。预处理包括三步：

1. **解析成 token**：识别单词、数字、复合词、邮箱、URL 等类别；
2. **归一化成 lexeme**：统一大小写、去掉词尾、处理同义词、删除停用词；
3. **保存为适合搜索的结构**：通常是排好序的词元数组，并附带位置信息，用于短语匹配和 proximity ranking。

### 12.1.1 什么是文档

在全文检索里，**文档是搜索的基本单位**，可以是一篇文章、一封邮件，也可以是表里的一行、多个字段的拼接。文档不必原样存在某一张表里，可以在查询时动态拼出来：

```sql
SELECT title || ' ' || author || ' ' || abstract || ' ' || body AS document
FROM messages
WHERE mid = 12;
```

也可以跨表拼接：

```sql
SELECT m.title || ' ' || m.author || ' ' || m.abstract || ' ' || d.body AS document
FROM messages m
JOIN docs d ON m.mid = d.did
WHERE m.mid = 12;
```

实际写的时候要给可能为 `NULL` 的字段套 `coalesce`，否则一个 `NULL` 会把整个文档变成 `NULL`。

PostgreSQL 不要求把原始文档存进数据库。文档也可以放在文件系统里，数据库只保存全文索引和唯一标识；但这样读取文件通常需要超级用户权限或额外函数，而且元数据访问更麻烦。多数应用还是把原文和索引都放在数据库里。

对搜索和排序来说，真正参与计算的是文档的 `tsvector` 表示；原始文本只在展示结果时才需要取出来。因此文档常被说成「就是那个 `tsvector`」，但它只是原文的紧凑表示。

### 12.1.2 基本文本匹配

核心操作符是 `@@`：`tsvector` 和 `tsquery` 匹配时返回 `true`。两边谁写在前面都可以：

```sql
SELECT 'a fat cat sat on a mat and ate a fat rat'::tsvector
       @@ 'cat & rat'::tsquery;
-- t

SELECT 'fat & cow'::tsquery
       @@ 'a fat cat sat on a mat and ate a fat rat'::tsvector;
-- f
```

`tsquery` 不是普通文本，它由已经归一化的词元、`&`（AND）、`|`（OR）、`!`（NOT）、`<->`（FOLLOWED BY）和括号组成。实际使用中更常见的是：

```sql
SELECT to_tsvector('fat cats ate fat rats') @@ to_tsquery('fat & rat');
-- t
```

注意下面这个不会命中：

```sql
SELECT 'fat cats ate fat rats'::tsvector @@ to_tsquery('fat & rat');
-- f
```

因为强制转换成 `tsvector` 不会做归一化，`rats` 仍然是 `rats`，不会变成 `rat`。`tsvector` 里的元素被假定已经是归一化后的词元。

`@@` 还支持 text 输入，省掉显式转换：

```text
tsvector @@ tsquery
tsquery  @@ tsvector
text     @@ tsquery   -- 等价于 to_tsvector(x) @@ y
text     @@ text      -- 等价于 to_tsvector(x) @@ plainto_tsquery(y)
```

`&` 要求两边都出现，`|` 要求至少一边出现，`!` 要求其参数不出现。例如 `fat & !rat` 匹配包含 `fat`、但不包含 `rat` 的文档。

短语用 `<->`：

```sql
SELECT to_tsvector('fatal error') @@ to_tsquery('fatal <-> error');
-- t

SELECT to_tsvector('error is not fatal') @@ to_tsquery('fatal <-> error');
-- f
```

`<N>` 是 `<->` 的通用形式，表示两个匹配词元之间的位置差为 `N`。`<1>` 等价于 `<->`；`<2>` 允许中间隔一个词元；`<0>` 要求两个模式匹配同一个词。

`phraseto_tsquery` 会用 `<->` 和 `<N>` 自动构造短语查询，并考虑停用词占位：

```sql
SELECT phraseto_tsquery('english', 'the cats ate the rats');
-- 'cat' <-> 'ate' <2> 'rat'
```

括号可以控制嵌套。没有括号时，优先级从低到高是：`|`、`&`、`<->`、`!`。

这里有一个很容易忽略的语义：`<->` 两侧的匹配位置是有意义的。`!x <-> y` 不是「全文不能出现 x」，而是「y 不能紧跟在 x 后面」；x 出现在文档其他地方不影响匹配。类似地，`(x & y) <-> z` 要求 x 和 y 在同一个位置，而 `x <-> z & y <-> z` 只要求分别存在 `x z` 和 `y z` 两段。

### 12.1.3 配置

全文检索的解析、归一化、同义词、停用词等行为，由 **text search configuration** 控制。PostgreSQL 预置了多种语言的配置，也可以自建。`psql` 里用 `\dF` 查看所有配置。

安装时会选择一个默认配置，写入 `postgresql.conf` 的 `default_text_search_config`。如果整个集群都用同一种配置，改这个参数即可；如果每个数据库不同，用 `ALTER DATABASE ... SET`；如果每个会话不同，用 `SET`。

每个依赖配置的函数都有可选的 `regconfig` 参数，显式传入时就不使用默认配置。配置由四类对象组成：

- **parser**：把文档切成 token，并标注 token 类型；
- **dictionary**：把 token 归一化成 lexeme，或识别为停用词；
- **template**：dictionary 背后的函数模板；
- **configuration**：选择 parser，并为每种 token 类型绑定一组 dictionary。

parser 和 template 是底层 C 函数，开发新实现需要 C 能力，安装到数据库需要超级用户权限。dictionary 和 configuration 只是参数化和连接这些底层对象，普通权限即可创建。

## 12.2 表和索引

### 12.2.1 在表上搜索

不建索引也能做全文检索：

```sql
SELECT title
FROM pgweb
WHERE to_tsvector('english', body) @@ to_tsquery('english', 'friend');
```

这会找到 `friend`，也会找到 `friends`、`friendly`，因为它们会被归一化成同一个词元。省略配置参数时使用 `default_text_search_config`：

```sql
SELECT title
FROM pgweb
WHERE to_tsvector(body) @@ to_tsquery('friend');
```

更复杂的例子是取标题或正文包含 `create` 和 `table` 的最近十条：

```sql
SELECT title
FROM pgweb
WHERE to_tsvector(title || ' ' || body) @@ to_tsquery('create & table')
ORDER BY last_mod_date DESC
LIMIT 10;
```

同样要注意给可能为 `NULL` 的字段加 `coalesce`。这种没有索引的查询适合临时分析，不适合常规应用，因为它每次都要对全表做解析和匹配。

### 12.2.2 创建索引

最直接的加速方式是表达式 GIN 索引：

```sql
CREATE INDEX pgweb_idx ON pgweb
USING GIN (to_tsvector('english', body));
```

这里必须使用带配置名的两参数 `to_tsvector`。原因是索引内容不能受 `default_text_search_config` 影响：如果不同时间用不同配置生成索引项，索引内部就会混用不同词元化规则，dump/restore 也无法保证一致。

因此，查询也必须写成同样的两参数形式才能命中索引：

```sql
-- 可以命中
WHERE to_tsvector('english', body) @@ 'a & b'

-- 不能命中上面的索引
WHERE to_tsvector(body) @@ 'a & b'
```

也可以让配置来自另一列：

```sql
CREATE INDEX pgweb_idx ON pgweb
USING GIN (to_tsvector(config_name, body));
```

`config_name` 必须是 `regconfig` 类型的列；不要直接把 `text` 列用于这个表达式索引。这样同一张表可以混用不同语言的配置，但查询也必须写成 `to_tsvector(config_name, body)` 才能匹配。

表达式索引也可以拼接多列：

```sql
CREATE INDEX pgweb_idx ON pgweb
USING GIN (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(body, '')));
```

更推荐的方式是增加一个 `tsvector` 生成列：

```sql
ALTER TABLE pgweb
ADD COLUMN textsearchable_index_col tsvector
GENERATED ALWAYS AS (
  to_tsvector(
    'english',
    coalesce(title, '') || ' ' || coalesce(body, '')
  )
) STORED;

CREATE INDEX textsearch_idx ON pgweb
USING GIN (textsearchable_index_col);
```

之后查询可以直接用这个列：

```sql
SELECT title
FROM pgweb
WHERE textsearchable_index_col @@ to_tsquery('create & table')
ORDER BY last_mod_date DESC
LIMIT 10;
```

这个查询仍然使用 `default_text_search_config` 解析 `to_tsquery`。如果默认配置不是 `english`，应写成 `to_tsquery('english', 'create & table')`，否则查询解析和生成列里的文档配置可能不一致。

生成列和表达式索引各有取舍：

| 方案 | 优点 | 代价 |
| --- | --- | --- |
| 表达式索引 | 配置简单、少存一份 `tsvector`、省磁盘 | 查询必须显式使用同样的 `to_tsvector(config, ...)` |
| 生成列 | 查询端不必重复计算 `to_tsvector`，文档内容由显式配置固定 | 多存一份 `tsvector`，占空间；查询端仍要显式传配置或固定默认配置 |

生成列必须使用两参数 `to_tsvector(config, ...)`；一参数版本依赖 `default_text_search_config`，不能用于生成列或表达式索引。

生成列尤其适合 GiST：GiST 在匹配时可能需要回表验证，如果每次都重新调用 `to_tsvector`，代价会更高；生成列避免了重复计算。

## 12.3 控制文本搜索

要把原文变成可搜索的 `tsvector`，要能解析用户查询，还要能排序和展示。PostgreSQL 为这三件事都提供了函数。

### 12.3.1 解析文档

`to_tsvector([config,] document)` 把文档解析成 token，归一化成 lexeme，并记录位置：

```sql
SELECT to_tsvector('english', 'a fat cat sat on a mat - it ate a fat rats');
-- 'ate':9 'cat':3 'fat':2,11 'mat':7 'rat':12 'sat':4
```

结果里没有 `a`、`on`、`it`，因为它们是停用词；`rats` 变成了 `rat`；标点 `-` 被忽略。位置信息很重要：它支持短语匹配和 proximity ranking。

如果文档由多个结构化字段组成，可以用 `setweight` 标记来源，再用 `||` 合并：

```sql
UPDATE tt SET ti =
  setweight(to_tsvector(coalesce(title, '')), 'A') ||
  setweight(to_tsvector(coalesce(keyword, '')), 'B') ||
  setweight(to_tsvector(coalesce(abstract, '')), 'C') ||
  setweight(to_tsvector(coalesce(body, '')), 'D');
```

权重只有 `A`、`B`、`C`、`D` 四档，默认是 `D`，输出时不显示。权重标记的是**位置**，不是词元；如果向量已经被 `strip` 掉位置，`setweight` 就没有效果。

### 12.3.2 解析查询

PostgreSQL 提供四个把文本转成 `tsquery` 的函数：

| 函数 | 输入要求 | 行为 |
| --- | --- | --- |
| `to_tsquery` | 必须已经写成 `tsquery` 语法 | 功能最全，但对输入最严格 |
| `plainto_tsquery` | 普通文本 | 把保留下来的词用 `&` 连接 |
| `phraseto_tsquery` | 普通文本 | 用 `<->`/`<N>` 连接，保留词序和停用词距离 |
| `websearch_to_tsquery` | 近似搜索引擎语法 | 支持引号、`OR`、`-`，并且不会抛语法错误 |

`to_tsquery` 会归一化每个 token，并丢掉停用词：

```sql
SELECT to_tsquery('english', 'The & Fat & Rats');
-- 'fat' & 'rat'
```

它还支持权重和前缀：

```sql
SELECT to_tsquery('english', 'Fat | Rats:AB');
-- 'fat' | 'rat':AB

SELECT to_tsquery('supern:*A & star:A*B');
-- 'supern':*A & 'star':*AB
```

带引号的短语主要用于 thesaurus：词典可以按短语规则把 `supernovae stars` 替换成 `sn`。

`plainto_tsquery` 把普通文本解析后，用 `&` 连接所有留下来的词。它**不识别** `tsquery` 操作符、权重标签和前缀标记；运算符和标点会被忽略，但标签字母会作为普通词保留。例如：

```sql
SELECT plainto_tsquery('english', 'The Fat & Rats:C');
-- 'fat' & 'rat' & 'c'
```

`phraseto_tsquery` 和 `plainto_tsquery` 类似，但用 `<->` 连接，停用词用 `<N>` 占位，因此能表达精确的词序；它同样不识别这些查询语法。

`websearch_to_tsquery` 最适合直接接收用户输入：

- 不加引号的文本：用 `&` 连接；
- 加引号的文本：用 `<->` 连接成短语；
- `OR`：转换成 `|`；
- `-`：转换成 `!`；
- 其他标点忽略；
- 不会因为输入格式错误而报语法错误。

例如：

```sql
SELECT websearch_to_tsquery('english', '"sad cat" or "fat rat"');
-- 'sad' <-> 'cat' | 'fat' <-> 'rat'
```

`websearch_to_tsquery` 同样不识别 `tsquery` 操作符、权重标签和前缀标记，只识别它自己的引号、`OR` 和 `-` 语法。

### 12.3.3 结果排序

排序要回答「哪篇文档更相关」。PostgreSQL 提供两个预定义函数：

- `ts_rank`：基于匹配词元的频率；
- `ts_rank_cd`：cover density，额外考虑匹配词之间的距离，更偏向「密集出现」的文档。

两者都接受可选的权重数组，顺序是：

```text
{D-weight, C-weight, B-weight, A-weight}
```

默认权重是：

```text
{0.1, 0.2, 0.4, 1.0}
```

也就是说，标题（A）里的词比正文（D）里的词重要得多。

文档长度也应该影响相关度：同样出现五次，100 词的文档通常比 1000 词的文档更相关。两个函数都支持 `normalization` 位掩码：

| 值 | 含义 |
| --- | --- |
| 0 | 默认，忽略文档长度 |
| 1 | 除以 `1 + log(document length)` |
| 2 | 除以文档长度 |
| 4 | 除以 extents 之间的平均调和距离，仅 `ts_rank_cd` 支持 |
| 8 | 除以文档中不同词的数量 |
| 16 | 除以 `1 + log(不同词数量)` |
| 32 | 除以 `rank + 1`，把结果缩放到 0–1 |

多个位可以用 `|` 组合，例如 `2|4`，会按表中顺序依次应用。

`ts_rank_cd` 需要位置信息；如果所有词元都被 `strip` 掉位置，它会返回 0；如果只有部分词元没有位置，它只忽略这些词元。两个函数都不使用全局统计，所以无法给出真正意义上的「百分比相关度」；`32` 只是把排序分数缩放到 0–1，不改变排序。

排序通常要读每个命中文档的 `tsvector`，可能是 I/O 密集的，因此不要对全量结果无脑排序。常见做法是先让索引过滤，再对少量候选排序，最后 `LIMIT`。

### 12.3.4 结果高亮

`ts_headline([config,] document, query [, options])` 返回带高亮的摘要。它用查询选出相关片段，并高亮查询词；即使某些词的位置不满足查询的严格位置限制，也会被高亮。

常用选项：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `MaxWords` | 35 | 摘要最长词数 |
| `MinWords` | 15 | 摘要最短词数 |
| `ShortWord` | 3 | 开头/结尾长度不超过该值的词会被丢弃，查询词除外 |
| `HighlightAll` | false | 为 true 时直接返回整篇文档 |
| `MaxFragments` | 0 | 0 表示非片段模式；大于 0 启用片段模式，最多 N 个片段 |
| `StartSel` / `StopSel` | `<b>` / `</b>` | 高亮起止标记 |
| `FragmentDelimiter` | ` ... ` | 多片段之间的分隔符 |

一个重要的安全提醒：`ts_headline` 的输出**不保证可以安全地直接放进网页**。默认模式会删掉一些简单 XML 标签，但并不能可靠清除所有 HTML，因此不能防 XSS。输入来自不可信用户时，必须先移除 HTML，或者对输出做 HTML sanitize。不要把 `StartSel`/`StopSel` 直接设成用户可控的 HTML。

`ts_headline` 使用的是原始文档而不是 `tsvector`，所以它可能很慢，应该只对最终要展示的那一页结果调用。

## 12.4 附加功能

### 12.4.1 操作 tsvector

已经生成的 `tsvector` 还可以继续操作：

- `tsvector || tsvector`：合并两个向量，保留位置和权重；右侧位置会按左侧最大位置偏移。
- `setweight(vector, 'A'|'B'|'C'|'D')`：给所有位置打权重。
- `length(vector)`：返回词元数量。
- `strip(vector)`：去掉位置和权重，只保留词元。

`strip` 会让向量更小，但 `<->` 短语匹配会永远不成立；`ts_rank_cd` 在没有未 strip 词元时返回 0，`ts_rank` 仍可基于词频工作，但精度会下降。除非你确定不需要位置，否则不要随便 strip。

### 12.4.2 操作 tsquery

`tsquery` 也有一组组合函数：

- `&&`：AND 组合；
- `||`：OR 组合；
- `!!`：NOT；
- `<->`：第一个查询紧跟第二个查询；
- `tsquery_phrase(q1, q2 [, distance])`：构造指定距离的 `<N>` 查询，`distance` 默认 1；
- `numnode(query)`：返回节点数，可用于判断查询是否只剩停用词；
- `querytree(query)`：返回查询中真正能用于索引搜索的部分。

`querytree` 很有用：如果查询只有否定词，例如 `!defined`，它可能返回 `T`，说明没有可用于索引的正向条件。这样的查询通常只能全表扫描或配合其他条件使用。

`ts_rewrite` 是查询重写工具，可以在不重建索引的情况下把某些查询片段替换成别的片段。例如把 `supernovae` 扩展成 `supernovae | sn`：

```sql
CREATE TABLE aliases (t tsquery PRIMARY KEY, s tsquery);
INSERT INTO aliases VALUES (to_tsquery('supernovae'), to_tsquery('supernovae | sn'));

SELECT ts_rewrite(
  to_tsquery('supernovae & crab'),
  'SELECT t, s FROM aliases'
);
```

重写规则可以放在表里动态维护，不需要重建索引；这是它和 thesaurus 的重要区别。规则很多时，可以用 `tsquery` 的包含操作符 `@>` 先过滤候选规则，避免逐条尝试。

### 12.4.3 自动更新触发器

如果单独存一列 `tsvector`，最初的做法是用触发器在源字段变化时更新它。PostgreSQL 提供两个内置触发器函数：

```text
tsvector_update_trigger(tsvector_column, config_name, text_column [, ...])
tsvector_update_trigger_column(tsvector_column, config_column, text_column [, ...])
```

例子：

```sql
CREATE TABLE messages (
    title text,
    body  text,
    tsv   tsvector
);

CREATE TRIGGER tsvectorupdate
BEFORE INSERT OR UPDATE ON messages
FOR EACH ROW EXECUTE FUNCTION
tsvector_update_trigger(tsv, 'pg_catalog.english', title, body);
```

第一个参数是 `tsvector` 列名；第二个是配置名，必须 schema-qualified，避免受 `search_path` 影响；后面的参数是文本列，按给定顺序拼接。`NULL` 会被跳过，其他列仍会索引。

`tsvector_update_trigger_column` 的第二个参数是表里的 `regconfig` 列，可以按行选择配置。内置触发器把所有输入列同等对待；如果要把标题标成 A、正文标成 D，就要自己写 PL/pgSQL 触发器，用 `setweight` 组合。

不过官方现在明确说：**触发器方案已经被 stored generated column 取代**。新项目应优先用生成列，少维护一套触发器逻辑。

### 12.4.4 收集文档统计

`ts_stat(query [, weights])` 执行一条返回单个 `tsvector` 列的 SQL，并统计每个不同词元的：

- `word`：词元；
- `ndoc`：出现在多少个文档中；
- `nentry`：总出现次数。

例如找出现最多的十个词：

```sql
SELECT *
FROM ts_stat('SELECT vector FROM apod')
ORDER BY nentry DESC, ndoc DESC, word
LIMIT 10;
```

它适合检查配置、观察词分布、寻找停用词候选。`weights` 参数可以只统计某些权重，例如 `'ab'`。

## 12.5 解析器

parser 的职责是切分原始文本、识别 token 类型。它**不修改文本**，也不做归一化；归一化是 dictionary 的事。正因为 parser 的职责很窄，自定义 parser 的需求比自定义 dictionary 少得多。

PostgreSQL 目前只有一个内置 parser：`pg_catalog.default`。它识别 23 种 token 类型，重要的有：

| 类型 | 含义 | 例子 |
| --- | --- | --- |
| `asciiword` | 纯 ASCII 单词 | `elephant` |
| `word` | 所有字母组成的词 | `mañana` |
| `numword` | 字母和数字 | `beta1` |
| `asciihword` / `hword` / `numhword` | 连字符复合词 | `up-to-date`、`postgresql-beta1` |
| `hword_*part` | 复合词的各个部分 | `postgresql`、`beta1` |
| `email` | 邮箱 | `foo@example.com` |
| `protocol` | 协议头 | `http://` |
| `url` / `host` / `url_path` | URL 及其组成部分 | `http://example.com/a` |
| `file` | 文件或路径名（不在 URL 内时） | `/usr/local/foo.txt` |
| `sfloat` / `float` / `int` / `uint` | 数字 | `-1.234e56`、`-1234` |
| `version` | 版本号 | `8.3.0` |
| `tag` / `entity` | XML 标签/实体 | `<a href="...">`、`&amp;` |
| `blank` | 空白和未识别的标点 | 空格、`-` |

parser 可能对同一段文本产生**重叠 token**。例如 `foo-bar-beta1` 会同时产生整个复合词和各个部分，这样既能搜完整词，也能搜组件。URL 也会同时产生 `url`、`host`、`url_path` 等 token。

parser 的「字母」由数据库 locale 的 `lc_ctype` 决定。`email` 只支持一部分 RFC 5322 字符，用户名里的非字母数字只支持点、短横线、下划线；`tag` 也只支持一部分 XML 名称。这些是实现边界，不要假设它能解析所有合法格式。

## 12.6 词典

dictionary 做两件事：删除停用词，归一化词形。一个 token 经过 dictionary 后可能得到：

- 一个或多个 lexeme；
- 一个带 `TSL_FILTER` 标志的 lexeme，表示替换后继续交给后面的 dictionary；
- 空数组，表示识别为停用词；
- `NULL`，表示不认识，交给下一个 dictionary。

configuration 会为每种 token 类型绑定一个 dictionary 列表，按顺序尝试。通常第一个返回非 `NULL` 的 dictionary 决定结果，后面的不再看；但 filtering dictionary 会替换 token 后继续传递。

词典列表的原则是：**最具体、最窄的放前面，最通用的放后面**。例如天文领域的配置可以这样排：

```sql
ALTER TEXT SEARCH CONFIGURATION astro_en
ADD MAPPING FOR asciiword
WITH astrosyn, english_ispell, english_stem;
```

Snowball 词典「什么都能识别」，所以应放在最后；filtering dictionary 不能放最后，否则替换后的 token 没人接手。`unaccent` 就是一个典型的 filtering dictionary，用来去掉重音符号。

### 12.6.1 停用词

停用词是几乎每篇文档都有、没有区分度的词，例如英语的 `a`、`the`。它们不进入索引，但仍然会影响 `tsvector` 中的位置：

```sql
SELECT to_tsvector('english', 'in the list of stop words');
-- 'list':3 'stop':5 'word':6
```

位置 1、2、4 空缺，因为对应停用词被删掉了。位置会影响 ranking，所以带停用词和不带停用词的排序分数可能不同。

不同 dictionary 处理停用词的顺序不同：Ispell 先归一化再查停用词表，Snowball 先查停用词表再 stemming。这是为了减少噪声。

### 12.6.2 simple 词典

`simple` 模板把输入转成小写，再查停用词文件：

- 命中停用词：返回空数组，丢弃；
- 未命中：返回小写形式；
- `Accept = false`：未命中时返回 `NULL`，交给下一个 dictionary。

```sql
CREATE TEXT SEARCH DICTIONARY public.simple_dict (
    TEMPLATE = pg_catalog.simple,
    STOPWORDS = english
);
```

停用词文件位于 `$SHAREDIR/tsearch_data/english.stop`，每行一个词，空行和行尾空格忽略，大小写会折叠。文件必须是 UTF-8；PostgreSQL 读取时再转换到数据库编码。

`Accept = true`（默认）的 simple 词典会「吃掉」所有 token，所以只适合放词典列表最后；`Accept = false` 则必须有后续 dictionary。

配置文件通常在会话第一次使用 dictionary 时读取一次。修改文件后，已有会话不会自动重读；对 dictionary 执行一次 `ALTER TEXT SEARCH DICTIONARY`（哪怕不改参数）可以强制刷新。

### 12.6.3 synonym 词典

synonym 模板做单词替换，不支持短语（短语用 thesaurus）。它常用于阻止 stemmer 把专有名词改坏，例如让 `Paris` 不要变成 `pari`：

```sql
CREATE TEXT SEARCH DICTIONARY my_synonym (
    TEMPLATE = synonym,
    SYNONYMS = my_synonyms
);

ALTER TEXT SEARCH CONFIGURATION english
ALTER MAPPING FOR asciiword
WITH my_synonym, english_stem;
```

同义词文件是 `$SHAREDIR/tsearch_data/my_synonyms.syn`，每行「原词 同义词」。`CaseSensitive` 默认 false，输入和文件内容都会转小写；设为 true 则按原样比较。

同义词末尾的 `*` 表示前缀匹配。它在 `to_tsvector()` 中会被忽略，但在 `to_tsquery()` 中会生成带 `:*` 的查询项。

### 12.6.4 thesaurus 词典

thesaurus 是带短语支持的 synonym 扩展。文件格式：

```text
sample word(s) : indexed word(s)
```

冒号左边是原短语，右边是替换结果。它需要一个 subdictionary 先对输入做归一化；只能指定一个 subdictionary，subdictionary 不认识的词会报错。可以在 indexed word 前加 `*` 跳过 subdictionary，但 sample words 必须都被 subdictionary 认识。

多个短语匹配时选最长匹配，长度相同则用最后一条定义。停用词用 `?` 占位，例如：

```text
? one ? two : swsw
```

可以匹配 `a one the two` 和 `the one a two`。

thesaurus 在索引阶段使用，所以修改 thesaurus 参数后**必须重建索引**；大多数其他 dictionary 的小改动（例如增删停用词）不强制重建。

### 12.6.5 Ispell 词典

Ispell 模板支持形态词典，能把一个词的多种屈折形式归一化到同一词元，例如 `banking`、`banked`、`banks` 都能匹配 `bank`。标准 PostgreSQL 发行版不带 Ispell 配置文件，需要从 Ispell/OpenOffice/Hunspell 等来源获取 `.aff`/`.dic`，把扩展名改为 `.affix`/`.dict`，必要时转成 UTF-8，再放到 `$SHAREDIR/tsearch_data`；`DictFile`/`AffFile` 写不带扩展名的基名。

```sql
CREATE TEXT SEARCH DICTIONARY english_hunspell (
    TEMPLATE = ispell,
    DictFile = en_us,
    AffFile = en_us,
    StopWords = english
);
```

Ispell 词典通常只认识有限词集，所以后面应该接一个更通用的 Snowball 词典。

### 12.6.6 Snowball 词典

Snowball 源自 Martin Porter 的 Snowball 项目，支持多种语言的词干提取；英语使用 Porter stemmer，其他语言使用各自的 Snowball 算法。`language` 参数决定用哪种 stemmer，可选值包括 `english`、`french`、`german`、`spanish`、`russian`、`portuguese`、`italian`、`dutch` 等。它还可以指定停用词文件。

内置的 `english_stem` 等价于：

```sql
CREATE TEXT SEARCH DICTIONARY english_stem (
    TEMPLATE = snowball,
    Language = english,
    StopWords = english
);
```

Snowball 识别所有输入，所以应放在词典列表最后。

## 12.7 配置示例

官方示例从复制内置 `english` 开始，建立一个 `pg` 配置：

```sql
CREATE TEXT SEARCH CONFIGURATION public.pg (COPY = pg_catalog.english);
```

然后准备一个 PostgreSQL 专用同义词文件 `$SHAREDIR/tsearch_data/pg_dict.syn`：

```text
postgres    pg
pgsql       pg
postgresql  pg
```

创建 synonym 词典：

```sql
CREATE TEXT SEARCH DICTIONARY pg_dict (
    TEMPLATE = synonym,
    SYNONYMS = pg_dict
);
```

再注册 Ispell 词典：

```sql
CREATE TEXT SEARCH DICTIONARY english_ispell (
    TEMPLATE = ispell,
    DictFile = english,
    AffFile = english,
    StopWords = english
);
```

为单词类 token 绑定 dictionary 顺序：

```sql
ALTER TEXT SEARCH CONFIGURATION pg
ALTER MAPPING FOR asciiword, asciihword, hword_asciipart,
                  word, hword, hword_part
WITH pg_dict, english_ispell, english_stem;
```

不索引也不搜索某些 token 类型：

```sql
ALTER TEXT SEARCH CONFIGURATION pg
DROP MAPPING FOR email, url, url_path, sfloat, float;
```

测试配置：

```sql
SELECT * FROM ts_debug('public.pg', '
PostgreSQL, the highly scalable, SQL compliant, open source object-relational
database management system, is now undergoing beta testing of the next
version of our software.
');
```

最后把会话默认配置切过去：

```sql
SET default_text_search_config = 'public.pg';
SHOW default_text_search_config;
```

## 12.8 测试与调试

自定义配置很容易变得难懂，所以 PostgreSQL 提供了从整体到局部的调试函数。

### 12.8.1 配置测试

`ts_debug([config,] document)` 会返回每个 token 的：

- `alias`：token 类型短名；
- `description`：类型说明；
- `token`：原始 token；
- `dictionaries`：该类型配置的 dictionary 列表；
- `dictionary`：实际识别它的 dictionary，或 `NULL`；
- `lexemes`：输出的词元数组；空数组 `{}` 表示停用词，`NULL` 表示没有 dictionary 认识。

```sql
SELECT alias, token, dictionary, lexemes
FROM ts_debug('public.english', 'The Brightest supernovaes');
```

这是排查「为什么这个词没被索引」「为什么这个查询不命中」最直接的工具。

### 12.8.2 解析器测试

`ts_parse(parser_name, text)` 返回每个 token 的 `tokid` 和文本；`ts_token_type(parser_name)` 返回 token 类型表。两者可以用来检查 parser 的切分边界是否符合预期。

### 12.8.3 词典测试

`ts_lexize(dict, token)` 返回：

- 词元数组：识别成功；
- 空数组：识别为停用词；
- `NULL`：不认识。

注意它接收的是**单个 token**，不是一段文本。测试 thesaurus 这种短语词典时，`ts_lexize` 会把整段输入当成一个 token，因此看起来像是不认识；应该改用 `plainto_tsquery` 或 `to_tsvector` 来测试。

## 12.9 全文检索的索引类型

全文检索可以用 GIN 或 GiST。索引不是必须的，但经常搜索的列通常应该建。

```sql
-- GIN：列必须是 tsvector
CREATE INDEX name ON table USING GIN (column);

-- GiST：列可以是 tsvector 或 tsquery
CREATE INDEX name ON table
USING GIST (column [ { DEFAULT | tsvector_ops } (siglen = number) ]);
```

GIN 是首选。它是倒排索引，为每个词元保存条目和压缩的匹配行位置列表（posting list / TID）；多词查询可以先找第一个词，再用索引排除缺少其他词的文档。

GIN 有两个重要细节：

- 它只存词元，不存词元在文档中的位置和权重标签；查询涉及权重或 `<->` 短语时，需要回表 recheck；
- `maintenance_work_mem` 往往能显著加快 GIN 建索引。

GiST 是有损索引：每篇文档被表示成固定长度的签名，查询可能产生假阳性，必须回表确认。签名长度由 `siglen` 控制，默认 124 字节，最大 2024 字节。签名越长，误报越少、索引越大；签名越短，索引越小、回表越多。

GiST 可以做成 covering index，用 `INCLUDE` 带额外列。included columns 可以是没有 GiST 操作符类的类型，并且会以未压缩形式存储。

GiST 的假阳性会造成额外随机 I/O，所以它的实用性受限于假阳性率。减少唯一词元数量（例如用 dictionary 归一化）可以降低假阳性。GiST 建索引时间对 `maintenance_work_mem` 不敏感。

超大文档集合可以配合分区：按表继承分区，或把文档分散到多台服务器再用 FDW 汇总。rank 函数只依赖本地信息，所以外部搜索结果也可以合并排序。

## 12.10 psql 支持

`psql` 提供一组查看文本搜索对象的命令：

```text
\dF[+]  [PATTERN]    -- 配置
\dFd[+] [PATTERN]    -- 词典
\dFp[+] [PATTERN]    -- 解析器
\dFt[+] [PATTERN]    -- 模板
```

`+` 显示更多细节。`PATTERN` 可以是对象名、schema-qualified 名或正则，也可以分别给 schema 和对象名两个模式。例如：

```text
\dF *fulltext*
\dF *.fulltext*
\dF+ russian
```

`\dF+ russian` 会显示 parser、每种 token 类型绑定的 dictionary；`\dFp+` 会显示 parser 的函数入口和 token 类型。排查配置问题时，先看这些输出，比直接猜快得多。

## 12.11 限制

全文检索的硬限制：

- 单个 lexeme 长度必须小于 2 KB；
- 每个 lexeme 最多 256 个位置；
- `tsvector` 中的位置值必须大于 0、不超过 16,383；
- `tsvector` 数据（词元 + 位置）必须小于 1 MB；
- `tsquery` 数据（仅词元）必须小于 1 MB；
- `<N>` 中的匹配距离不能超过 16,384。

这些限制决定了大文档需要拆分、长文本不能无限塞进一个 `tsvector`。如果单篇文档非常大，应该考虑分段索引或在应用层切块。

## 生产落地：一条可用的全文检索链路

把这一章落到实际项目，可以按下面的顺序做：

1. **确定搜索单位**：一行、一个字段，还是多字段拼接？先定义「文档」。
2. **选择配置**：语言、停用词、同义词、是否需要词干提取。英文可以用内置 `english`，中文要先解决分词。
3. **选存储方式**：表达式索引省空间；生成列查询更简单、更新更可控，但查询端仍要显式传配置或固定默认配置。新项目优先生成列，并统一使用两参数 `to_tsvector(config, ...)`。
4. **建 GIN 索引**：`USING GIN (tsv)`，并用真实数据量测试建索引时间和写入开销。
5. **查询统一入口**：用户输入优先走 `websearch_to_tsquery`；内部精确查询可以用 `to_tsquery`。
6. **先过滤再排序**：`WHERE tsv @@ query ORDER BY ts_rank_cd(...) DESC LIMIT n`，不要对全量命中做 headline。
7. **摘要只给最终页**：`ts_headline` 用原文，慢且要防 XSS。
8. **验证**：`EXPLAIN (ANALYZE, BUFFERS)` 看是否走 GIN；`ts_debug` 看 token/lexeme 是否符合预期；`ts_stat` 看词分布。

几个容易踩的坑：

- **全文检索不是子串搜索**：搜 `%foo%`、拼写纠错、模糊匹配应该看 `pg_trgm` 或外部搜索引擎，不要硬套 FTS。
- **表达式索引必须显式配置**：查询和索引的 `to_tsvector(config, ...)` 必须一致，否则用不上索引。
- **不要用默认配置建表达式索引**：`default_text_search_config` 一变，索引语义就可能不一致。
- **`ts_headline` 输出不能直接信**：必须做 HTML 清洗或转义。
- **中文不是内置强项**：PostgreSQL 内置 parser 没有针对中文的分词能力；中文检索通常要评估 `zhparser`、`pg_jieba` 等扩展，或交给外部搜索引擎。

## 本章小结

- 全文检索的核心是 `tsvector` / `tsquery` 和 `@@`，不是 `LIKE`。
- parser 负责切 token，dictionary 负责归一化和停用词；configuration 把两者按 token 类型绑起来。
- `to_tsquery` 功能全但输入严格；`plainto_tsquery` 适合普通文本；`phraseto_tsquery` 保留词序；`websearch_to_tsquery` 最适合直接接收用户输入。
- 排序用 `ts_rank` / `ts_rank_cd`，权重和归一化都是启发式，不是「真实概率」。
- GIN 是全文检索的首选索引；GiST 适合特殊取舍，但有损、需要回表。
- 生成列 + GIN 通常是新项目最稳的落地方式；触发器方案已是旧方案。
- 调试顺序是 `ts_debug` → `ts_parse`/`ts_token_type` → `ts_lexize`，不要靠猜。

## 原文

- [Chapter 12. Full Text Search](https://www.postgresql.org/docs/19/textsearch.html)
- [12.1 Introduction](https://www.postgresql.org/docs/19/textsearch-intro.html)
- [12.2 Tables and Indexes](https://www.postgresql.org/docs/19/textsearch-tables.html)
- [12.3 Controlling Text Search](https://www.postgresql.org/docs/19/textsearch-controls.html)
- [12.4 Additional Features](https://www.postgresql.org/docs/19/textsearch-features.html)
- [12.5 Parsers](https://www.postgresql.org/docs/19/textsearch-parsers.html)
- [12.6 Dictionaries](https://www.postgresql.org/docs/19/textsearch-dictionaries.html)
- [12.7 Configuration Example](https://www.postgresql.org/docs/19/textsearch-configuration.html)
- [12.8 Testing and Debugging Text Search](https://www.postgresql.org/docs/19/textsearch-debugging.html)
- [12.9 Preferred Index Types for Text Search](https://www.postgresql.org/docs/19/textsearch-indexes.html)
- [12.10 psql Support](https://www.postgresql.org/docs/19/textsearch-psql.html)
- [12.11 Limitations](https://www.postgresql.org/docs/19/textsearch-limitations.html)
