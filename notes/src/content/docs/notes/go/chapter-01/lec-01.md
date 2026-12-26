---
title: 1.1 并发：goroutine 与 channel
description: 精读 Effective Go 的 Concurrency 一节。用后台排序、请求队列和缓冲区复用，区分交付数据、等待完成与限制并发。
sidebar:
  order: 1
---

把一块缓冲区发给另一个 goroutine，`ch <- buf` 返回后，能立刻往里面读下一条消息吗？**即使用的是无缓冲 channel，也不能据此判断对方已经用完了 `buf`。** 对方可能刚接到它，还没读第一个字节。

[Effective Go · Concurrency](https://go.dev/doc/effective_go#concurrency) 里的几个例子都可以沿着同一个问题读：一次发送，到底表示「把数据交给你」还是「我已经用完了」？答案取决于发送发生在处理之前还是之后。

## 通过通信共享内存

> Do not communicate by sharing memory; instead, share memory by communicating.

以网络服务为例。读连接的 goroutine 把消息填进 `buf`，处理消息的 goroutine 解析它。双方约定，谁拿着这块缓冲区，谁才可以读写它：

```text
读连接：填入消息 A → 发送 buf                  收回 buf → 填入消息 B
                        ↓                        ↑
处理端：              接收 buf → 解析消息 A → 归还 buf
```

这里转交的是**使用权**。如果 `buf` 是 `[]byte`，发送时复制的是切片描述符，双方仍指向同一个底层数组。读连接的一方若提前覆盖它，解析端就可能读到一半 A、一半 B。Go 不会在发送后自动让原来的切片失效。

这种协作方式源自 Hoare 的通信顺序进程（CSP）模型。原文用 Unix 管道作类比：每一段按自己的顺序处理数据，段与段之间靠通信同步。若共享的状态只是一个引用计数，给整数加一把互斥锁就能说清楚谁能修改它，没必要专门起一个 goroutine 收消息。

## Goroutine：后台排序

`go sort.Ints(xs)` 启动一个 goroutine 执行排序，调用方继续往下走。Go 运行时把多个 goroutine 调度到操作系统线程上。它们共享地址空间，各自的栈可以按需增长。一个 goroutine 等待网络 I/O 时，其他就绪的 goroutine 仍有机会运行。

如果下一行就打印 `xs`，打印和排序可能同时访问同一批元素。下面把**完成信号放在排序之后**。保存为 `main.go`，运行 `go run main.go`，输出 `[1 2 3]`。

```go
package main

import (
	"fmt"
	"sort"
)

func main() {
	xs := []int{3, 1, 2}
	done := make(chan struct{})

	go func() {
		sort.Ints(xs)
		done <- struct{}{}
	}()

	// 这里可以做与 xs 无关的工作。
	<-done
	fmt.Println(xs)
}
```

`go func() { ... }()` 末尾的 `()` 表示调用。闭包引用了外面的 `xs` 和 `done`。按 [Go 语句的求值规则](https://go.dev/ref/spec#Go_statements)，写成 `go f(g())` 时，调用方先算出 `g()` 的结果，新 goroutine 才执行 `f`。

顺着箭头看数据往哪儿走：`done <- struct{}{}` 把一个空结构体值发进 `done`，`<-done` 取出并丢弃这个值。调用方只关心信号到没到。

根据 [Go 内存模型](https://go.dev/ref/mem#chan)，发送先于对应的接收完成，所以排序对 `xs` 的写入在 `<-done` 返回后可见。把发送移到 `sort.Ints` 之前，这个保证就没了。

## Channel：阻塞与并发上限

`make(chan int)` 和 `make(chan int, 0)` 都创建无缓冲 channel。给它正容量，发送方就能在接收方还没准备好时先存入一些值。对一个已初始化且尚未关闭的 channel：

| 创建方式 | 发送 `ch <- x` 何时等待 | 接收 `<-ch` 何时等待 |
| --- | --- | --- |
| `make(chan int)` | 没有接收方与它配对 | 没有发送方与它配对 |
| `make(chan int, 2)` | 两个位置都满了，且没人取走值 | 缓冲区为空，且没人发送 |

把上例的 `done` 改成容量 1，打印结果仍然正确。排序方发完信号就能退出，调用方稍后再取。变的是**发送方要不要等接收方**，排序和打印的先后关系没变。

### 先占名额，再启动任务

容量为 2 的 channel 还可以当信号量用。发送一个空结构体占一个名额，取走一个就释放一个。下面的 `serve` 同时最多执行两次 `process`：

```go
func serve(queue <-chan int, process func(int)) {
	sem := make(chan struct{}, 2)
	for req := range queue {
		sem <- struct{}{}
		go func(r int) {
			defer func() { <-sem }()
			process(r)
		}(req)
	}
}
```

假设 A、B 还在处理，C、D 接着到达。`serve` 能从 `queue` 取出 C，但会停在 `sem <- struct{}{}`，还没给 C 起 goroutine，也不会继续取 D。等 A 或 B 释放名额，它才会继续。队列也满时，上游的发送就会阻塞，这就是**背压**。

如果把 `sem <- struct{}{}` 挪到 `go func` 里面，同时执行 `process` 的仍然最多只有两个，但 C、D 都已经有了自己的 goroutine。请求持续涌入时，等名额的 goroutine 可以一直增加。两种写法都没有限制每秒处理多少个请求。

上例把 `req` 显式传给闭包。按 [Go 1.22 起的语言语义](https://go.dev/doc/go1.22#language)，`for req := range queue` 每轮都会声明独立的变量，可以直接捕获。若写成 `for req = range queue`，用的仍是循环外的同一个变量。

### 固定数量的 worker

另一种做法是预先启动两个 goroutine，让它们循环从同一个 `queue` 取任务。谁先空闲，谁就可以接下一单。这样连每个请求启动一次 goroutine 的步骤也省了。

上面的 `serve` 在队列关闭并取空后就返回，此时最后两个任务可能还没做完。原文的 `<-quit` 也只让 `Serve` 知道该返回了，无法唤醒阻塞在另一个 channel 上的 worker。下面把退出条件和完成信号都写出来。

## Channel 作为值：每个请求自带回复通道

两个 worker 共用一个请求队列，短任务可能先完成。若两个调用方都从同一个结果队列取值，先取到的未必是自己的答案。原文用 **channels of channels** 解决这个问题：channel 本身也是值，可以装进请求，随请求一起发送。

下面的程序把求和请求和回复地址一起交给 worker。保存为另一个 `main.go` 运行，即使第二个请求先算完，输出也始终是 `12 30`。

```go
package main

import "fmt"

type Request struct {
	args  []int
	reply chan<- int
}

func worker(queue <-chan Request, done chan<- struct{}) {
	for req := range queue {
		sum := 0
		for _, n := range req.args {
			sum += n
		}
		req.reply <- sum
	}
	done <- struct{}{}
}

func submit(queue chan<- Request, args []int) <-chan int {
	reply := make(chan int, 1)
	queue <- Request{args: args, reply: reply}
	return reply
}

func main() {
	queue := make(chan Request)
	done := make(chan struct{})
	go worker(queue, done)
	go worker(queue, done)

	a := submit(queue, []int{3, 4, 5})
	b := submit(queue, []int{10, 20})
	close(queue)

	fmt.Println(<-a, <-b)
	<-done
	<-done
}
```

`chan<- int` 只允许发送，`<-chan int` 只允许接收。worker 和调用方拿到的是同一个 channel 的两个单向视图。这里每个请求只回一个值，容量 1 恰好让 worker 发完就去取下一单，无须等调用方来读。

可以把程序改成只启动一个 worker，对应地只等一次 `done`。程序仍然能跑完。再把 `reply` 的容量改成 0，就会死锁：

1. 唯一的 worker 算出 `12`，卡在向 `a` 发送结果。
2. 主 goroutine 卡在第二次 `submit`，等 worker 接收请求 B。
3. 主 goroutine 只有从 `submit` 返回后才会读 `a`，双方都等不到对方。

`close(queue)` 由唯一的请求发送方调用，表示不会再有请求。worker 取完队列里的值后才退出 `range`，各发一次 `done`。这里知道有两个 worker，所以接收两次即可，无须再关闭 `done`。关闭的语义见 [Go 规范 · Close](https://go.dev/ref/spec#Close)。

## 并行计算：分块与汇合

**并发**描述程序如何拆成能独立推进的任务；**并行**描述多个任务是否真的在同一时刻执行。即使只有一个 CPU 在执行 Go 代码，上面的两个 worker 也能交替处理请求。要让多个 CPU 同时参与计算，可以把一个大切片分成互不重叠的区间。

以原地平方为例，每个元素只依赖自己的旧值。下面的函数需要导入 `runtime`，使用 Go 1.22 支持的整数 `range`：

```go
func square(xs []int) {
	p := min(len(xs), runtime.GOMAXPROCS(0))
	done := make(chan struct{}, p)
	for i := range p {
		lo, hi := i*len(xs)/p, (i+1)*len(xs)/p
		go func(part []int) {
			for j, x := range part {
				part[j] = x * x
			}
			done <- struct{}{}
		}(xs[lo:hi])
	}
	for range p {
		<-done
	}
}
```

当 `len(xs) = 10`、`p = 3` 时，三个区间是 `[0, 3)`、`[3, 6)`、`[6, 10)`。每块的右端点正好是下一块的左端点，余下的元素也分到了任务里。空切片对应 `p = 0`，循环体不执行，不会除以零。

每个 goroutine 只写自己那一段，调用方等齐 `p` 个信号再读结果，完成顺序无关紧要。若把计算改成 `xs[i] += xs[i-1]`，后一块就会读前一块正在写的元素。即便写入区间不重叠，也不能直接套用这个拆法。

`runtime.NumCPU()` 报告进程启动时可用的逻辑 CPU 数，`runtime.GOMAXPROCS(0)` 查询当前可同时执行 Go 代码的 CPU 数上限。两者可能不同，例如 [Go 1.25 的容器感知默认值](https://go.dev/doc/go1.25#container-aware-gomaxprocs) 会考虑 Linux cgroup 的 CPU 配额。对平方这样便宜的运算，启动和汇合的开销可能超过并行带来的收益。

## 空闲缓冲区复用：A leaky buffer

回到开头的 `buf`。原文给处理端加了一条归还路径：读连接的一方只从 `freeList` 取空闲缓冲区，取不到就新建。处理端用完才归还，放不下就放弃缓存。

```go
type Buffer [4096]byte

var freeList = make(chan *Buffer, 100)

func acquire() *Buffer {
	select {
	case b := <-freeList:
		return b
	default:
		return new(Buffer)
	}
}

func release(b *Buffer) {
	select {
	case freeList <- b:
	default:
		// 空闲列表已满，不再保留这块缓冲区。
	}
}
```

[select 的 `default` 分支](https://go.dev/ref/spec#Select_statements) 只在没有通信能立即进行时执行。因此取和还都不会等。这里的 *leaky* 指多出来的空闲缓冲区会被丢弃；当其他地方也不再引用它们时，垃圾回收器就可以回收它们。丢弃的是已经处理完的缓冲区，待处理的消息仍要通过工作队列交付。

如果同时借出 101 块，一块都没归还，第 101 次 `acquire` 仍然可以分配内存。随后把它们全部归还，期间无人借用，列表只保留 100 块。和前面的信号量对比，差别就在发送遇到满缓冲区时的选择：

| 用途 | 满时的动作 | 容量限制的对象 |
| --- | --- | --- |
| `sem` | 等待其他任务释放名额 | 同时处理的任务数 |
| `freeList` | 走 `default`，放弃缓存 | 留待复用的空闲缓冲区数 |

调用 `release(b)` 前，处理端必须用完所有指向 `b` 的切片。比如把 `b[:n]` 留给异步日志后就归还 `b`，日志仍可能读到下一条消息。要么等日志读完再归还，要么先复制日志需要的那部分字节。
