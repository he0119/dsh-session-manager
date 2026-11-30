// src/shared/log/session-title.ts — 会话名称：从日志事件与宿主的投影缓存里读出来（只读，零 DSH 依赖）。
//
// 为什么需要这一层：界面上一条会话原本只有 uuid，而用户认得出的是标题。标题在 DSH 里是**日志事件**
// （`session/title`，最新一条生效），**不在** header 里——"顺手读 header"这条便宜路（见 discovery.ts）
// 上拿不到它；整份解码又太贵（实测一条 6MB 日志 ≈1.7 秒，而列表要读几十条）。所以这里按代价从低到高
// 给两条路：
//
//   1. `readCachedTitle()`：宿主把折叠好的标题写进了投影缓存
//      `<storages>/session_projcache/sessions/<id>.json`（宿主自己列会话也读它）。零解码，而且里面
//      一定是**最新**那条（用户改名也在里面）。
//   2. `readLogTitle()`：缓存缺席时（那个域没挂、还没检查点、或这条会话刚被本插件导入），在日志
//      **开头**的有界前缀里逐帧找 `session/title`，取其中最后一条。实测标题都落在前 ~26KB：宿主在
//      首条可用的用户消息之后就落一条 fallback 标题，LLM 标题紧随其后。256KB 的预算已经是它的十倍，
//      仍然只解一小段，**绝不**为此解整份日志。
//
// 两条路都读不到就返回 undefined——标题是装饰，界面此时退回显示 id，绝不该让一条会话列不出来。
//
// 缓存那条路是对宿主**内部**文件格式的复刻（与 project-key.ts 复刻宿主的 projectKey 同一性质）：
// 只认字段**形状**、不认版本号。宿主要哪天换了格式，这里自然读不到而回落到日志，页面不受影响。
//
// @module dsh-session-manager/shared/log/session-title
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from 'node:fs'

import { trustable } from '../library/freshness.ts'
import { readProjectionCache, type ProjectionCacheRecord } from '../library/projection-cache.ts'
import type { DecodeAll } from '../types.ts'
import { ZSTD_MAGIC } from './zstd-frame.ts'

/**
 * 在日志开头多少字节以内找标题。
 *
 * 不是"越小越好"：这个预算同时是**最坏情况**的解码量（标题在很后面的会话会把这 256KB 都解掉，
 * 实测 ≈70ms）。256KB 相对实测的 ~26KB 有十倍余量，而最坏情况仍然只是一次列表请求里的几十毫秒。
 */
export const DEFAULT_TITLE_BUDGET_BYTES = 256 * 1024

/**
 * 日志那条路最多记住多少条"查过了"的结论：一条会话一条，本机 1652 条。给到 4096 是"一两千条的库全
 * 装得下、再大的库也不会无限长"的折中，淘汰照 Map 的插入顺序（最旧的先走）。
 */
const TITLE_MEMO_MAX = 4096

/** 定位一条会话需要的最小信息（日志文件按代次升序）。 */
export interface TitleQuery {
  id: string
  createdAt: number
  /** 缺省表示这条会话没有 cwd（落 `_no-cwd` 项目目录）。 */
  cwd?: string
  /** 该会话的日志文件；只有最新一代会被读。 */
  files: ReadonlyArray<{ path: string; version: number }>
  /**
   * 扫描时已经取到的投影记录（见 discovery.ts 的 `ScanOptions.projection`）。
   *
   * 有它就说明扫描已经读过那份记录，这里不再读第二遍——只借里面的 `title`，没有标题才去日志里找。
   * 缺席（例如别处单点调用这个读取器）时按缓存目录自己读一次。
   */
  meta?: ProjectionCacheRecord
}

/**
 * 从**已解开**的日志文本里折叠标题：最新一条 `session/title` 生效。
 *
 * 判据是解析出来的 `type` 而不是子串：`session/title-llm-request` 这类事件也含 "session/title"，
 * 子串判据会把它们当标题。子串只用作**廉价预筛**（带引号的 `"session/title"` 恰好排除掉那些后缀），
 * 命中后再 JSON 解析定夺——这样整段文本不必逐行 JSON.parse。
 *
 * @param text 日志明文（整份，或开头的一段）。
 * @returns 标题；一条都没有则 undefined。
 */
export function foldTitle(text: string): string | undefined {
  let title: string | undefined
  for (const line of text.split('\n')) {
    if (!line.includes('"session/title"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue // 截断的最后一行：不是标题
    }
    const event = parsed as { type?: unknown; data?: { title?: unknown } }
    if (event.type !== 'session/title') continue
    if (typeof event.data?.title !== 'string') continue
    const value = event.data.title.trim()
    if (value !== '') title = value
  }
  return title
}

/**
 * 在一段日志字节的**开头**逐帧折叠标题。
 *
 * 帧边界靠魔数找，判据是"这个候选能解出一段合法文本"：载荷里凑巧出现的魔数会让候选切出一个
 * 截断的帧，解码必然抛错，此时**不推进帧头**、换下一个候选当帧尾继续——于是假边界只是白试一次。
 * 同理，前缀被截断时最后那个不完整的帧也会解码失败而被跳过，不需要额外的"是否完整"参数。
 *
 * @param buf 日志字节（整份，或它的有界前缀）。
 * @param decodeAll 多帧感知解码器。
 * @param options.maxBytes 最多看 buf 的前多少字节。
 * @returns 这段字节里最后一条标题；没有则 undefined。
 */
export function foldTitleInFrames(
  buf: Buffer,
  decodeAll: DecodeAll,
  options: { maxBytes?: number } = {},
): string | undefined {
  const maxBytes = options.maxBytes ?? DEFAULT_TITLE_BUDGET_BYTES
  const window = buf.subarray(0, Math.min(buf.length, maxBytes))
  const ends: number[] = []
  for (let i = 1; i + 3 < window.length; i++) {
    if (
      window[i] === ZSTD_MAGIC[0] &&
      window[i + 1] === ZSTD_MAGIC[1] &&
      window[i + 2] === ZSTD_MAGIC[2] &&
      window[i + 3] === ZSTD_MAGIC[3]
    ) {
      ends.push(i)
    }
  }
  ends.push(window.length)

  let title: string | undefined
  let from = 0
  for (const to of ends) {
    if (to <= from) continue
    let text: string
    try {
      text = decodeAll(window.subarray(from, to))
    } catch {
      continue // 假边界，或前缀被截断的最后一帧：换个候选当帧尾
    }
    from = to
    const found = foldTitle(text)
    if (found !== undefined) title = found
  }
  return title
}

/**
 * 从磁盘上的一个日志文件读标题（只读开头 `budgetBytes`）。
 *
 * 读不到（文件没了、权限不对、帧坏了）一律当"没有标题"：标题是装饰，不该让"列出会话"这件事失败。
 *
 * @param path 日志文件路径。
 * @param decodeAll 多帧感知解码器。
 * @param options.budgetBytes 读取与解码的字节上限。
 * @returns 标题，或 undefined。
 */
export function readLogTitle(
  path: string,
  decodeAll: DecodeAll,
  options: { budgetBytes?: number } = {},
): string | undefined {
  const budget = options.budgetBytes ?? DEFAULT_TITLE_BUDGET_BYTES
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    const want = Math.min(size, budget)
    if (want <= 0) return undefined
    const buf = Buffer.allocUnsafe(want)
    let filled = 0
    while (filled < want) {
      const read = readSync(fd, buf, filled, want - filled, filled)
      if (read <= 0) break
      filled += read
    }
    return foldTitleInFrames(filled === want ? buf : buf.subarray(0, filled), decodeAll)
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

/**
 * 从宿主的投影缓存记录里读标题。
 *
 * 文件格式、身份校验与坏数据兜底都在 projection-cache.ts（那边同时给 visibility.ts 读空白判据）：
 * 只认形状 `{ record: { identity: { createdAt, cwd }, rows: { title: { val } } } }`，identity 必须与
 * 磁盘上这条会话对得上——id 相同但属于另一条生命周期的记录（删了重建、缓存残留）会被挡掉，
 * 宁可不给标题，也不显示别人的标题。
 *
 * @param cacheDir 缓存目录（见 paths.projectionCacheDir）。
 * @param query 会话身份。
 * @returns 标题，或 undefined（文件不在、格式不认识、身份对不上）。
 */
export function readCachedTitle(cacheDir: string, query: { id: string; createdAt: number; cwd?: string }): string | undefined {
  return readProjectionCache(cacheDir, query)?.title
}

/** `createTitleResolver()` 的入参。 */
export interface TitleResolverOptions {
  /** 宿主投影缓存目录；缺省只走日志那条路。 */
  cacheDir?: string
  decodeAll: DecodeAll
  /** 单条会话在日志里最多看多少字节（见 DEFAULT_TITLE_BUDGET_BYTES）。 */
  budgetBytes?: number
}

/**
 * 造一个"给我一条会话，我给你标题"的读取器：先缓存、后日志（见模块头）。
 *
 * 日志那条路按文件记住上次的结论——**包括"这份日志开头确实没有标题"**。为什么：宿主还没给一条会话
 * 写投影记录时（老会话、刚导入的会话），每次扫库都会为它解一遍日志开头的 256 KB；本机 1652 条里有 42
 * 条是这种，一趟扫库为此多花 1.0 秒，而它们的内容一秒都没变。结论只在文件没被改写时复用，判据见
 * `freshness.ts`（同一秒里动过的文件不信，那时重读一次的代价只落在刚写过的那几条上）。
 *
 * @param options 缓存目录与解码器。
 * @returns 读取器；读不到时返回 undefined。
 */
export function createTitleResolver(options: TitleResolverOptions): (query: TitleQuery) => string | undefined {
  const { cacheDir, decodeAll, budgetBytes } = options
  /** 每条日志查过一次的结论：`stamp` 是读它时的 `size:mtimeMs`，`at` 是记下它的时刻。 */
  const lookedAt = new Map<string, { readonly stamp: string; readonly at: number; readonly title: string | undefined }>()
  return (query) => {
    // 扫描已经把记录读出来了（`query.meta`）：直接用，不读第二遍。
    const cached = query.meta !== undefined ? query.meta.title : cacheDir === undefined ? undefined : readCachedTitle(cacheDir, query)
    if (cached !== undefined) return cached
    let newest: { path: string; version: number } | undefined
    for (const file of query.files) {
      if (newest === undefined || file.version > newest.version) newest = file
    }
    if (newest === undefined) return undefined
    let info: Stats
    try {
      info = statSync(newest.path)
    } catch {
      // 文件读不到（被删了、权限不对）：与 `readLogTitle()` 同一个标准，当它没有标题。
      return undefined
    }
    const stamp = `${info.size}:${info.mtimeMs}`
    const previous = lookedAt.get(newest.path)
    if (previous !== undefined && previous.stamp === stamp && trustable(info.mtimeMs, previous.at)) {
      return previous.title
    }
    const title = readLogTitle(newest.path, decodeAll, budgetBytes === undefined ? {} : { budgetBytes })
    // 挪到队尾（Map 的插入顺序就是淘汰顺序），再把最新的结论记进去。
    lookedAt.delete(newest.path)
    lookedAt.set(newest.path, { stamp, at: Date.now(), title })
    if (lookedAt.size > TITLE_MEMO_MAX) {
      const oldest = lookedAt.keys().next().value
      if (oldest !== undefined) lookedAt.delete(oldest)
    }
    return title
  }
}
