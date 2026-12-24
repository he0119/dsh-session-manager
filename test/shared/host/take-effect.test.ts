// 让宿主换归属的次序：宿主不许一条会话同时属于两个工作区，所以先摘后挂；挂不上要挂回原位。
import assert from 'node:assert/strict'
import test from 'node:test'

import { applyOnHost } from '../../../src/shared/host/take-effect.ts'
import type { HostRegistryPort, RegistryChange } from '../../../src/shared/types.ts'

/** 按 0.4 宿主的规则走的假宿主：已有归属的会话再挂到别处会抛错；`refuse` 里的会话挂不进目标。 */
function strictHost(members: Record<string, string[]>, refuse: readonly string[] = []): HostRegistryPort {
  return {
    refreshIndex: async () => {},
    ensureWorkspace: async () => 'ws-to',
    attachSession: async (workspaceId, sessionId, before) => {
      if (workspaceId === 'ws-to' && refuse.includes(sessionId)) throw new Error('磁盘写满了')
      for (const [ownerId, ids] of Object.entries(members)) {
        if (ownerId !== workspaceId && ids.includes(sessionId)) throw new Error(`${ownerId} already accounts it`)
      }
      const list = members[workspaceId]!
      list.splice(before === undefined ? list.length : list.indexOf(before), 0, sessionId)
    },
    detachSession: async (workspaceId, sessionId) => {
      members[workspaceId] = members[workspaceId]!.filter((id) => id !== sessionId)
    },
    members: async (workspaceId) => [...(members[workspaceId] ?? [])],
    removeWorkspace: async (workspaceId) => {
      delete members[workspaceId]
    },
  }
}

const change = (ids: string[], extra: Partial<RegistryChange> = {}): RegistryChange => ({
  targetId: 'ws-to',
  targetPath: '/to',
  targetTitle: 'to',
  createdTarget: false,
  added: ids,
  adoptedFromUnowned: [],
  movedFrom: [{ workspaceId: 'ws-from', path: '/from', sessionIds: ids }],
  removedSources: [],
  droppedStale: [],
  unchanged: false,
  ...extra,
})

test('换归属：先从源侧摘下再挂，源侧空了才删', async () => {
  const members: Record<string, string[]> = { 'ws-from': ['s-1', 's-2'], 'ws-to': ['s-0'] }
  const removed = [{ workspaceId: 'ws-from', path: '/from' }]
  await applyOnHost(strictHost(members), change(['s-1', 's-2'], { removedSources: removed }))
  assert.deepEqual(members, { 'ws-to': ['s-0', 's-1', 's-2'] })
})

test('换归属：挂到目标失败时挂回源侧原来的位置，后面的会话不动', async () => {
  const members: Record<string, string[]> = { 'ws-from': ['s-1', 's-2', 's-3'], 'ws-to': [] }
  await assert.rejects(applyOnHost(strictHost(members, ['s-2']), change(['s-1', 's-2', 's-3'])), /磁盘写满了/)
  assert.deepEqual(members, { 'ws-from': ['s-2', 's-3'], 'ws-to': ['s-1'] }, '没有一条会话丢掉归属')
})

test('换归属：目标里本来就有、源侧也登记着的，只摘源侧', async () => {
  const members: Record<string, string[]> = { 'ws-from': ['s-1'], 'ws-to': ['s-1'] }
  await applyOnHost(strictHost(members), change(['s-1'], { added: [] }))
  assert.deepEqual(members, { 'ws-from': [], 'ws-to': ['s-1'] })
})
