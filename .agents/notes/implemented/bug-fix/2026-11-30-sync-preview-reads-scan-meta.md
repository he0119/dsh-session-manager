# Agent Note: 同步预览不再把每条会话的投影记录读两遍

Status: implemented

## Problem

同步预览要两件事：整库清单（扫描一趟）与每条会话的"空白 / 最后提问 / 最后消息"（宿主投影缓存里同一份
记录）。扫描那一趟已经把记录读出来挂在 `session.meta` 上，可随后算"事实快照"时 `metaOf()` 又调注入的
`sessionMeta` 逐条重读同一个文件——`web.ts` 总是注入 `sessionMeta`，所以生产里一直是两遍。

本机的记录不小：1652 条会话对应 1715 个投影文件、合计 121 MB、中位 49 KB。按读一条 0.38 毫秒算，预览
一次多读 0.6 秒，而且这 0.6 秒是一段不让出事件循环的同步读。基准样例库原来把每条记录写成 392 字节，
所以这道门一直没照出来；样例库照真实形状生成之后，`sync.preview` 在 400 条的库上就报了 157 毫秒停顿、
194 毫秒总耗时。

## Decision

`src/operations/sync/sync.ts` 的 `metaOfSession()` 先看扫描刚读到的 `session.meta`，只有它缺席时才用注入
的 `sessionMeta`。校验那一段（`syncPrepared()` 里比"预览之后有没有变"）走同一个函数：它拿的是重新扫一遍
得到的那份 `session.meta`，所以"要刚读到的那一份"这个要求仍然成立。

## Alternatives considered

**给 `createSessionMetaResolver()` 加一份按文件戳的记忆（照 `createProjectionReader()` 的样子）。** 重复
预览会变便宜，但第一次预览仍要逐条读一遍（400 条 174 毫秒、真实库 0.6 秒），而且同一份记录在同一个进程
里被两个读取器各存一份缓存——两份缓存各自判断新鲜，迟早有一份是旧的。

**让 `web.ts` 干脆不注入 `sessionMeta`。** 工具层与自动推送那两个入口不经过扫描（它们手上没有
`session.meta`），会退化成"什么都不知道"：空白判据与两枚活动时间全部丢，同步的"谁更新"就没法判。

**在 `sync/http.ts` 里把 `projection` 之外再传一份 `session.meta` 的表。** 需要多一份与扫描结果同步维护的
状态，而 `session.meta` 本来就在扫描结果上，够用。

## Consequences

- 样例库（400 条、投影缓存 30 MB）上 `sync.preview`：194 毫秒 / 停顿 175 毫秒 → 43 毫秒 / 停顿 33 毫秒。
  真实库按同一比例省下约 0.6 秒的同步读。
- 优先级变了：扫描读到记录时以它为准，注入的 `sessionMeta` 只在扫描没读记录时生效。测试里那几处
  "注入一个读取器钉读不到的边界"照旧（它们不传 `projection`，`session.meta` 缺席）。
- 没有新增可见行为：两处读的是同一个文件的同一天读法，只是少读了第二遍。