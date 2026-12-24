import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  mainDirectoryOf,
  missingMemberships,
  readRegistry,
  reHome,
  upgradeRegistry,
  validateRegistry,
  verifyRegistryChange,
} from '../../src/shared/registry.ts'
import type { WorkspaceRegistryState } from '../../src/shared/types.ts'
import { environmentOf, workspaceTables } from '../fixtures/registry.ts'

/** 一份满足全部启动不变式的最小注册表。 */
function makeRegistry(): WorkspaceRegistryState {
  return {
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      workspaceIds: ['ws-downloads', 'ws-temp'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: workspaceTables({
      'ws-downloads': {
        path: 'C:\\Users\\me\\Downloads',
        title: 'Downloads',
        sessionIds: ['session-a', 'session-b'],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      'ws-temp': {
        path: 'C:\\Users\\me\\Work\\temp',
        title: 'temp',
        sessionIds: ['session-live'],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }),
  }
}

const NOW = '2026-09-27T00:00:00.000Z'

test('validateRegistry：合法注册表通过', () => {
  const r = validateRegistry(makeRegistry())
  assert.equal(r.ok, true, r.problems.join('; '))
})

test('validateRegistry：能逐类抓出启动会报错的问题', () => {
  const shared = makeRegistry()
  shared.tables.workspaces['ws-temp']!.defaultEnvironmentId = environmentOf('ws-downloads')
  assert.match(validateRegistry(shared).problems.join(';'), /named by both/)

  const missing = makeRegistry()
  delete missing.tables.environments[environmentOf('ws-temp')]
  assert.match(validateRegistry(missing).problems.join(';'), /missing environment/)

  const empty = makeRegistry()
  empty.tables.environments[environmentOf('ws-temp')]!.resources = []
  assert.match(validateRegistry(empty).problems.join(';'), /no valid directory list/)

  const old = makeRegistry()
  old.unit!.version = 2
  assert.match(validateRegistry(old).problems.join(';'), /unsupported registry version 2/)

  const dupSession = makeRegistry()
  dupSession.tables.workspaces['ws-temp']!.sessionIds.push('session-a')
  assert.match(validateRegistry(dupSession).problems.join(';'), /accounted by both/)

  const drift = makeRegistry()
  drift.global.workspaceIds = ['ws-downloads'] // 少了 ws-temp
  assert.match(validateRegistry(drift).problems.join(';'), /order drift/)

  const phantom = makeRegistry()
  phantom.global.workspaceIds.push('ws-ghost')
  assert.match(validateRegistry(phantom).problems.join(';'), /absent record/)

  const dupOrder = makeRegistry()
  dupOrder.global.workspaceIds.push('ws-temp')
  assert.match(validateRegistry(dupOrder).problems.join(';'), /duplicate id/)
})

test('validateRegistry：主目录相同的两个工作区、没人指向的环境都是合法的', () => {
  const reg = makeRegistry()
  reg.tables.environments[environmentOf('ws-temp')]!.resources[0]!.path = 'C:\\Users\\me\\Downloads'
  reg.tables.environments['env-orphan'] = structuredClone(reg.tables.environments[environmentOf('ws-temp')]!)
  assert.deepEqual(validateRegistry(reg).problems, [])
})

test('reHome：主目录相同时挂到注册表顺序里的第一个（与宿主 resolveByPath 一致）', () => {
  const reg = makeRegistry()
  const path = 'C:\\Users\\me\\Same'
  for (const id of ['ws-downloads', 'ws-temp']) reg.tables.environments[environmentOf(id)]!.resources[0]!.path = path
  // 顺序与表里的键序相反：取的必须是顺序里的第一个。
  reg.global.workspaceIds = ['ws-temp', 'ws-downloads']
  const { change } = reHome(reg, { sessionIds: ['session-a'], toPath: path, now: NOW })
  assert.equal(change.targetId, 'ws-temp')
})

test('reHome：复用已存在的目标工作区并摘除原注册表', () => {
  const { registry, change } = reHome(makeRegistry(), {
    sessionIds: ['session-a', 'session-b'],
    toPath: 'C:\\Users\\me\\Work\\temp',
    now: NOW,
  })
  assert.equal(change.createdTarget, false)
  assert.equal(change.targetId, 'ws-temp')
  assert.deepEqual(change.added, ['session-a', 'session-b'])
  assert.deepEqual(
    change.movedFrom.map((m) => m.workspaceId),
    ['ws-downloads'],
  )
  // 原注册表清空后默认删除记录与顺序项
  assert.deepEqual(
    change.removedSources.map((m) => m.workspaceId),
    ['ws-downloads'],
  )
  assert.deepEqual(registry.global.workspaceIds, ['ws-temp'])
  assert.deepEqual(registry.tables.workspaces['ws-temp']?.sessionIds, ['session-live', 'session-a', 'session-b'])
  assert.equal(registry.tables.workspaces['ws-downloads'], undefined)
  assert.deepEqual(Object.keys(registry.tables.environments), [environmentOf('ws-temp')], '删工作区要连它的环境一起删')
  assert.equal(validateRegistry(registry).ok, true)
})

test('reHome：目标目录无工作区时新建并前插（与宿主 create 语义一致）', () => {
  const { registry, change } = reHome(makeRegistry(), {
    sessionIds: ['session-a'],
    toPath: 'C:\\Users\\me\\Work\\dsh-temp',
    now: NOW,
    newId: 'ws-new',
    newEnvironmentId: 'env-new',
  })
  assert.equal(change.createdTarget, true)
  assert.equal(registry.tables.workspaces['ws-new']?.defaultEnvironmentId, 'env-new')
  assert.deepEqual(registry.tables.environments['env-new']?.resources, [{ kind: 'dir', path: 'C:\\Users\\me\\Work\\dsh-temp' }])
  assert.equal(registry.global.workspaceIds[0], 'ws-new', '新工作区应前插')
  assert.equal(registry.tables.workspaces['ws-new']?.title, 'dsh-temp')
  assert.deepEqual(registry.tables.workspaces['ws-new']?.sessionIds, ['session-a'])
  assert.equal(registry.tables.workspaces['ws-downloads']?.sessionIds.length, 1, '原注册表只被摘走 session-a')
  assert.equal(validateRegistry(registry).ok, true)
})

test('reHome：removeEmptySources=false 时保留空注册表', () => {
  const { registry } = reHome(makeRegistry(), {
    sessionIds: ['session-a', 'session-b'],
    toPath: 'C:\\Users\\me\\Work\\temp',
    now: NOW,
    removeEmptySources: false,
  })
  assert.deepEqual(registry.tables.workspaces['ws-downloads']?.sessionIds, [])
  assert.ok(registry.global.workspaceIds.includes('ws-downloads'))
  assert.equal(validateRegistry(registry).ok, true)
})

test('reHome：幂等——重复调用不再改动', () => {
  const first = reHome(makeRegistry(), { sessionIds: ['session-a'], toPath: 'C:\\Users\\me\\Work\\temp', now: NOW })
  const second = reHome(first.registry, { sessionIds: ['session-a'], toPath: 'C:\\Users\\me\\Work\\temp', now: NOW })
  assert.deepEqual(second.registry.tables.workspaces['ws-temp']?.sessionIds, ['session-live', 'session-a'])
  assert.equal(second.change.added.length, 0)
  assert.equal(second.change.movedFrom.length, 0)
})

test('reHome：不修改传入对象（纯函数）', () => {
  const input = makeRegistry()
  const snapshot = structuredClone(input)
  reHome(input, { sessionIds: ['session-a'], toPath: 'C:\\Users\\me\\Work\\temp', now: NOW })
  assert.deepEqual(input, snapshot)
})

test('reHome：拒绝在已损坏的注册表上操作', () => {
  const broken = makeRegistry()
  broken.global.workspaceIds = ['ws-downloads']
  assert.throws(() => reHome(broken, { sessionIds: ['session-a'], toPath: 'X:\\y' }), /invalid registry/)
})

test('reHome：结果永不违反不变式（含未知会话 id）', () => {
  const { registry } = reHome(makeRegistry(), {
    sessionIds: ['session-unknown', 'session-a'],
    toPath: 'C:\\Users\\me\\Work\\temp',
    now: NOW,
  })
  assert.equal(validateRegistry(registry).ok, true)
})

// 缺归属：宿主拿内存里那份整份写入磁盘之后，别人那几条就是这么没的（见 registry.ts 的 missingMemberships）。
test('缺归属：计划里有、盘上整份都没有的才算', () => {
  const expected = makeRegistry()
  const actual = structuredClone(expected)
  actual.tables.workspaces['ws-downloads']!.sessionIds = ['session-a', 'session-extra']
  actual.tables.workspaces['ws-temp']!.sessionIds = []
  assert.deepEqual(missingMemberships(expected, actual), [
    { workspaceId: 'ws-downloads', path: 'C:\\Users\\me\\Downloads', title: 'Downloads', sessionId: 'session-b' },
    { workspaceId: 'ws-temp', path: 'C:\\Users\\me\\Work\\temp', title: 'temp', sessionId: 'session-live' },
  ])
})

test('缺归属：挪到别的工作区下不算缺（那是复核该报出来的问题，不该在这里悄悄改挂）', () => {
  const expected = makeRegistry()
  const actual = structuredClone(expected)
  actual.tables.workspaces['ws-downloads']!.sessionIds = ['session-a']
  actual.tables.workspaces['ws-temp']!.sessionIds = ['session-live', 'session-b']
  assert.deepEqual(missingMemberships(expected, actual), [])
})

test('reHome：宿主不认的悬空登记不算成员，源工作区照样删得掉', () => {
  const before = makeRegistry()
  // session-ghost 只登记在册、盘上早就没有它了（插件删除会话时刻意不清理注册表）。
  before.tables.workspaces['ws-downloads']!.sessionIds = ['session-a', 'session-b', 'session-ghost']
  const { registry, change } = reHome(before, {
    sessionIds: ['session-a', 'session-b'],
    toPath: 'C:\\Users\\me\\Work\\temp',
    now: NOW,
    staleSessionIds: new Set(['session-ghost']),
  })

  assert.deepEqual(
    change.removedSources.map((entry) => entry.workspaceId),
    ['ws-downloads'],
    '真实会话全搬走、只剩悬空登记时，这块工作区必须被删掉',
  )
  assert.deepEqual(change.droppedStale, [
    { workspaceId: 'ws-downloads', path: 'C:\\Users\\me\\Downloads', sessionIds: ['session-ghost'] },
  ])
  assert.equal(registry.tables.workspaces['ws-downloads'], undefined)
  assert.deepEqual(registry.global.workspaceIds, ['ws-temp'])
  // 复核要放行这次点名摘掉的悬空登记（否则每次应用都会误报"会话 id 少了"）
  assert.deepEqual(verifyRegistryChange(before, registry, change).problems, [])
  assert.equal(validateRegistry(registry).ok, true)

  // 篡改：同一份结果、但计划里不报这条摘除——复核必须把它抓出来，说明上面那条断言不是白过的。
  const silent = { ...change, droppedStale: [] }
  assert.match(verifyRegistryChange(before, registry, silent).problems.join(';'), /session-ghost 在写入磁盘结果里没了/)
})

test('reHome：留下真成员的工作区还在，但它的悬空登记被顺手摘掉', () => {
  const before = makeRegistry()
  before.tables.workspaces['ws-downloads']!.sessionIds = ['session-a', 'session-b', 'session-ghost']
  const { registry, change } = reHome(before, {
    sessionIds: ['session-a'],
    toPath: 'C:\\Users\\me\\Work\\temp',
    now: NOW,
    staleSessionIds: new Set(['session-ghost']),
  })

  assert.deepEqual(change.removedSources, [], '还剩 session-b，不许删这块工作区')
  assert.deepEqual(registry.tables.workspaces['ws-downloads']?.sessionIds, ['session-b'], '悬空登记不该再挂在账上')
  assert.deepEqual(change.droppedStale.map((entry) => entry.sessionIds), [['session-ghost']])
  assert.deepEqual(verifyRegistryChange(before, registry, change).problems, [])
})

test('reHome：这次没碰的工作区不动它的悬空登记', () => {
  const before = makeRegistry()
  before.tables.workspaces['ws-temp']!.sessionIds = ['session-live', 'session-ghost']
  const { registry, change } = reHome(before, {
    sessionIds: ['session-a'],
    // 目标是一块**新建**的工作区：ws-temp 这一次完全没被碰过，它的悬空登记不该被动。
    toPath: 'C:\\Users\\me\\Work\\elsewhere',
    newId: 'ws-new',
    now: NOW,
    staleSessionIds: new Set(['session-ghost']),
  })

  // 迁移只该动"这次真搬出过会话"的那些记录：别的记录里的悬空登记不是这次的事。
  assert.deepEqual(registry.tables.workspaces['ws-temp']?.sessionIds, ['session-live', 'session-ghost'])
  assert.deepEqual(change.droppedStale, [])
})

/** 0.3 写下的样子：目录直接在工作区记录上，没有环境表。 */
function makeDirectoryRegistry(): unknown {
  const { global } = makeRegistry()
  const record = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-02T00:00:00.000Z' }
  return {
    unit: { name: 'workspace', version: 2 },
    global,
    tables: {
      workspaces: {
        'ws-downloads': { path: '/dl', title: 'Downloads', sessionIds: ['session-a'], ...record },
        'ws-temp': { path: '/temp', title: 'temp', sessionIds: [], ...record },
      },
    },
  }
}

test('upgradeRegistry：版本 2 换成版本 3，id、标题、会话与顺序都不变，换两次结果相同', () => {
  const next = upgradeRegistry(makeDirectoryRegistry())
  assert.deepEqual(validateRegistry(next).problems, [])
  assert.equal(next.unit?.version, 3)
  assert.deepEqual(next.global, makeRegistry().global)
  assert.equal(mainDirectoryOf(next, 'ws-downloads'), '/dl')
  assert.deepEqual(next.tables.workspaces['ws-downloads']?.sessionIds, ['session-a'])
  assert.equal('path' in next.tables.workspaces['ws-downloads']!, false)
  assert.deepEqual(upgradeRegistry(makeDirectoryRegistry()), next)
})

test('upgradeRegistry：眼下同一个工作区主目录没变时，沿用它的环境 id 与其余目录', () => {
  const current = upgradeRegistry(makeDirectoryRegistry())
  const kept = { ...current.tables.environments[current.tables.workspaces['ws-downloads']!.defaultEnvironmentId]! }
  current.tables.environments['env-host'] = { ...kept, resources: [{ kind: 'dir', path: '/dl' }, { kind: 'dir', path: '/extra' }] }
  current.tables.workspaces['ws-downloads']!.defaultEnvironmentId = 'env-host'
  current.tables.environments[current.tables.workspaces['ws-temp']!.defaultEnvironmentId]!.resources[0]!.path = '/moved'

  const next = upgradeRegistry(makeDirectoryRegistry(), current)
  assert.equal(next.tables.workspaces['ws-downloads']?.defaultEnvironmentId, 'env-host')
  assert.equal(next.tables.environments['env-host']?.resources.length, 2)
  assert.equal(mainDirectoryOf(next, 'ws-temp'), '/temp', '主目录已经变过的不沿用')
})

test('upgradeRegistry：不认识的版本直接拒绝', () => {
  assert.throws(() => upgradeRegistry({ unit: { name: 'workspace', version: 4 } }), /不认识的 workspace 注册表版本 4/)
})

// 真实数据：只读校验本机真实注册表，必须满足启动不变式。
const REAL = process.env['DSM_WORKSPACE_JSON'] ?? join(homedir(), '.dsh', 'storages', 'workspace.json')
test(
  '真实注册表：满足启动不变式',
  { skip: !existsSync(REAL) && `no registry at ${REAL}` },
  () => {
    const reg = readRegistry(REAL)
    const { ok, problems } = validateRegistry(reg)
    assert.equal(ok, true, problems.join('; '))
    const n = Object.keys(reg.tables.workspaces).length
    assert.ok(n > 0)
    console.log(`      真实注册表：${n} 个工作区、${reg.global.workspaceIds.length} 个顺序项，不变式通过`)
  },
)
