// 「认领」的判据：注册表里**登记** ≠ 会话有主。
//
// 宿主把每个工作区记录的 `sessionIds` 再过滤一遍才发给界面（`Workspace.sessionIds` 的取值）：
//
//   record.sessionIds.filter((id) => this.host.sessionIndexed(id))
//
// 索引里是库里读得到 header 的那些会话。会话的 cwd 不参与：目录改名 / 删掉、或者会话的目录与工作区的
// 主目录根本不同，都不影响归属。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import test from 'node:test'

import { accountedOwners } from '../../src/shared/accounting.ts'
import { canonicalDirIfExists } from '../../src/shared/canonical-path.ts'
import type { WorkspaceRegistryState } from '../../src/shared/types.ts'
import { workspaceTables } from '../fixtures/registry.ts'
import { sandboxDir } from '../fixtures/sandbox.ts'

/** 一份最小注册表：只要目录与 sessionIds 两样。 */
function registryOf(workspaces: Record<string, { path: string; sessionIds: string[] }>): WorkspaceRegistryState {
  return {
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      workspaceIds: Object.keys(workspaces),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: workspaceTables(
      Object.fromEntries(
        Object.entries(workspaces).map(([id, workspace]) => [
          id,
          { ...workspace, title: id, createdAt: 'x', updatedAt: 'x' },
        ]),
      ),
    ),
  }
}

test('认领：登记过、库里也有就算，不看会话的目录', () => {
  const registry = registryOf({ 'ws-1': { path: '/work/proj', sessionIds: ['session-a', 'session-moved', 'session-nocwd'] } })
  const sessions = [
    { id: 'session-a', cwd: '/work/proj' },
    { id: 'session-moved', cwd: '/somewhere/else' },
    { id: 'session-nocwd' },
  ]
  assert.deepEqual(
    [...accountedOwners(registry, sessions)],
    [
      ['session-a', 'ws-1'],
      ['session-moved', 'ws-1'],
      ['session-nocwd', 'ws-1'],
    ],
  )
})

test('认领：库里没有的登记项不进结果', () => {
  const registry = registryOf({ 'ws-1': { path: '/work/proj', sessionIds: ['session-unknown'] } })
  assert.deepEqual([...accountedOwners(registry, [])], [])
})

test('认领：没登记的不算有主，哪怕目录正好是某个工作区的主目录', () => {
  const registry = registryOf({ 'ws-1': { path: '/work/proj', sessionIds: [] } })
  assert.deepEqual([...accountedOwners(registry, [{ id: 'session-a' }])], [])
})

test('认领：两个工作区主目录相同时各认各的登记', () => {
  const registry = registryOf({
    'ws-1': { path: '/work/proj', sessionIds: ['session-a'] },
    'ws-2': { path: '/work/proj', sessionIds: ['session-b'] },
  })
  assert.deepEqual(
    [...accountedOwners(registry, [{ id: 'session-a' }, { id: 'session-b' }])],
    [
      ['session-a', 'ws-1'],
      ['session-b', 'ws-2'],
    ],
  )
})

test('认领：读不到注册表（null / undefined）时谁都没认领', () => {
  const sessions = [{ id: 'session-a' }]
  assert.equal(accountedOwners(null, sessions).size, 0)
  assert.equal(accountedOwners(undefined, sessions).size, 0)
})

test('canonicalDirIfExists：真实目录给规范拼写；删掉之后与空串一样返回 undefined', () => {
  const dir = sandboxDir('accounting-dir')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const canonical = canonicalDirIfExists(dir)
  assert.equal(typeof canonical, 'string')
  assert.equal(canonical, canonicalDirIfExists(canonical!), '规范拼写是幂等的')
  rmSync(dir, { recursive: true, force: true })
  assert.equal(canonicalDirIfExists(dir), undefined)
  assert.equal(canonicalDirIfExists(''), undefined)
})
