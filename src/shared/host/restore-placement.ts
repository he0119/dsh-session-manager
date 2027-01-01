// src/shared/host/restore-placement.ts — 恢复删掉的会话之后，把它的工作区归属、归档与置顶补回去。
//
// 官方删除会把这三样一起清掉，所以只搬回会话目录不够。依据是删除备份里的注册表快照，但**不整份写回**：
// 那会抹掉删除之后的其它改动。这里只补这几条会话缺的那部分，而且都交给宿主自己改，侧边栏马上跟着变。
//
// 旧版插件留下的删除备份当时没有清注册表，归属多半还在，这里就只补真正缺的。
import { existsSync, readFileSync } from 'node:fs'

import type { BackupManifest } from '../journal.ts'
import { missingMemberships, readRegistry, upgradeRegistry, type MissingMembership } from '../registry.ts'
import type { HostRegistryPort } from '../types.ts'
import type { RegistryOps } from './ports.ts'

/** 要补回去的那些；三样都空 = 注册表里什么都不缺。 */
export interface PlacementPlan {
  /** 按执行顺序排好：同一工作区里从后往前挂，`before` 是它原来后面那条。 */
  memberships: Array<MissingMembership & { before?: string; workspaceExists: boolean }>
  archived: string[]
  /** 按执行顺序排好：宿主每次置顶都排到最前，所以从后往前来。 */
  pinned: string[]
}

/** 补归属要用的宿主接口。 */
export interface PlacementDeps {
  hostRegistry?: () => HostRegistryPort | undefined
  registryOps?: () => RegistryOps | undefined
}

/**
 * 对照备份里的注册表快照，算出这几条会话缺什么。
 * @param manifest 删除备份的清单。
 * @returns 要补的那些；快照不在时三样都空。
 * @throws 快照或现在的注册表读不出来时抛错。
 */
export function planPlacement(manifest: BackupManifest): PlacementPlan {
  if (!existsSync(manifest.registryBackup)) return { memberships: [], archived: [], pinned: [] }
  const current = readRegistry(manifest.registryPath)
  const snapshot = upgradeRegistry(JSON.parse(readFileSync(manifest.registryBackup, 'utf8')), current)
  const ids = new Set(manifest.sessions.map((session) => session.id))

  const missing = missingMemberships(snapshot, current).filter((item) => ids.has(item.sessionId))
  const back = new Set(missing.map((item) => item.sessionId))
  const memberships = missing.reverse().map((item) => {
    const order = snapshot.tables.workspaces[item.workspaceId]?.sessionIds ?? []
    const present = new Set(current.tables.workspaces[item.workspaceId]?.sessionIds ?? [])
    const before = order
      .slice(order.indexOf(item.sessionId) + 1)
      .find((id) => present.has(id) || back.has(id))
    const workspaceExists = current.tables.workspaces[item.workspaceId] !== undefined
    return { ...item, workspaceExists, ...(before === undefined ? {} : { before }) }
  })

  const archivedNow = new Set(current.global.archivedSessionIds ?? [])
  const pinnedNow = new Set(current.global.pinnedSessionIds ?? [])
  return {
    memberships,
    archived: (snapshot.global.archivedSessionIds ?? []).filter((id) => ids.has(id) && !archivedNow.has(id)),
    pinned: (snapshot.global.pinnedSessionIds ?? [])
      .filter((id) => ids.has(id) && !pinnedNow.has(id) && !archivedNow.has(id))
      .reverse(),
  }
}

/** 预览里的动作清单：一条一行。 */
export function describePlacement(plan: PlacementPlan): string[] {
  return [
    ...plan.memberships.map((item) => `reattach to workspace: ${item.sessionId} -> ${item.title}`),
    ...plan.archived.map((id) => `archive again: ${id}`),
    ...plan.pinned.map((id) => `pin again: ${id}`),
  ]
}

/**
 * 请宿主认下搬回来的会话，并补上归属、归档与置顶。
 *
 * 会话内容这时已经恢复了，所以单条失败只收进返回值，不抛错。
 * @returns 没补成的那几条，一条一句；空数组 = 全部补回。
 */
export async function applyPlacement(plan: PlacementPlan, deps: PlacementDeps): Promise<string[]> {
  const needed = plan.memberships.length + plan.archived.length + plan.pinned.length
  const registry = deps.hostRegistry?.()
  if (registry === undefined) {
    return needed === 0 ? [] : ['会话内容已恢复，但这个宿主没有工作区服务：所属工作区、归档与置顶没有恢复']
  }
  const problems: string[] = []
  const attempt = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      problems.push(`${what}没有恢复：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 先让宿主按磁盘重看一眼：刚搬回来的会话不在它的索引里时，挂上去也会被剔掉。
  await attempt('侧边栏里的会话列表', () => registry.refreshIndex())
  for (const item of plan.memberships) {
    await attempt(`${item.sessionId} 所属的工作区「${item.title}」`, async () => {
      // 原来的工作区可能已经删了：按目录找一个，没有就新建。
      const target = item.workspaceExists
        ? item.workspaceId
        : await registry.ensureWorkspace(item.path, item.title)
      const siblings = await registry.members(target)
      const before = item.before !== undefined && siblings.includes(item.before) ? item.before : undefined
      await registry.attachSession(target, item.sessionId, before)
    })
  }
  const ops = deps.registryOps?.()
  for (const id of plan.archived) {
    await attempt(`${id} 的归档状态`, async () => {
      if (ops === undefined) throw new Error('这个宿主没有归档能力')
      await ops.archive(id)
    })
  }
  for (const id of plan.pinned) {
    await attempt(`${id} 的置顶`, async () => {
      if (ops === undefined) throw new Error('这个宿主没有置顶能力')
      await ops.pin(id)
    })
  }
  return problems
}
