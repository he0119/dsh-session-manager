// src/shared/library/freshness.ts — "上次读到的内容现在还算不算数"的唯一判据。
//
// 为什么单独一层：扫库这条路上有两份内存缓存回答同一个问题——`discovery.ts` 记住每个日志首帧解出来的
// header，`session-title.ts` 记住从日志开头找不到标题这件事——都是"按文件没变就复用上次的结论"。判据
// 只该有一份：两处各写一遍，迟早有一处写成"记录不到 1 秒就不信"，把早就安静下来的文件也判成可疑，
// 于是整库连着扫两遍时第二遍把全部日志重读一次（实测 1652 条的库每遍 0.6 秒，全花在白读上）。
//
// 判据本身照 git 的 racy 规则：文件系统可能只有 1 秒精度，"同一秒里被改两次、大小又一样"时时间戳
// 分不出来。所以只有落在**比记录时刻更早的秒**里的文件才可信；同一秒里写过的那一格记录不用。

/** 时间戳的刻度：一秒（照"某些文件系统只有一秒精度"取）。 */
const TICK_MS = 1000

/**
 * 记下来的结论还能不能信。
 *
 * @param mtimeMs 文件现在的修改时间（`statSync().mtimeMs`）。
 * @param recordedAt 上次读出这份内容、并把结论记下来的时刻（`Date.now()`）。
 * @returns 文件在那一秒之前就没再动过时 true。
 */
export function trustable(mtimeMs: number, recordedAt: number): boolean {
  return Math.floor(mtimeMs / TICK_MS) < Math.floor(recordedAt / TICK_MS)
}