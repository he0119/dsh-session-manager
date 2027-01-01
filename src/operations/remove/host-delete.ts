// src/operations/remove/host-delete.ts — 把几族会话交给宿主的官方接口删除，并保证每一族先进备份。
//
// 删除本身由宿主做（`ctx.workspaceRegistry.deleteSession()`）：它会停下会话、拿写锁、清工作区归属、归档与
// 置顶，再通知其他插件清理定时任务、机器人绑定这类关联数据。官方删除没有备份，所以备份放在它的检查步骤
// （`precondition`）里：那时会话已经停下、写锁也拿到了，复制出来的就是最后的样子；备份失败就不放行。
//
// 检查步骤不会告诉我们宿主打算删哪些会话，因此要自己按同一规则再核对一遍：多出预览里没有的后代时不放行，
// 否则那几条会在没有备份、用户也没看到的情况下被删掉。
//
// 界面的删除与同步的「别处删过，这里跟着删」共用这一份。
import { existsSync } from 'node:fs'

import { followsOnDeletion } from '../../shared/family.ts'
import { openDeletionBackup } from '../../shared/journal.ts'
import { collectSessionFamily } from '../../shared/session-family.ts'
import type { ProgressReporter, SessionDeletionPort } from '../../shared/types.ts'

/** 没有官方删除接口时给用户的那句话（预览与执行共用）。 */
export const DELETION_UNAVAILABLE = '这个宿主删不了会话：需要在网页端运行，并且会话存储支持删除'

/** 要删的一条会话。 */
export interface DeletionMember {
  id: string
  dir: string
  title?: string
}

/** 删除要用的路径与宿主接口。 */
export interface HostDeletionDeps {
  sessionsRoot: string
  registryPath: string
  backupRoot: string
  sessionDeletion?: () => SessionDeletionPort | undefined
}

/** 一次删除的结果。 */
export interface HostDeletionResult {
  /** 真的删掉的会话 id。 */
  deletedIds: string[]
  /** 没删成的那几族与原因，一族一句。 */
  problems: string[]
  /** 备份目录；一条都没删成时缺席（没有留下备份）。 */
  backupDir?: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把宿主的拒绝换成用户能照着做的话；认不出的保留原话。 */
function describeHostError(error: unknown): string {
  const kind = error instanceof Error ? error.constructor.name : ''
  switch (kind) {
    case 'WorkspaceUnknownSessionError':
      return '宿主的会话库里已经没有它了'
    case 'WorkspaceSessionDeleteOriginError':
      return '它是子智能体，父会话还在，要删就删父会话'
    case 'WorkspaceSessionDeleteUnsupportedError':
      return DELETION_UNAVAILABLE
    case 'WorkspaceSessionReleaseTimeoutError':
      return '会话没能及时停下来，等它停下后再试一次'
    case 'SessionAlreadyOwnedError':
      return '会话正被占用（可能开着另一个 DSH），关掉那一边再试'
    default:
      return messageOf(error)
  }
}

/**
 * 逐族删除：每族都先备份，再放行官方删除。一族失败不影响其余。
 *
 * @param deps 路径与宿主的删除接口。
 * @param groups 每组第一条是交给宿主的那条，其余是会被一起删掉的后代（见 `deletionGroups()`）。
 * @param options.onProgress 进度：`backup` 与 `remove`，分母都是这次要删的总条数。
 */
export async function deleteOnHost(
  deps: HostDeletionDeps,
  groups: ReadonlyArray<readonly DeletionMember[]>,
  options: { now?: Date; onProgress?: ProgressReporter } = {},
): Promise<HostDeletionResult> {
  const port = deps.sessionDeletion?.()
  if (port === undefined) return { deletedIds: [], problems: [DELETION_UNAVAILABLE] }

  const backup = openDeletionBackup({
    backupRoot: deps.backupRoot,
    sessionsRoot: deps.sessionsRoot,
    registryPath: deps.registryPath,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const total = groups.reduce((sum, group) => sum + group.length, 0)
  const report = (phase: 'backup' | 'remove', done: number, member: DeletionMember): void => {
    options.onProgress?.({ phase, total, done, id: member.id, label: member.title ?? member.id })
  }
  const deletedIds: string[] = []
  const problems: string[] = []
  let offset = 0

  for (const group of groups) {
    const root = group[0]
    if (root === undefined) continue
    const start = offset
    offset += group.length
    const name = root.title === undefined ? root.id : `${root.title}（${root.id}）`
    const ids = new Set(group.map((member) => member.id))
    let refusal: string | undefined
    let backedUp = false

    const precondition = async (): Promise<boolean> => {
      try {
        const stored = await port.listStored()
        const family = collectSessionFamily(stored, [{ id: root.id }], (session) => session, followsOnDeletion)
        const extra = family.filter(({ session }) => !ids.has(session.id))
        if (extra.length > 0) {
          refusal = `预览之后又多出 ${extra.length} 条跟着它的会话，请重新预览再删`
          return false
        }
        let index = start
        await backup.add(group, (member) => report('backup', index++, member))
        backedUp = true
      } catch (error) {
        refusal = `删除前的备份没做成：${messageOf(error)}`
        return false
      }
      group.forEach((member, index) => report('remove', start + index, member))
      return true
    }

    try {
      const removed = await port.deleteSession(root.id, precondition)
      if (removed.length === 0) problems.push(`${name} 没有删除：${refusal ?? '宿主没有执行删除'}`)
    } catch (error) {
      problems.push(`${name} 没有全部删除：${describeHostError(error)}`)
    }
    if (!backedUp) continue
    // 宿主可能删到一半失败：以磁盘为准，还在的不算删掉，也不留在备份里（否则恢复会拿旧的一份盖掉它）。
    const kept = group.filter((member) => existsSync(member.dir)).map((member) => member.id)
    deletedIds.push(...group.filter((member) => !kept.includes(member.id)).map((member) => member.id))
    try {
      await backup.discard(kept)
    } catch (error) {
      problems.push(`${name} 的多余备份没清理掉：${messageOf(error)}`)
    }
  }

  return { deletedIds, problems, ...(backup.entries().length === 0 ? {} : { backupDir: backup.dir }) }
}
