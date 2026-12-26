---
title: Go 笔记
description: 对照 Go 官方文档读代码，追踪并发程序里数据的去向和每次阻塞的原因。
sidebar:
  label: Go 笔记
  order: 5
---

这个系列从 [Effective Go](https://go.dev/doc/effective_go) 的并发部分读起。先看一次后台排序：调用方把切片交给另一个 goroutine 后，什么时候能安全地读结果？再把同样的问题放到网络服务里，看一块缓冲区什么时候能交给下一个请求复用。

## 第 1 章 · Effective Go

[1.1 并发：goroutine 与 channel](/notes/go/chapter-01/lec-01/) 从等待排序完成讲到限制并发请求数，再用分块计算和缓冲区复用对比 channel 的不同用法。
