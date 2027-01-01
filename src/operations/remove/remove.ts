// src/operations/remove/remove.ts — 删除会话的宿主侧编排：预览 / 执行 / （恢复走 journal 的回滚）。
//
// 删除本身交给宿主的官方接口（见 host-delete.ts）：它会先停下会话再删，并清掉工作区归属、归档、置顶、
// 定时任务这些关联数据。官方删除没有备份，所以这里仍然「先备份，再删」，恢复走「恢复」那条路
// （`journal.rollback()` 搬回会话目录，`host/restore-placement.ts` 补回归属、归档与置顶）。
//
// 定时任务、机器人绑定这类由别的插件管的数据恢复不了，界面在确认之前就说清楚。
//
// 与迁移共用同一套预览/确认标准：`plan` 只读、`apply` 才写入磁盘，且计划里 `ok` 不为 true 就拒绝执行。
//
// **子智能体与侧边对话跟着父会话走**：点名一条会话，它的全部后代（沿 header 的 `parentSession` 找下去）
// 一起删，与宿主的删除范围一致；分叉出来的会话是独立会话，不跟着走。单独点名子智能体会被拒绝，父会话
// 已经不在库里的除外。
import { existsSync, readdirSync, rmdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import { scanAllAsync, type DiscoveredSession } from '../../shared/library/discovery.ts'
import type { ProjectionCacheReader } from '../../shared/library/projection-cache.ts'
import { deletionFamilyOf, deletionGroups, loneSubagents } from '../../shared/family.ts'
import { readManifest } from '../../shared/journal.ts'
import type { TitleQuery } from '../../shared/log/session-title.ts'
import type { RemoteRemoval } from '../sync/sync.ts'
import type { DecodeAll, ProgressReporter, SessionDeletionPort, SessionLogFile } from '../../shared/types.ts'
import { DELETION_UNAVAILABLE, deleteOnHost } from './host-delete.ts'

/** 删除用到的路径、解码器与探测口（与 `MigrateDeps` 同形，本模块同样不认识 tools.ts）。 */
export interface RemoveDeps {
  sessionsRoot: string
  registryPath: string
  backupRoot: string
  decodeAll: DecodeAll
  /** 读会话名称（可选，界面按标题认人）。 */
  resolveTitle?: (query: TitleQuery) => string | undefined
  /**
   * 扫库时每条会话读一次的投影记录（可选，见 projection-cache.ts）。
   *
   * 给了它，标题就从扫描那一趟已经读到的记录里取——同一个文件不会每条会话读两遍（界面那侧注入
   * 的是进程里共用的一份，记录解析过一遍就不再解析）。
   */
  projection?: ProjectionCacheReader
  /** 宿主的官方删除接口（见 `ports.ts` 的 `sessionDeletionPort()`）；缺席 = 这个宿主删不了会话。 */
  sessionDeletion?: () => SessionDeletionPort | undefined
  /**
   * 宿主报告"内存里活着"的会话 id（可选，见 `src/index.ts` 的 `liveSessionIds`）。
   *
   * 只用来在预览里提醒：宿主会先停下它们再删，正在进行的回复会中断。缺席 = 判断不了，预览不提。
   */
  liveSessionIds?: () => ReadonlySet<string>
  /** 注入时间，便于测试。 */
  now?: Date
  /**
   * 删远端那一步（可选，由宿主按"配没配同步"注入，见 `src/operations/sync/sync.ts` 的 `removeRemoteCopies()`）。
   *
   * 给了它、请求又要求同时删远端时，删除会在删完本机之后清自己那一格里的包、留下一条删除记录；
   * 本机那份该不该留由用户勾，这里只负责"勾了就真的删干净"。缺席 = 这个宿主删不了远端
   * （没配同步，或那条同步服务还没到）。
   */
  remoteRemove?: (ids: readonly string[]) => Promise<RemoteRemoval>
}

/** 一次删除（或预览）的请求。 */
export interface RemoveRequest {
  /** 要删的会话 id（非空）。 */
  sessionIds: readonly string[]
  /**
   * 同时删远端（缺省 false）：删完本机之后，把这台机器那一格里的包删掉、留下一条删除记录。
   *
   * 不删远端会怎样：下一次同步把这条会话当"远端有、本机没有"重新拉回来（见 `src/operations/sync/sync.ts` 的
   * `tombstonesOf()`）。别的机器上的那份由它们各自在下次同步时跟着删。
   */
  alsoRemote?: boolean
}

/** 预览里的一条会话。 */
export interface RemoveEntry {
  id: string
  title?: string
  createdAt: number
  /** 会话目录（会被整个删掉）。 */
  dir: string
  files: SessionLogFile[]
  bytes: number
  /** 还开着：删除时宿主会先停下它，正在进行的工作会中断。 */
  live: boolean
  /** 日志 header 里的 `origin`（子智能体写 `subagent`、侧边对话写 `side`）。 */
  origin?: string
  /**
   * 这条是**级联**带进来的：`via` 是用户点名、把它牵进来的那条祖先会话。
   *
   * 点名的那几条自己没有这个字段——哪怕它同时又是别人的后代（"点名"比"顺带"更该被说出来）。
   */
  via?: { id: string; title?: string }
}

/** 删除计划：界面看到的预览结果就是执行时会做的事。 */
export interface RemovalPlan {
  ok: boolean
  problems: string[]
  entries: RemoveEntry[]
  files: number
  bytes: number
  /** 级联带进来的条数（点名之外、跟着父会话一起删的子智能体与侧边对话）。 */
  cascaded: number
  /** 一次次官方删除：每组第一条交给宿主，其余是会被它一起删掉的后代。 */
  groups: string[][]
  /** 备份会落在哪（执行时是真实目录；预览时是按当前时间算出来的那一个）。 */
  backupRoot: string
}

/** 执行结果。 */
export interface RemovalRun {
  /** 是否真的删了至少一条（dry-run、计划不 ok、宿主一条都没删成都是 false）。 */
  applied: boolean
  plan: RemovalPlan
  /** 删除后独立复核发现的问题（空数组 = 通过）。 */
  problems: string[]
  verified: boolean
  backupDir?: string
  /** 真的删掉的会话 id：有几族没删成时比计划里少。 */
  deletedIds: string[]
  dirsRemoved: number
  /** 被顺手清掉的空项目目录。 */
  removedProjectDirs: string[]
  /** 删远端那一步的结论（没勾、或这个宿主删不了远端时缺席）。 */
  remote?: RemoteRemoval
}

/*
 * 问题里怎么称呼一条会话：**就用 id**。别在它前面再写一个 "session"——会话 id 本身就长成
 * `session-…`，拼出"session session-a2b1…"读起来像两个词；也别换成标题，标题在下面那张清单里，
 * 而这里要的是"哪一条"（id 能直接拿去筛）。句末不再补一长串建议：清单逐条重复同一句话只会把
 * 真正的原因埋掉。
 */

/** 把发现出来的会话按 id 建索引。 */
function indexById(sessions: readonly DiscoveredSession[]): Map<string, DiscoveredSession> {
  const byId = new Map<string, DiscoveredSession>()
  for (const session of sessions) byId.set(session.id, session)
  return byId
}

/**
 * 算出"删这些会话会发生什么"，不写任何字节。
 *
 * 请求里的每条会话都会先把**整族**（它自己 + 子智能体与侧边对话后代）展开进计划，见 `deletionFamilyOf()`。
 *
 * @param deps 路径与探测口。
 * @param request 要删的会话 id。
 * @param options.onProgress 发现阶段的进度（`scan`：扫整库找这些会话与它们的后代）。
 * @returns 计划；`problems` 非空时 `ok` 为 false，执行阶段会拒绝。
 */
export async function planRemoval(
  deps: RemoveDeps,
  request: RemoveRequest,
  options: { onProgress?: ProgressReporter } = {},
): Promise<RemovalPlan> {
  const problems: string[] = []
  const ids = [...new Set((request.sessionIds ?? []).map((id) => String(id)))]
  if (ids.length === 0) problems.push('缺少要删除的会话（sessionIds）')
  if (deps.sessionDeletion?.() === undefined) problems.push(DELETION_UNAVAILABLE)

  const live = deps.liveSessionIds?.() ?? new Set<string>()
  let discovered: DiscoveredSession[] = []
  try {
    discovered = await scanAllAsync(deps.sessionsRoot, deps.decodeAll, {
      ...(deps.resolveTitle === undefined ? {} : { resolveTitle: deps.resolveTitle }),
      ...(deps.projection === undefined ? {} : { projection: deps.projection }),
      ...(options.onProgress === undefined
        ? {}
        : { onProgress: (done: number, total: number) => options.onProgress?.({ phase: 'scan', done, total }) }),
    })
  } catch (error) {
    problems.push(`扫描会话库失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const byId = indexById(discovered)
  const named = new Set(ids)

  // 点名但不在库里的：照旧逐条报，不静默跳过（那些 id 也就展开不出什么后代来）。
  let roots: DiscoveredSession[] = []
  for (const id of ids) {
    const session = byId.get(id)
    if (session === undefined) problems.push(`${id} 不在库里：可能已经删掉了。`)
    else if (!roots.some((root) => root.id === id)) roots.push(session)
  }

  // 单独点名一条子智能体（父会话还在库里、又不会被这次操作带上）：拒掉，并告诉用户该点名谁。子智能体
  // 跟着父会话走，只删它会把父会话日志里那条 catalog 留成"指着一条不存在的会话"（见 family.ts）。
  //
  // 判据是"父会话在不在**这次展开出来**的集合里"，而不是"有没有同时点名"：坏数据里的环（A 的父是 B、
  // B 的父是 A）从任一条展开都会把另一条带进来，那不算拆族。所以这里迭代到不动点——每轮至少确定一条
  // 要拒的，最多点几条就几轮。
  const refused = new Map<string, string>()
  for (;;) {
    const planned = new Set(deletionFamilyOf(discovered, roots).map(({ session }) => session.id))
    const lone = loneSubagents(discovered, named).filter((item) => !refused.has(item.id) && !planned.has(item.parentId))
    if (lone.length === 0) break
    for (const item of lone) refused.set(item.id, item.parentId)
    roots = roots.filter((root) => !refused.has(root.id))
  }
  for (const id of ids) {
    const parentId = refused.get(id)
    if (parentId === undefined) continue
    const parent = byId.get(parentId)
    const owner = parent?.title === undefined ? parentId : `${parent.title}（${parentId}）`
    problems.push(`${id} 是子智能体，跟着父会话走：请改点名它的父会话 ${owner}。`)
  }

  const entries: RemoveEntry[] = []
  for (const { session, root } of deletionFamilyOf(discovered, roots)) {
    const id = session.id
    // 点名的那些不说"跟着谁"——那是用户自己的选择；只有级联带进来的才说明出处。
    const via = named.has(id)
      ? undefined
      : { id: root.id, ...(root.title === undefined ? {} : { title: root.title }) }
    const owner = via === undefined ? '' : `（跟着 ${via.title ?? via.id} 一起删）`
    if (!existsSync(session.dir)) {
      problems.push(`${id} 的目录已经不在了：${session.dir}${owner}`)
      continue
    }
    entries.push({
      id: session.id,
      ...(session.title === undefined ? {} : { title: session.title }),
      createdAt: session.createdAt,
      dir: session.dir,
      files: session.files,
      bytes: session.files.reduce((sum, file) => sum + file.bytes, 0),
      live: live.has(id),
      ...(session.header.origin === undefined ? {} : { origin: session.header.origin }),
      ...(via === undefined ? {} : { via }),
    })
  }

  const files = entries.reduce((sum, entry) => sum + entry.files.length, 0)
  const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
  const cascaded = entries.filter((entry) => entry.via !== undefined).length
  if (entries.length === 0 && problems.length === 0) problems.push('没有可删除的会话')
  const groups = deletionGroups(discovered, roots).map((group) => group.map((session) => session.id))
  return { ok: problems.length === 0, problems, entries, groups, files, bytes, cascaded, backupRoot: deps.backupRoot }
}

/**
 * 执行（或只做 dry-run）删除。
 *
 * `apply: false` 时只返回预览，一个字节都不写——界面上的「预览删除」与「确认删除」走的是同一个
 * 计划函数，因此不存在"预览一套、实做另一套"。
 *
 * @param deps 路径与探测口。
 * @param request 要删的会话 id。
 * @param options.apply 是否真的写入磁盘。
 * @param options.onProgress 全程进度：`scan`（重算一遍计划）、`backup` 与 `remove`（逐族先备份再删）、
 *   `verify`（复核删掉了、备份里那份还在）。
 * @returns 执行结果；计划不 ok 时 `applied` 为 false 且原样带回 `problems`。
 */
export async function runRemoval(
  deps: RemoveDeps,
  request: RemoveRequest,
  options: { apply: boolean; onProgress?: ProgressReporter },
): Promise<RemovalRun> {
  const onProgress = options.onProgress
  const plan = await planRemoval(deps, request, { ...(onProgress === undefined ? {} : { onProgress }) })
  const empty = { plan, problems: plan.problems, verified: false, deletedIds: [], dirsRemoved: 0, removedProjectDirs: [] }
  /*
   * 计划不 ok 时只带回计划本身：原因在 `plan.problems` 里逐条摆，界面那块清单原样列出来。
   * 这里不写字——"这次一条都没删"那句由界面按 `applied` 拼（见客户端 `deleteResult.ts`）。
   */
  if (!plan.ok) return { applied: false, ...empty }
  if (!options.apply) return { applied: false, ...empty, problems: [] }

  // 1) 逐族交给宿主删，每族先进备份（见 host-delete.ts）。
  const byEntry = new Map(plan.entries.map((entry) => [entry.id, entry]))
  const groups = plan.groups.map((group) =>
    group.flatMap((id) => {
      const entry = byEntry.get(id)
      if (entry === undefined) return []
      return [{ id, dir: entry.dir, ...(entry.title === undefined ? {} : { title: entry.title }) }]
    }),
  )
  const removal = await deleteOnHost(deps, groups, {
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(onProgress === undefined ? {} : { onProgress }),
  })
  if (removal.deletedIds.length === 0) return { applied: false, ...empty, problems: removal.problems }
  const deleted = new Set(removal.deletedIds)
  const gone = plan.entries.filter((entry) => deleted.has(entry.id))

  // 2) 顺手清掉空掉的项目目录（迁移那条路也这么做）。只删**确认为空**的目录：同一项目目录下
  //    还有别的会话时它不为空，自然跳过。
  const projectDirs = [...new Set(gone.map((entry) => dirname(entry.dir)))]
  const removedProjectDirs: string[] = []
  for (const projectDir of projectDirs) {
    if (!existsSync(projectDir)) continue
    try {
      if (!statSync(projectDir).isDirectory()) continue
      if (readdirSync(projectDir).length > 0) continue
    } catch {
      continue
    }
    rmdirSync(projectDir)
    removedProjectDirs.push(projectDir)
  }

  /*
   * 3) 同时删远端（勾了、且宿主给了这条口子）：删掉自己那一格里的包，并留下一条删除记录。
   *
   * 远端那份**没有备份**——它只是这台机器推上去的副本，别的机器上可能还留着（它们下次同步会跟着删）。
   * 失败不拦本地删除（本机已经删了、也备份了），但问题清单里要写清后果：删除记录没留下时，
   * 下一次同步会把这条会话当"远端有、本机没有"重新拉回来。
   */
  const remote =
    request.alsoRemote === true && deps.remoteRemove !== undefined
      ? await deps.remoteRemove(removal.deletedIds)
      : undefined

  // 4) 独立复核：删掉的东西真的不在了、备份里那份真的在。
  const problems: string[] = []
  const backedUp = removal.backupDir === undefined ? [] : readManifest(removal.backupDir).manifest.sessions
  for (const [index, entry] of gone.entries()) {
    onProgress?.({
      phase: 'verify',
      total: gone.length,
      done: index,
      id: entry.id,
      label: entry.title ?? entry.id,
    })
    if (existsSync(entry.dir)) problems.push(`${entry.id}：目录还在 ${entry.dir}`)
    const backed = backedUp.find((s) => s.id === entry.id)
    if (backed === undefined || !existsSync(backed.targetDir)) {
      problems.push(`${entry.id}：备份里没有这一份（${backed?.targetDir ?? removal.backupDir ?? deps.backupRoot}）`)
    }
  }
  /*
   * 复核只看**本机删得干不干净**：远端那一步失败不该被念成"删除后的复核未通过"（那是另一件事，而且
   * 本机这份确实删干净了）；有几族宿主没删成也一样，它们还好好地在库里。两者的原话都进问题清单。
   */
  const verified = problems.length === 0
  problems.push(...removal.problems)
  if (remote !== undefined) problems.push(...remote.problems)
  return {
    applied: true,
    plan,
    problems,
    verified,
    ...(removal.backupDir === undefined ? {} : { backupDir: removal.backupDir }),
    deletedIds: removal.deletedIds,
    dirsRemoved: gone.length,
    removedProjectDirs,
    ...(remote === undefined ? {} : { remote }),
  }
}
