// src/shared/accounting.ts — 「这条会话被哪个工作区认领」的唯一一份判据（宿主 `Workspace.sessionIds` 的标准）。
//
// 注册表里**登记**了不等于**认领**：宿主把记录里的 `sessionIds` 再过滤一遍才发给界面——
//
//   record.sessionIds.filter((id) => this.host.sessionIndexed(id))
//
// 而那张索引是启动时按会话库里读得到的 header 建的。所以会话被删掉之后，那条登记可以还留在注册表里，
// 却已经不算任何工作区的成员。读原始 `sessionIds`（登记就算有主）会让界面上报的成员数与侧边栏那一组
// 对不上；两边的账要对上，只能读宿主最终用的那个判据：**登记 且 库里真有这条会话**。
//
// 会话的 `cwd` **不参与**判断：工作区可以有好几个目录、好几个工作区可以有同一个主目录，会话目录被
// 改名或删掉之后它也照旧是原来那个工作区的成员。
//
// 与 visibility.ts 的分工：这里只答"有没有主"，「侧边栏会不会显示」是那边的事（`hiddenReason()`）；
// 两者合取才是「未分组」（`isUngrouped()`）。
import type { WorkspaceRegistryState } from './types.ts'

/** 判成员资格只用得上 id：它在不在库里。 */
export interface AccountableSession {
  readonly id: string
}

/**
 * 会话 id → 认领它的工作区 id（不在表里 = 谁都没认领，「未分组」那一组里就有它）。
 *
 * @param registry 注册表；读不到（`null`）时没有任何会话被认领。
 * @param sessions 库里扫出来的会话。**没扫到的登记项不进结果**：那正是宿主不认的悬空登记。
 * @returns 每个被认领的会话对应的那个工作区 id；同一个 id 只会有一个（注册表不变式：一条会话只能属于
 *   一个工作区，见 registry.ts）。
 */
export function accountedOwners(
  registry: WorkspaceRegistryState | null | undefined,
  sessions: readonly AccountableSession[],
): Map<string, string> {
  const known = new Set(sessions.map((session) => session.id))
  const owners = new Map<string, string>()
  for (const [workspaceId, record] of Object.entries(registry?.tables?.workspaces ?? {})) {
    for (const id of record.sessionIds) if (known.has(id)) owners.set(id, workspaceId)
  }
  return owners
}
