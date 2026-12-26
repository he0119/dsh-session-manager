// 同步设置的归一：配置里那一节（`SyncConfig`）到运行时认的那一份，以及映射表的拼写归一。
//
// @module dsh-session-manager/operations/sync/settings

import type { AutoConfig } from '../../config.ts'
import { encodeSegment } from '../../shared/paths.ts'
import { machineDirName } from './index.ts'
import { SYNC_ATTACHMENTS_DIR } from './attachments.ts'

/** 解析后的同步设置（配置里的原始形态见 tools.ts 的 `SyncConfig`）。 */
export interface SyncSettings {
  /** 远端资源根（WebDAV 集合）。 */
  url: string
  /** 这台机器的标识（也是它在远端占的那一格的目录名）。 */
  machineId: string
  /** 显式映射：远端 `cwd` → 这台机器上的目录。 */
  mapping: Record<string, string>
  /**
   * **不参与同步**的工作区目录（本机路径，含子目录，见 `normalizeExcludeWorkspaces()`）。
   *
   * 判据落在会话 header 的 `cwd` 上：落在这些目录里的会话这一趟既不上传、也不会被拉进来，也不跟着
   * 别处的删除走（见 `planSync()` 的 `SyncPlan.excluded`）。缺席 = 一条都不排除，行为与旧版一致。
   */
  excludeWorkspaces?: readonly string[]
  username?: string
  password?: string
  timeoutMs?: number
  /**
   * 自动那一档（关 / 只推 / 双向）。
   *
   * 拍平在 `src/config.ts` 的 `autoPushSection()` 一处，这里是它的解析形态；缺席 = 这个宿主没开
   * （`runAutoPush()` 据此直接报 `skip: 'disabled'`）。**开关与模式**都在这一份里，调度器因此不必自己
   * 去读配置。
   */
  autoPush?: AutoConfig
}

/** 映射表归一化结果。 */
export interface NormalizedMapping {
  mapping: Map<string, string>
  problems: string[]
}

/**
 * 归一化映射表。
 *
 * 归一化只做一件事：去掉结尾分隔符（`/a/b/` 与 `/a/b` 是同一个目录）。**不做**大小写折叠——
 * Windows 上大小写差异由使用者自己对齐，猜错了会把会话落到一个不是他要的目录里。
 * @param raw 配置里的映射表。
 * @returns 归一化后的映射与它的问题（空键、空值、归一化后重复）。
 */
export function normalizeMapping(raw: Record<string, string> | undefined): NormalizedMapping {
  const mapping = new Map<string, string>()
  const problems: string[] = []
  for (const [from, to] of Object.entries(raw ?? {})) {
    const key = String(from).trim().replace(/(.)\/+$/, '$1')
    const value = String(to).trim().replace(/(.)\/+$/, '$1')
    if (key === '') {
      problems.push('同步映射里有一条空的来源路径（远端 cwd）')
      continue
    }
    if (value === '') {
      problems.push(`同步映射 ${key} 的目标是空路径`)
      continue
    }
    if (mapping.has(key)) {
      problems.push(`同步映射里 ${key} 出现了两次（去掉结尾斜杠之后重名）`)
      continue
    }
    mapping.set(key, value)
  }
  return { mapping, problems }
}

/**
 * 这张表里的路径要不要按大小写不敏感比。
 *
 * 判据跟平台走：Windows 与 macOS 的文件系统默认不区分大小写（`E:\R9000X` 与 `e:\r9000x` 是同一个
 * 目录），Linux 区分。猜错的方向很要命——"我以为排除了、其实没排除"是静默泄漏，而另一种错法至少会在
 * 计划那一段露出一句"跳过 N 条"。
 * @param platform 平台标识（缺省 `process.platform`；测试注入）。
 * @returns 比路径时要不要折叠大小写。
 */
export function pathsCaseInsensitive(platform: string = process.platform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

/**
 * 归一个路径的写法：反斜杠折成正斜杠、去掉结尾的斜杠，但**留着**盘根那个斜杠。
 *
 * `C:\` 去掉结尾斜杠会变成 `C:`——那是"当前盘上的当前目录"，与 `C:/` 不是一回事；排除整个盘时它会一条
 * 都匹配不上（`C:/dev` 不以 `C:` 加斜杠开头之外的方式命中）。所以单独把"盘符后跟一个斜杠"这种最短根保住。
 * @param path 用户写的或宿主给的路径。
 * @returns 归一后的路径。
 */
function unifyPath(path: string): string {
  const unified = path.trim().replace(/\\/g, '/')
  const stripped = unified.replace(/(.)\/+$/, '$1')
  return /^[A-Za-z]:$/.test(stripped) ? `${stripped}/` : stripped
}

/**
 * 归一化「不同步的工作区」那张表。
 *
 * 三件事：去掉首尾空白、统一分隔符与结尾分隔符（`E:\R9000X\` 与 `E:/R9000X` 是同一个目录）、丢掉空项与
 * 重复项。**不**改写大小写——表里的值还是用户自己写的那一份，界面上看到的就是配置里存的；判断两项是不是
 * 同一个目录时按平台折叠大小写（`options.caseInsensitive`，缺省 `pathsCaseInsensitive()`）。
 *
 * 空项与重复项在这里**静默**吞掉而不报问题：界面上"加一行、还没填"是正常操作，把它变成一条 `problems`
 * 会让整份计划 `ok: false`（那时按钮就该拦下来了），为了一个正在编辑中的空行不值得。
 * @param raw 配置里的那一项（可能缺席、可能有空行）。
 * @param options.caseInsensitive 去重时折叠大小写（缺省按平台；调用方已知道平台时应显式传入，别让同一次
 *   计划里的去重与路径比较用两套判据）。
 * @returns 归一化后的目录表（保持书写顺序）。
 */
export function normalizeExcludeWorkspaces(
  raw: readonly unknown[] | undefined,
  options: { caseInsensitive?: boolean } = {},
): string[] {
  const fold = options.caseInsensitive ?? pathsCaseInsensitive()
  const roots: string[] = []
  const seen = new Set<string>()
  for (const item of raw ?? []) {
    const root = unifyPath(String(item))
    if (root === '') continue
    const key = fold ? root.toLowerCase() : root
    if (seen.has(key)) continue
    seen.add(key)
    roots.push(root)
  }
  return roots
}

/**
 * `dir` 落在 `roots` 里某一条之下吗（含那一条本身）。
 *
 * 按**路径段**比而不是按字符串前缀：`E:/R9000X-backup` 与 `E:/R9000X2` 不是 `E:/R9000X` 的子目录，
 * 前缀匹配会把它们一起排掉。比较用的是归一分隔符之后的字符串，大小写按 `options.caseInsensitive`。
 * @param dir 会话的 `cwd`（或拉取时的目标目录）。
 * @param roots 归一化后的排除目录（`normalizeExcludeWorkspaces()` 的结果）。
 * @param options.caseInsensitive 比路径时折叠大小写（缺省按平台，见 `pathsCaseInsensitive()`）。
 * @returns 落在里面就是 true。
 */
export function isInExcludedWorkspace(
  dir: string,
  roots: readonly string[],
  options: { caseInsensitive?: boolean } = {},
): boolean {
  if (roots.length === 0 || dir === '') return false
  const fold = options.caseInsensitive ?? pathsCaseInsensitive()
  const key = (path: string): string => {
    const unified = unifyPath(path)
    return fold ? unified.toLowerCase() : unified
  }
  const target = key(dir)
  if (target === '') return false
  return roots.some((root) => {
    const base = key(root)
    if (base === '') return false
    return target === base || target.startsWith(base.endsWith('/') ? base : `${base}/`)
  })
}

/**
 * 这台机器的格子名有没有撞上共享对象库那个保留名。
 *
 * `attachments` 这个名字被共享对象库占了（`SYNC_ATTACHMENTS_DIR`，与机器格同级），而列机器格时只按
 * 目录名筛。一台真的叫 `attachments` 的机器，它那一格会被**所有别的机器**跳过：索引读不到、一条会话都
 * 同步不出去，而它自己那一侧一切正常。静默失败比报错难查得多，所以这里明说一句。
 *
 * 为什么不换个撞不上的名字：机器格名是 `encodeSegment(machineId)` 的结果，字母数字加 `._-~`，任何合法
 * 段名都可能被某台机器的标识算出来，没有"不可能撞上"的保留名可选。改名会掀掉远端已有的布局。
 *
 * @param machineId 配置里的机器标识（缺省主机名）。
 * @returns 撞上了就是一句给人看的问题说明；没撞上 `undefined`。
 */
export function reservedMachineIdProblem(machineId: string): string | undefined {
  if (machineDirName(machineId) !== SYNC_ATTACHMENTS_DIR) return undefined
  return `机器标识不能叫 ${SYNC_ATTACHMENTS_DIR}：这个名字留给远端共享的附件对象库了（改 sync.machineId）`
}
