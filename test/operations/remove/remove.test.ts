// 删除会话：预览 → 逐族备份 → 官方接口删除 → 复核 → 从备份恢复。
//
// 这条路真删用户数据，所以把每一步都钉死：没进备份的不许删、预览里没有的后代不许被带走、宿主没删成的要
// 如实报出来、恢复之后字节一粒不差且归属、归档、置顶都回到原处。宿主用的是假宿主（见 fixtures/fake-host.ts）。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { decompress } from 'fzstd'

import { createBackup, readManifest } from '../../../src/shared/journal.ts'
import { rollbackMigration } from '../../../src/operations/migrate/migrate.ts'
import { scanAllAsync } from '../../../src/shared/library/discovery.ts'
import { sessionDir } from '../../../src/shared/paths.ts'
import { readRegistry, writeRegistryAtomic } from '../../../src/shared/registry.ts'
import { createTitleResolver } from '../../../src/shared/log/session-title.ts'
import type { ProjectionCacheReader, ProjectionCacheRecord } from '../../../src/shared/library/projection-cache.ts'
import { planRemoval, runRemoval, type RemoveDeps } from '../../../src/operations/remove/remove.ts'
import type { DecodeAll, SessionHeader, WorkspaceRegistryState } from '../../../src/shared/types.ts'
import { encodeRawFrame } from '../../../src/shared/log/zstd-frame.ts'
import { sandboxDir } from '../../fixtures/sandbox.ts'
import { fakeHost, SessionAlreadyOwnedError, type FakeHost, type FakeHostOptions } from '../../fixtures/fake-host.ts'
import { workspaceTables } from '../../fixtures/registry.ts'

const decodeAll: DecodeAll = (buf: Uint8Array): string => Buffer.from(decompress(buf)).toString('utf8')

interface Sandbox {
  base: string
  sessionsRoot: string
  registryPath: string
  backupRoot: string
  cwdA: string
}

function makeSandbox(name: string): Sandbox {
  const base = sandboxDir(name)
  rmSync(base, { recursive: true, force: true })
  const sessionsRoot = join(base, 'sessions')
  const backupRoot = join(base, 'backups')
  const cwdA = join(base, 'dir-a')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(cwdA, { recursive: true })
  const registryPath = join(base, 'workspace.json')
  const registry: WorkspaceRegistryState = {
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: ['ws-a'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: workspaceTables({
      'ws-a': {
        path: cwdA,
        title: 'a',
        sessionIds: ['session-doomed'],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }),
  }
  writeRegistryAtomic(registryPath, registry)
  return { base, sessionsRoot, registryPath, backupRoot, cwdA }
}

/** 写一条会话：日志（可带标题）+ 一个 `session.lock`（宿主的锁文件，删除/恢复都得跟着走）。 */
function writeSession(
  sandbox: Sandbox,
  id: string,
  createdAt: number,
  options: { title?: string; parentSession?: string; origin?: 'subagent' | 'side'; cwd?: string } = {},
): string {
  const cwd = options.cwd ?? sandbox.cwdA
  const header: SessionHeader = {
    type: 'session',
    version: 4,
    id,
    createdAt,
    cwd,
    isSeeded: false,
    delegationDepth: options.parentSession === undefined ? 0 : 1,
    ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
  }
  const lines = [
    JSON.stringify(header),
    JSON.stringify({ type: 'turn/start', seq: 0, data: { turn: 1 } }),
    ...(options.title === undefined ? [] : [JSON.stringify({ type: 'session/title', seq: 1, data: { title: options.title } })]),
  ]
  const dir = sessionDir(sandbox.sessionsRoot, cwd, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map((line) => encodeRawFrame(`${line}\n`))))
  writeFileSync(join(dir, 'session.lock'), '')
  return dir
}

/**
 * 写一条子智能体会话：header 里带 `parentSession` 与 `origin`（宿主建子会话时两边一起写，
 * 见 test/shared/log/session-log.test.ts）。
 */
function writeSubagent(sandbox: Sandbox, id: string, parent: string, createdAt: number, options: { title?: string; cwd?: string } = {}): string {
  return writeSession(sandbox, id, createdAt, { ...options, parentSession: parent, origin: 'subagent' })
}

/** 从一条会话打开的侧边对话。 */
function writeSide(sandbox: Sandbox, id: string, parent: string, createdAt: number): string {
  return writeSession(sandbox, id, createdAt, { parentSession: parent, origin: 'side' })
}

function hostOf(sandbox: Sandbox, extra: Partial<FakeHostOptions> = {}): FakeHost {
  return fakeHost({ sessionsRoot: sandbox.sessionsRoot, registryPath: sandbox.registryPath, decodeAll, ...extra })
}

function deps(sandbox: Sandbox, extra: Partial<RemoveDeps> = {}): RemoveDeps {
  return {
    sessionDeletion: hostOf(sandbox).sessionDeletion,
    sessionsRoot: sandbox.sessionsRoot,
    registryPath: sandbox.registryPath,
    backupRoot: sandbox.backupRoot,
    decodeAll,
    // 与界面那条路一致：预览里按标题认会话（见 session-title.ts）
    resolveTitle: createTitleResolver({ decodeAll }),
    now: new Date('2026-09-27T00:00:00.000Z'),
    ...extra,
  }
}

test('预览：列清会删什么，一个字节都不写', async () => {
  const sandbox = makeSandbox('remove-plan')
  const dir = writeSession(sandbox, 'session-doomed', 1000, { title: '不要了的会话' })

  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: false })
  assert.equal(run.applied, false)
  assert.equal(run.plan.ok, true, run.plan.problems.join('; '))
  assert.deepEqual(run.plan.entries.map((e) => e.id), ['session-doomed'])
  assert.deepEqual(run.plan.entries.map((e) => e.title), ['不要了的会话'])
  assert.equal(run.plan.files, 1)
  assert.equal(existsSync(dir), true, '预览不许动磁盘')
  assert.equal(existsSync(sandbox.backupRoot), false, '预览不许建备份目录')
})

test('执行：先备份（整份会话目录）再删，复核通过；空掉的项目目录顺手清掉', async () => {
  const sandbox = makeSandbox('remove-apply')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  const before = readFileSync(join(dir, 'session.v4.jsonl.zstd'))

  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: true })
  assert.equal(run.applied, true)
  assert.equal(run.verified, true, run.problems.join('; '))
  assert.equal(existsSync(dir), false, '会话目录该没了')
  assert.deepEqual(run.removedProjectDirs, [dirname(dir)], '源项目目录空了就该删掉')

  // 备份里那份是完整的（日志 + 锁文件都在），清单记的是删除类型
  const backupDir = run.backupDir!
  const { manifest } = readManifest(backupDir)
  assert.equal(manifest.kind, 'delete')
  assert.equal(manifest.sessions.length, 1)
  const backed = manifest.sessions[0]!
  assert.equal(backed.sourceDir, dir)
  assert.equal(readFileSync(join(backed.targetDir, 'session.v4.jsonl.zstd')).equals(before), true)
  assert.equal(existsSync(join(backed.targetDir, 'session.lock')), true)
})

/** 恢复一份备份；宿主用假宿主。 */
function restore(sandbox: Sandbox, backupDir: string, dryRun = false) {
  const host = hostOf(sandbox)
  return rollbackMigration(
    { backupRoot: sandbox.backupRoot, hostRegistry: host.hostRegistry, registryOps: host.registryOps },
    { backupDir, dryRun },
  )
}

/** 改注册表：拿到现状，改完写回。 */
function editRegistry(sandbox: Sandbox, change: (state: WorkspaceRegistryState) => void): void {
  const registry = readRegistry(sandbox.registryPath)
  change(registry)
  writeRegistryAtomic(sandbox.registryPath, registry)
}

test('恢复：会话目录原样搬回，归属、归档、置顶回到原处，删除之后的其他改动留着', async () => {
  const sandbox = makeSandbox('remove-restore')
  const ids = ['session-before', 'session-doomed', 'session-after', 'session-archived']
  const dirs = new Map(ids.map((id, index) => [id, writeSession(sandbox, id, 1000 + index)]))
  const dir = dirs.get('session-doomed')!
  const before = readFileSync(join(dir, 'session.v4.jsonl.zstd'))
  editRegistry(sandbox, (state) => {
    state.tables.workspaces['ws-a']!.sessionIds = [...ids]
    state.global.archivedSessionIds = ['session-archived']
    state.global.pinnedSessionIds = ['session-doomed', 'session-before']
  })

  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed', 'session-archived'] }, { apply: true })
  assert.equal(run.verified, true, run.problems.join('; '))
  const cleared = readRegistry(sandbox.registryPath)
  assert.deepEqual(cleared.tables.workspaces['ws-a']!.sessionIds, ['session-before', 'session-after'])
  // 删除之后用户又新建了一条：恢复不许把它抹掉。
  editRegistry(sandbox, (state) => state.tables.workspaces['ws-a']!.sessionIds.unshift('session-later'))

  const dry = await restore(sandbox, run.backupDir!, true)
  assert.equal(existsSync(dir), false, 'dry-run 不许写入磁盘')
  assert.deepEqual(
    dry.actions.filter((action) => !/^(move|restore) /.test(action)).map((action) => action.split(':')[0]),
    ['reattach to workspace', 'reattach to workspace', 'archive again', 'pin again'],
    dry.actions.join('\n'),
  )

  const outcome = await restore(sandbox, run.backupDir!)
  assert.equal(outcome.registryRestored, false, '注册表不整份写回')
  assert.equal(outcome.problems, undefined)
  assert.equal(readFileSync(join(dir, 'session.v4.jsonl.zstd')).equals(before), true)
  assert.equal(existsSync(join(dir, 'session.lock')), true)
  const restored = readRegistry(sandbox.registryPath)
  assert.deepEqual(restored.tables.workspaces['ws-a']!.sessionIds, ['session-later', ...ids])
  assert.deepEqual(restored.global.archivedSessionIds, ['session-archived'])
  assert.deepEqual(restored.global.pinnedSessionIds, ['session-doomed', 'session-before'])
})

test('恢复：原来的工作区已经删掉时，按目录重新建一个再挂回去', async () => {
  const sandbox = makeSandbox('remove-restore-workspace-gone')
  writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: true })
  editRegistry(sandbox, (state) => {
    delete state.tables.workspaces['ws-a']
    state.global.workspaceIds = []
  })

  const outcome = await restore(sandbox, run.backupDir!)
  assert.equal(outcome.problems, undefined)
  const { workspaces } = readRegistry(sandbox.registryPath).tables
  assert.deepEqual(Object.values(workspaces).map((item) => [item.title, item.sessionIds]), [['a', ['session-doomed']]])
})

test('恢复旧版留下的删除备份：当时没清注册表，归属还在，就什么都不补', async () => {
  const sandbox = makeSandbox('remove-restore-old-backup')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  const backup = await createBackup({
    backupRoot: sandbox.backupRoot,
    sessionsRoot: sandbox.sessionsRoot,
    registryPath: sandbox.registryPath,
    sessions: [{ id: 'session-doomed', sourceDir: dir, files: (await scanAllAsync(sandbox.sessionsRoot, decodeAll))[0]!.files }],
    kind: 'delete',
  })
  rmSync(dir, { recursive: true })
  const registryBefore = readFileSync(sandbox.registryPath, 'utf8')

  const outcome = await restore(sandbox, backup.dir)
  assert.equal(existsSync(dir), true)
  assert.equal(outcome.problems, undefined)
  assert.equal(readFileSync(sandbox.registryPath, 'utf8'), registryBefore)
})

test('恢复：官方删除清掉了侧边栏标题的缓存，所以逐条请宿主补上，补不上的报出来', async () => {
  const sandbox = makeSandbox('remove-restore-warm')
  writeSession(sandbox, 'session-doomed', 1000)
  writeSubagent(sandbox, 'session-child', 'session-doomed', 2000)
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: true })
  const warmed: string[] = []
  const host = hostOf(sandbox)
  const port = {
    warm: async (id: string) => {
      if (id === 'session-child') throw new Error('日志读不出来')
      warmed.push(id)
    },
  }
  const ports = { backupRoot: sandbox.backupRoot, hostRegistry: host.hostRegistry, registryOps: host.registryOps, hostCheckpoints: () => port }
  const dry = await rollbackMigration(ports, { backupDir: run.backupDir!, dryRun: true })
  assert.equal(dry.warm, undefined, '预览不写任何东西')
  const outcome = await rollbackMigration(ports, { backupDir: run.backupDir! })
  assert.deepEqual(warmed, ['session-doomed'])
  assert.deepEqual([outcome.warm?.warmed, outcome.warm?.failed], [1, 1])
})

test('恢复：宿主没有工作区服务时会话照样回来，归属没补上要说出来', async () => {
  const sandbox = makeSandbox('remove-restore-no-host')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: true })
  const outcome = await rollbackMigration({ backupRoot: sandbox.backupRoot }, { backupDir: run.backupDir! })
  assert.equal(existsSync(dir), true)
  assert.match(outcome.problems!.join('\n'), /会话内容已恢复，但这个宿主没有工作区服务/)
})

test('预览：标题优先取扫描那一趟读到的投影记录，一条会话只问一次', async () => {
  const sandbox = makeSandbox('remove-projection')
  writeSession(sandbox, 'session-doomed', 1000, { title: '日志里的名字' })
  const reads: string[] = []
  const projection: ProjectionCacheReader = (query) => {
    reads.push(query.id)
    const record: ProjectionCacheRecord = { title: '投影里的名字' }
    return record
  }
  // resolveTitle 走的是真读取器：记录里有标题就不去日志里找（见 session-title.ts）。
  const plan = await planRemoval(deps(sandbox, { projection }), { sessionIds: ['session-doomed'] })
  assert.equal(plan.entries[0]?.title, '投影里的名字', '标题从扫描读到的记录里取，不再读一遍日志')
  assert.deepEqual(reads, ['session-doomed'], '一条会话只问一次记录')
})

test('还开着的会话照样能删，预览里标出来（界面据此提醒会先停掉它）', async () => {
  const sandbox = makeSandbox('remove-live')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  const withLive = deps(sandbox, { liveSessionIds: () => new Set(['session-doomed']) })

  const plan = await planRemoval(withLive, { sessionIds: ['session-doomed'] })
  assert.equal(plan.ok, true, plan.problems.join('; '))
  assert.deepEqual(plan.entries.map((entry) => entry.live), [true])
  const run = await runRemoval(withLive, { sessionIds: ['session-doomed'] }, { apply: true })
  assert.equal(run.verified, true, run.problems.join('; '))
  assert.equal(existsSync(dir), false)
})

test('宿主不支持删除：预览就说明，执行什么都不动', async () => {
  const sandbox = makeSandbox('remove-unavailable')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(
    deps(sandbox, { sessionDeletion: () => undefined }),
    { sessionIds: ['session-doomed'] },
    { apply: true },
  )
  assert.equal(run.applied, false)
  assert.match(run.plan.problems.join('\n'), /这个宿主删不了会话/)
  assert.equal(existsSync(dir), true)
})

test('备份没做成：一条都不删，也不留下空备份', async () => {
  const sandbox = makeSandbox('remove-backup-fails')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  // 备份根被一个普通文件占着，建不了目录。
  writeFileSync(sandbox.backupRoot, '')
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: true })
  assert.equal(run.applied, false)
  assert.equal(run.backupDir, undefined)
  assert.match(run.problems.join('\n'), /session-doomed 没有删除：删除前的备份没做成/)
  assert.equal(existsSync(dir), true, '没进备份的会话不许删')
})

test('预览之后又多出后代：这一族不删，否则它会在没有备份的情况下被带走', async () => {
  const sandbox = makeSandbox('remove-extra-descendant')
  const dir = writeSession(sandbox, 'session-doomed', 1000)
  let sideDir = ''
  const host = hostOf(sandbox, {
    beforeCheck: () => {
      sideDir = writeSide(sandbox, 'session-side', 'session-doomed', 2000)
    },
  })
  const run = await runRemoval(deps(sandbox, { sessionDeletion: host.sessionDeletion }), { sessionIds: ['session-doomed'] }, { apply: true })
  assert.equal(run.applied, false)
  assert.match(run.problems.join('\n'), /预览之后又多出 1 条/)
  assert.equal(existsSync(dir), true)
  assert.equal(existsSync(sideDir), true)
  assert.equal(existsSync(sandbox.backupRoot), false, '什么都没删，不留备份')
})

test('几族里有一族没删成：其余照删，没删成的留在库里、不进备份、原因说清楚', async () => {
  const sandbox = makeSandbox('remove-partial')
  const first = writeSession(sandbox, 'session-one', 1000)
  const second = writeSession(sandbox, 'session-two', 2000)
  const host = hostOf(sandbox, {
    failOn: (id) => (id === 'session-two' ? new SessionAlreadyOwnedError('locked') : undefined),
  })
  const remote: string[][] = []
  const run = await runRemoval(
    deps(sandbox, {
      sessionDeletion: host.sessionDeletion,
      remoteRemove: async (ids) => {
        remote.push([...ids])
        return { removed: 0, bytes: 0, others: [], problems: [] }
      },
    }),
    { sessionIds: ['session-one', 'session-two'], alsoRemote: true },
    { apply: true },
  )
  assert.equal(run.applied, true)
  assert.equal(run.verified, true, '删掉的那条确实删干净了')
  assert.deepEqual(run.deletedIds, ['session-one'])
  assert.deepEqual(remote, [['session-one']], '没删成的那条，远端也不许动')
  assert.match(run.problems.join('\n'), /session-two 没有全部删除：会话正被占用/)
  assert.deepEqual([existsSync(first), existsSync(second)], [false, true])
  assert.deepEqual(readManifest(run.backupDir!).manifest.sessions.map((session) => session.id), ['session-one'])
  assert.equal(readdirSync(join(run.backupDir!, 'sessions'), { recursive: true }).some((name) => String(name).includes('session-two')), false)
})

test('一族删到一半失败：以磁盘为准，只把真的没了的算作删掉', async () => {
  const sandbox = makeSandbox('remove-half-family')
  writeSession(sandbox, 'session-parent', 1000)
  const childDir = writeSubagent(sandbox, 'session-child', 'session-parent', 2000)
  const host = hostOf(sandbox, { failOn: (id) => (id === 'session-child' ? new Error('磁盘只读') : undefined) })
  const run = await runRemoval(deps(sandbox, { sessionDeletion: host.sessionDeletion }), { sessionIds: ['session-parent'] }, { apply: true })
  assert.deepEqual(run.deletedIds, ['session-parent'])
  assert.equal(existsSync(childDir), true)
  assert.match(run.problems.join('\n'), /session-parent 没有全部删除：磁盘只读/)
  assert.deepEqual(readManifest(run.backupDir!).manifest.sessions.map((session) => session.id), ['session-parent'])
})

test('不在库里的 id 与空选择各自给出可读的拒绝，别的会话不受影响', async () => {
  const sandbox = makeSandbox('remove-unknown')
  writeSession(sandbox, 'session-doomed', 1000)

  const empty = await runRemoval(deps(sandbox), { sessionIds: [] }, { apply: true })
  assert.equal(empty.applied, false)
  assert.deepEqual(empty.plan.problems, ['缺少要删除的会话（sessionIds）'])

  const unknown = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed', 'session-ghost'] }, { apply: false })
  assert.equal(unknown.plan.ok, false)
  assert.deepEqual(unknown.plan.problems, ['session-ghost 不在库里：可能已经删掉了。'])
  // 原因只写在问题清单里（结论那句由界面按字段拼，宿主这段文字不掺原因）。
  assert.equal(unknown.plan.problems.length, 1, '原因只在清单里说一遍')
  // 计划不 ok 时执行阶段整体拒绝，连那条存在的也不删
  const apply = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed', 'session-ghost'] }, { apply: true })
  assert.equal(apply.applied, false)
  assert.equal(existsSync(sessionDir(sandbox.sessionsRoot, sandbox.cwdA, 'session-doomed')), true)
})

test('删两条同目录的会话：项目目录要等两条都删完才空，随后被清掉', async () => {
  const sandbox = makeSandbox('remove-two')
  const first = writeSession(sandbox, 'session-one', 1000)
  const second = writeSession(sandbox, 'session-two', 2000)

  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-one', 'session-two'] }, { apply: true })
  assert.equal(run.verified, true, run.problems.join('; '))
  assert.equal(run.dirsRemoved, 2)
  assert.equal(existsSync(first), false)
  assert.equal(existsSync(second), false)
  assert.deepEqual(run.removedProjectDirs.length, 1)
  // 两条都在同一份备份里
  const { manifest } = readManifest(run.backupDir!)
  assert.deepEqual(manifest.sessions.map((s) => s.id).sort(), ['session-one', 'session-two'])
})

// ---- 子智能体跟着父会话走 ----
//
// 子会话在外壳侧边栏里只挂在父会话的 `subagentCatalog` 下（父日志里的 catalog 事件），父日志一没，
// 它就再没有别的入口。所以"删父"必须把整族带走，否则盘上会留下"本插件看得见、侧边栏看不见"的残留。

test('级联：点名父会话 → 全部后代一起进计划（多级、跨项目目录），并标出是谁把它带进来的', async () => {
  const sandbox = makeSandbox('remove-family')
  const otherCwd = join(sandbox.base, 'dir-b')
  writeSession(sandbox, 'session-parent', 1000, { title: '父会话' })
  writeSubagent(sandbox, 'session-child', 'session-parent', 2000, { title: '子智能体甲' })
  // 隔一层：孙代理的父是子智能体，不是被点名的那条——族的边界是"全部后代"，不是"直接子"
  writeSubagent(sandbox, 'session-grand', 'session-child', 3000, { title: '孙代理' })
  // 另一个项目目录里的后代：父子关系不靠目录，靠 header 里的 parentSession
  writeSubagent(sandbox, 'session-far', 'session-parent', 4000, { cwd: otherCwd })
  // 与这次删除无关的一条，验证"没被牵连"
  writeSession(sandbox, 'session-bystander', 5000)

  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-parent'] })
  assert.equal(plan.ok, true, plan.problems.join('; '))
  assert.equal(plan.cascaded, 3, '三条后代是级联进来的')
  assert.deepEqual(
    plan.entries.map((entry) => entry.id).sort(),
    ['session-child', 'session-far', 'session-grand', 'session-parent'],
  )
  assert.equal(plan.entries[0]!.id, 'session-parent', '点名的排在最前，随后才是它牵出来的那些')
  // 点名的那条不说"跟着谁"；三条后代都指向点名的父会话（连隔一层的孙代理也是）
  assert.equal(plan.entries[0]!.via, undefined)
  for (const id of ['session-child', 'session-grand', 'session-far']) {
    const entry = plan.entries.find((item) => item.id === id)!
    assert.deepEqual(entry.via, { id: 'session-parent', title: '父会话' }, `${id} 要说清是跟着谁来的`)
    assert.equal(entry.origin, 'subagent')
  }
  // 级联的条数要按结构报出来：界面据此说"其中 3 条是子智能体会话，跟着一起删"。
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-parent'] }, { apply: false })
  assert.equal(run.plan.entries.length, 4)
  assert.equal(run.plan.cascaded, 3)
})

test('级联：多级同族一起删时，执行把整族装进同一份备份、目录一并清掉', async () => {
  const sandbox = makeSandbox('remove-family-apply')
  const parentDir = writeSession(sandbox, 'session-parent', 1000)
  const childDir = writeSubagent(sandbox, 'session-child', 'session-parent', 2000)
  const grandDir = writeSubagent(sandbox, 'session-grand', 'session-child', 3000)

  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-parent'] }, { apply: true })
  assert.equal(run.applied, true)
  assert.equal(run.verified, true, run.problems.join('; '))
  assert.equal(run.dirsRemoved, 3)
  for (const dir of [parentDir, childDir, grandDir]) assert.equal(existsSync(dir), false, `${dir} 该没了`)
  assert.equal(run.plan.cascaded, 2, '级联条数照旧按结构报出来（那句话由界面拼）')
  const { manifest } = readManifest(run.backupDir!)
  assert.deepEqual(manifest.sessions.map((s) => s.id).sort(), ['session-child', 'session-grand', 'session-parent'])
})

test('只删一条子智能体：父会话还在库里 → 拒绝，并告诉用户该点名谁', async () => {
  const sandbox = makeSandbox('remove-child-only')
  writeSession(sandbox, 'session-parent', 1000, { title: '父会话' })
  writeSubagent(sandbox, 'session-child', 'session-parent', 2000, { title: '子智能体' })

  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-child'] })
  assert.equal(plan.ok, false, '子智能体不能被单独操作')
  assert.equal(plan.entries.length, 0, '拒绝的计划里不该有要删的条目')
  assert.match(
    plan.problems.join('; '),
    /session-child 是子智能体，跟着父会话走：请改点名它的父会话 父会话（session-parent）。/,
  )

  // 点了父会话就不一样了：子智能体跟着它一起走
  const withParent = await planRemoval(deps(sandbox), { sessionIds: ['session-parent'] })
  assert.equal(withParent.ok, true, withParent.problems.join('; '))
  assert.deepEqual(withParent.entries.map((entry) => entry.id), ['session-parent', 'session-child'])
})

test('嵌套的单独子智能体：拒掉外层之后，里层的父也一起退出计划，于是同样被拒', async () => {
  const sandbox = makeSandbox('remove-lone-nested')
  writeSession(sandbox, 'session-p', 1000)
  writeSubagent(sandbox, 'session-r', 'session-p', 2000)
  writeSubagent(sandbox, 'session-m', 'session-r', 3000)
  writeSubagent(sandbox, 'session-x', 'session-m', 4000)

  // 点名 session-r（父 session-p 没点名）与它子树里的 session-x：两条都算"单独"，整个计划一条都不该列
  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-r', 'session-x'] })
  assert.equal(plan.ok, false)
  assert.deepEqual(plan.entries, [], '被拒的那些不该出现在"要删的东西"里')
  assert.equal(plan.problems.length, 2, plan.problems.join('; '))
  assert.match(plan.problems.join('; '), /session-r 是子智能体/)
  assert.match(plan.problems.join('; '), /session-x 是子智能体/)
})

test('孤儿（父会话已经不在库里）：没有可跟随的会话，允许单独收拾', async () => {
  const sandbox = makeSandbox('remove-orphan')
  writeSubagent(sandbox, 'session-orphan', 'session-gone', 1000)

  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-orphan'] })
  assert.equal(plan.ok, true, plan.problems.join('; '))
  assert.equal(plan.entries.length, 1)
})

test('父子都被点名：两条都算"点名"，谁也不是顺带进来的', async () => {
  const sandbox = makeSandbox('remove-both-named')
  writeSession(sandbox, 'session-parent', 1000)
  writeSubagent(sandbox, 'session-child', 'session-parent', 2000)

  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-parent', 'session-child'] })
  assert.equal(plan.cascaded, 0)
  assert.deepEqual(plan.entries.map((entry) => entry.id), ['session-parent', 'session-child'])
  assert.equal(plan.entries[1]!.via, undefined, '自己点名的条目不说"跟着谁"')
})

test('坏数据里的环（A 的父是 B、B 的父是 A）不会让展开转不出来', async () => {
  const sandbox = makeSandbox('remove-cycle')
  writeSubagent(sandbox, 'session-a', 'session-b', 1000)
  writeSubagent(sandbox, 'session-b', 'session-a', 2000)

  const plan = await planRemoval(deps(sandbox), { sessionIds: ['session-a'] })
  assert.equal(plan.ok, true, plan.problems.join('; '))
  assert.deepEqual(plan.entries.map((entry) => entry.id).sort(), ['session-a', 'session-b'])
  assert.equal(plan.cascaded, 1)
})

test('级联：侧边对话（含子智能体开的）一起进计划和备份，分叉不跟着走；整族只交给宿主一次', async () => {
  const sandbox = makeSandbox('remove-side')
  writeSession(sandbox, 'session-parent', 1000, { title: '父会话' })
  writeSubagent(sandbox, 'session-child', 'session-parent', 2000)
  writeSide(sandbox, 'session-side', 'session-parent', 3000)
  writeSide(sandbox, 'session-child-side', 'session-child', 4000)
  const forkDir = writeSession(sandbox, 'session-fork', 5000, { parentSession: 'session-parent' })
  const host = hostOf(sandbox)
  // 父与子同时点名：宿主不许单独删子智能体，所以只能交父会话一次。
  const request = { sessionIds: ['session-child', 'session-parent'] }
  const run = await runRemoval(deps(sandbox, { sessionDeletion: host.sessionDeletion }), request, { apply: true })
  assert.equal(run.verified, true, run.problems.join('; '))
  assert.deepEqual(run.problems, [])
  assert.deepEqual(host.deleteCalls, ['session-parent'])
  const family = ['session-child', 'session-child-side', 'session-parent', 'session-side']
  assert.deepEqual([...run.deletedIds].sort(), family)
  assert.equal(run.plan.entries.find((entry) => entry.id === 'session-side')!.origin, 'side')
  assert.deepEqual(readManifest(run.backupDir!).manifest.sessions.map((session) => session.id).sort(), family)
  assert.equal(existsSync(forkDir), true, '分叉是独立会话')
})

test('删除勾了「同时删除远端」：把那几条交给远端那一步，结论写进结果与那句提示', async () => {
  const sandbox = makeSandbox('remove-remote')
  writeSession(sandbox, 'session-doomed', 1000, { title: '连远端一起删' })
  const calls: string[][] = []
  const run = await runRemoval(
    deps(sandbox, {
      remoteRemove: async (ids) => {
        calls.push([...ids])
        return { removed: 1, bytes: 4096, others: ['robot-b'], problems: [] }
      },
    }),
    { sessionIds: ['session-doomed'], alsoRemote: true },
    { apply: true },
  )
  assert.deepEqual(calls, [['session-doomed']], '交给远端那一步的就是这次删掉的会话')
  assert.deepEqual(run.remote, { removed: 1, bytes: 4096, others: ['robot-b'], problems: [] })
  // 远端那一步只说结构（谁删掉了、别的机器上还留着），那句话由界面拼（见 deleteResult.ts）。
  assert.deepEqual(run.remote.others, ['robot-b'], '别的机器上还留着的副本要按结构报出来')
  assert.equal(run.verified, true, run.problems.join('; '))
})

test('远端一个包都没删、别处也没有副本时，提示条里不提远端（那句"删掉 0 个包"是噪音）', async () => {
  const sandbox = makeSandbox('remove-remote-nothing')
  writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(
    deps(sandbox, {
      remoteRemove: async () => ({ removed: 0, bytes: 0, others: [], problems: [] }),
    }),
    { sessionIds: ['session-doomed'], alsoRemote: true },
    { apply: true },
  )
  assert.equal(run.dirsRemoved, 1, '本机那条照旧删掉了')
  assert.equal(run.remote?.removed, 0, '远端那一步照旧跑过（结论还在结果里，只是不写进提示）')
})

test('预览只回结构：删几条、级联几条、备份根在哪，一句拼好的话都不带', async () => {
  const sandbox = makeSandbox('remove-plan-short')
  writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(deps(sandbox), { sessionIds: ['session-doomed'] }, { apply: false })
  assert.equal(run.applied, false)
  assert.equal(run.plan.entries.length, 1)
  assert.equal(run.plan.cascaded, 0)
  assert.equal(run.plan.backupRoot, sandbox.backupRoot)
  assert.equal('summary' in run, false, '宿主不再替界面拼那句话')
})

test('没勾「同时删除远端」时不碰远端（那一步一次都不调）', async () => {
  const sandbox = makeSandbox('remove-local-only')
  writeSession(sandbox, 'session-doomed', 1000)
  let called = 0
  const run = await runRemoval(
    deps(sandbox, {
      remoteRemove: async () => {
        called += 1
        return { removed: 0, bytes: 0, others: [], problems: [] }
      },
    }),
    { sessionIds: ['session-doomed'] },
    { apply: true },
  )
  assert.equal(called, 0)
  assert.equal(run.remote, undefined, '没删远端就没有那一项')
  assert.equal(run.remote, undefined, '没删远端就没有那一项（界面因此不提那句）')
})

test('远端那一步失败：本地删除照旧完成，问题清单里说清后果', async () => {
  const sandbox = makeSandbox('remove-remote-fail')
  writeSession(sandbox, 'session-doomed', 1000)
  const run = await runRemoval(
    deps(sandbox, {
      remoteRemove: async () => ({
        removed: 0,
        bytes: 0,
        others: [],
        problems: ['写远端索引失败，这次删除记录没留下（下次同步可能把这些会话又拉回来）：502'],
      }),
    }),
    { sessionIds: ['session-doomed'], alsoRemote: true },
    { apply: true },
  )
  assert.equal(run.applied, true, '本机那份已经删了（也备份了），远端失败不该把它吞掉')
  assert.equal(run.verified, true, '本机这份删干净了：复核只判本机那一步')
  assert.match(run.problems.join('; '), /下次同步可能把这些会话又拉回来/, '远端那一步的原话进问题清单')
})
