/**
 * 「不同步的工作区」（`sync.excludeWorkspaces`）：路径判据，以及它在计划这一层筛掉了什么。
 *
 * 这一组断言都是**双向**的：既要证明排除表里的目录真的被挡在外面，也要证明"看着像"的邻居目录（
 * `R9000X-backup`、`R9000X2`）没被顺手挡掉——排除写宽一寸就是"一条会话无声地不同步了"，那比漏排除更难查。
 *
 * @module dsh-session-manager/test/operations/sync/exclude-workspaces
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isInExcludedWorkspace,
  normalizeExcludeWorkspaces,
  pathsCaseInsensitive,
} from '../../../src/operations/sync/settings.ts'
import {
  machineDirName,
  planSync,
  type RemoteLibrary,
  type RemoteSessionEntry,
  type SyncPlanInput,
} from '../../../src/operations/sync/sync.ts'
import { planTidy } from '../../../src/operations/sync/tidy.ts'
import type { DiscoveredSession } from '../../../src/shared/library/discovery.ts'
import type { FileFingerprint } from '../../../src/operations/sync/fingerprint.ts'

/** 一份假指纹（计划这一层只读这几个数）。 */
function fingerprint(version: number, sha: string): FileFingerprint {
  return { version, bytes: 100, sha256: sha }
}

/** 一条假的远端记录。 */
function remoteEntry(id: string, files: FileFingerprint[], extra: Partial<RemoteSessionEntry> = {}): RemoteSessionEntry {
  return { id, createdAt: 1000, files, machine: 'robot-b', ...extra }
}

function libraryOf(entries: RemoteSessionEntry[]): RemoteLibrary {
  return {
    machines: ['robot-b'],
    entries: new Map(entries.map((entry) => [entry.id, entry])),
    indexes: new Map(),
    problems: [],
  }
}

/** 远端某个格子里记着一条墓碑（"这台机器删过它、别再拉回来"）。 */
function libraryWithTombstone(id: string, at: number): RemoteLibrary {
  const library = libraryOf([])
  library.indexes.set('robot-b', {
    machineId: 'robot-b',
    entries: [],
    deleted: [{ id, at }],
  })
  return library
}

/** 真会话对象的最小面（`planSync` 只读这几个字段）。 */
function sessionOf(id: string, cwd: string, version = 4): DiscoveredSession {
  return {
    id,
    cwd,
    createdAt: 1000,
    dir: `E:/sessions/${id}`,
    files: [
      {
        name: `session.v${version}.jsonl.zstd`,
        path: `E:/sessions/${id}/session.v${version}.jsonl.zstd`,
        version,
        bytes: 10,
        compression: 'zstd',
        mtimeMs: 1,
      },
    ],
  } as unknown as DiscoveredSession
}

// ── 路径判据 ──────────────────────────────────────────────────────────────────

test('排除表：写法归一，空行丢掉，同一个目录写两遍只留一份', () => {
  assert.deepEqual(normalizeExcludeWorkspaces(undefined), [], '没配就是一条都不排除')
  assert.deepEqual(normalizeExcludeWorkspaces([]), [])
  assert.deepEqual(
    normalizeExcludeWorkspaces(['  E:\\R9000X  ', '', '   ', 'E:/scratch/']),
    ['E:/R9000X', 'E:/scratch'],
    '反斜杠折成正斜杠、去掉首尾空白与结尾斜杠；空行不算一条',
  )
  assert.deepEqual(
    normalizeExcludeWorkspaces(['E:/R9000X', 'e:\\R9000X\\'], { caseInsensitive: true }),
    ['E:/R9000X'],
    'Windows / macOS 上大小写不同仍是同一个目录：只留第一次出现的那份',
  )
  assert.deepEqual(
    normalizeExcludeWorkspaces(['E:/R9000X', 'e:\\R9000X\\'], { caseInsensitive: false }),
    ['E:/R9000X', 'e:/R9000X'],
    '区分大小写的系统上这两个目录都在：不能替用户吞掉一条，保留各自的写法',
  )
  assert.deepEqual(normalizeExcludeWorkspaces(['C:\\']), ['C:/'], '盘根也要能表达')
})

test('排除表：按路径段比，不按字符串前缀比', () => {
  const roots = normalizeExcludeWorkspaces(['E:/R9000X'])
  assert.equal(isInExcludedWorkspace('E:/R9000X', roots), true, '目录本身算在里面')
  assert.equal(isInExcludedWorkspace('E:/R9000X', roots, { caseInsensitive: true }), true)
  assert.equal(isInExcludedWorkspace('E:/R9000X/sessions/proj-a', roots), true, '子目录一起算')
  assert.equal(isInExcludedWorkspace('E:/R9000X/', roots), true, '带结尾斜杠的同一个目录')
  assert.equal(
    isInExcludedWorkspace('E:/R9000X-backup', roots),
    false,
    '旁边那个名字开头一样的目录不该被顺手排除（前缀法会把它吞掉）',
  )
  assert.equal(isInExcludedWorkspace('E:/R9000X2', roots), false)
  assert.equal(isInExcludedWorkspace('E:/BaiduSyncdisk/DSH-Sync', roots), false)
  assert.equal(isInExcludedWorkspace('E:/R9000X', []), false, '空表不排除任何东西')
})

test('排除表：大小写按平台折叠（Windows 上 e:\\r9000x 与 E:\\R9000X 是同一个目录）', () => {
  const roots = normalizeExcludeWorkspaces(['E:/R9000X'])
  assert.equal(isInExcludedWorkspace('e:/r9000x', roots, { caseInsensitive: true }), true)
  assert.equal(isInExcludedWorkspace('E:/R9000X/Sessions', roots, { caseInsensitive: true }), true)
  assert.equal(
    isInExcludedWorkspace('e:/r9000x', roots, { caseInsensitive: false }),
    false,
    '区分大小写的文件系统上这是两个目录，不能替它折叠',
  )
  // 平台判据本身：Windows / macOS 折叠，Linux 不折叠。
  assert.equal(pathsCaseInsensitive('win32'), true)
  assert.equal(pathsCaseInsensitive('darwin'), true)
  assert.equal(pathsCaseInsensitive('linux'), false)
})

// ── 计划这一层 ────────────────────────────────────────────────────────────────

function planOf(overrides: Partial<SyncPlanInput>): ReturnType<typeof planSync> {
  return planSync({
    local: [],
    remote: libraryOf([]),
    mapping: new Map(),
    isDirectory: () => true,
    hashFile: () => fingerprint(4, 'aaa'),
    ...overrides,
  })
}

test('算计划：排除表里的会话不推送，落进 excluded 名单', () => {
  const plan = planOf({
    local: [sessionOf('scratch', 'E:/R9000X/scratch'), sessionOf('work', 'E:/BaiduSyncdisk/DSH-Sync')],
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.push.map((entry) => entry.id), ['work'], '只有不在排除表里的那条会推')
  assert.deepEqual(plan.pushIds, ['work'])
  assert.deepEqual(plan.excluded, ['scratch'], '被排除的那条单独记账（界面拿它说一句"跳过 N 条"）')
  assert.equal(plan.ok, true, '排除不是错误：它不该把整轮同步标成失败')
})

test('算计划：子目录里的会话同样被排除（路径按段算）', () => {
  const plan = planOf({
    local: [sessionOf('deep', 'E:/R9000X/a/b/c'), sessionOf('neighbour', 'E:/R9000X-backup')],
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.excluded, ['deep'], '子目录一起算')
  assert.deepEqual(
    plan.push.map((entry) => entry.id),
    ['neighbour'],
    '名字开头一样的邻居目录照旧参与同步',
  )
})

test('算计划：远端有、目标目录落在排除表里——不拉，也不报成"目标不存在"', () => {
  const plan = planOf({
    local: [],
    remote: libraryOf([remoteEntry('theirs', [fingerprint(4, 'aaa')], { cwd: '/home/alice/R9000X' })]),
    mapping: new Map([['/home/alice/R9000X', 'E:/R9000X']]),
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.pullIds, [], '这条不落地到本机')
  assert.equal(plan.bytesIn, 0, '不拉就没有入流量')
  const row = plan.pull[0]
  assert.equal(row?.action, 'skip')
  assert.equal(row?.code, 'excluded', '分类是"这块目录不参与"，不是"映射缺了"或"目录不存在"')
  assert.deepEqual(plan.problems, [], '排除是配置生效，不是问题')
})

test('算计划：排除判定看的是落地的本机目录，不是远端记下的 cwd', () => {
  /*
   * 远端的 cwd 是那台机器的拼写，与本机的排除表无关：同一条远端会话，映射到排除表外就该照常拉。
   * 这一条钉的正是"别拿远端路径去比本机的排除表"——那样两端盘符不同时排除会无缘无故失效（或误伤）。
   */
  const plan = planOf({
    local: [],
    remote: libraryOf([remoteEntry('theirs', [fingerprint(4, 'aaa')], { cwd: '/home/alice/E:/R9000X' })]),
    mapping: new Map([['/home/alice/E:/R9000X', 'E:/BaiduSyncdisk/DSH-Sync']]),
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.pullIds, ['theirs'], '落点不在排除表里，照常拉')
  assert.deepEqual(plan.excluded, [])
})

test('算计划：两边都有的会话在排除表里时，推与拉两张表都不出现', () => {
  const plan = planOf({
    local: [sessionOf('shared', 'E:/R9000X/shared')],
    remote: libraryOf([remoteEntry('shared', [fingerprint(4, 'aaa')], { cwd: '/home/alice/shared' })]),
    mapping: new Map([['/home/alice/shared', 'E:/R9000X/shared']]),
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.push, [], '不推')
  assert.deepEqual(plan.pull, [], '连"远端有这份、本机也有"的那条 skip 行都不该有：它压根不参与')
  assert.deepEqual(plan.excluded, ['shared'])
})

test('算计划：排除表不算"空白会话"，两份名单各记各的', () => {
  const plan = planOf({
    local: [sessionOf('scratch', 'E:/R9000X/scratch'), sessionOf('blank-one', 'E:/BaiduSyncdisk/DSH-Sync')],
    sessionMeta: (session) => (session.id === 'blank-one' ? { blank: true } : { blank: false }),
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.blank, ['blank-one'], '空白是"没什么可传"')
  assert.deepEqual(plan.excluded, ['scratch'], '排除是"用户说了这块不算"')
})

test('算计划：跟着别处删的那一类也不碰排除表里的会话', () => {
  /*
   * 这块目录既然不参与同步，别的机器上删掉它也不该反过来把本机这份删了——那会让一个"只是没同步"的
   * 配置项变成一次真删除。
   */
  const plan = planOf({
    local: [sessionOf('gone', 'E:/R9000X/gone')],
    remote: libraryWithTombstone('gone', 2000),
    sessionMeta: () => ({ blank: false, lastMessageAt: 1000 }),
    excludeWorkspaces: ['E:/R9000X'],
  })
  assert.deepEqual(plan.deleted, [], '不跟着删')
  assert.deepEqual(plan.deletedIds, [])
  assert.deepEqual(plan.excluded, ['gone'])
})

// ── 整理远端的判据 ───────────────────────────────────────────────────────────

/** 两台机器各一格：a 那格的条目在 b 那格有一份一样的或更全的副本，照常理该被整理掉。 */
function tidyLibrary(): RemoteLibrary {
  const entry = (id: string, sha: string, bytes: number, cwd?: string): Omit<RemoteSessionEntry, 'machine'> => ({
    id,
    createdAt: 1,
    files: [{ version: 4, bytes, sha256: sha }],
    ...(cwd === undefined ? {} : { cwd }),
  })
  return {
    machines: ['robot-0', 'robot-a'],
    entries: new Map(),
    indexes: new Map([
      [
        machineDirName('robot-a'),
        {
          machineId: 'robot-a',
          entries: [
            entry('dup-excluded', 'same', 100, 'E:/R9000X/a'),
            entry('superseded-excluded', 'old', 100, 'E:/R9000X/b'),
            entry('by-id', 'same', 100, 'E:/elsewhere/c'),
            entry('dup-normal', 'same', 100, 'E:/BaiduSyncdisk/DSH-Sync/d'),
            entry('superseded-normal', 'old', 100, 'E:/R9000X-backup/e'),
          ],
        },
      ],
      [
        machineDirName('robot-0'),
        {
          machineId: 'robot-0',
          entries: [
            entry('dup-excluded', 'same', 100),
            entry('superseded-excluded', 'new', 200),
            entry('by-id', 'same', 100),
            entry('dup-normal', 'same', 100),
            entry('superseded-normal', 'new', 200),
          ],
        },
      ],
    ]),
    problems: [],
  }
}

test('整理远端：排除表里的会话不改也不删，哪怕别的机器有一模一样或更全的副本', () => {
  const library = tidyLibrary()
  const options = { excludeWorkspaces: ['E:/R9000X'], caseInsensitivePaths: false }
  const plan = planTidy(library, 'robot-a', options)
  assert.deepEqual(
    plan.entries.map((item) => [item.id, item.reason]),
    [
      ['by-id', 'duplicate'],
      ['dup-normal', 'duplicate'],
      ['superseded-normal', 'superseded'],
    ],
    '只有不在排除目录里的照常整理；E:/R9000X/a、/b 跳过，邻居 R9000X-backup 不跳过',
  )
  assert.equal(plan.entries.some((item) => item.id === 'dup-excluded' || item.id === 'superseded-excluded'), false)
  // 同一次去重与比较都按调用方给的平台判据，不让两边各用一套。
  const windows = planTidy(library, 'robot-a', {
    excludeWorkspaces: ['e:/r9000x'],
    caseInsensitivePaths: true,
  })
  assert.deepEqual(
    windows.entries.map((item) => item.id),
    ['by-id', 'dup-normal', 'superseded-normal'],
    'Windows 上写法大小写不同照样认得出是同一个目录',
  )
})

test('整理远端：这一轮被明定为排除的会话 id 也不动，即便索引条目的 cwd 不在排除表里', () => {
  const library = tidyLibrary()
  const plan = planTidy(library, 'robot-a', {
    excludeIds: new Set(['by-id']),
    caseInsensitivePaths: false,
  })
  assert.deepEqual(
    plan.entries.map((item) => item.id),
    ['dup-excluded', 'superseded-excluded', 'dup-normal', 'superseded-normal'],
  )
  assert.equal(plan.entries.some((item) => item.id === 'by-id'), false)
})

test('整理远端：不设排除时判据与原来一致', () => {
  const plan = planTidy(tidyLibrary(), 'robot-a', { caseInsensitivePaths: false })
  assert.deepEqual(
    plan.entries.map((item) => [item.id, item.reason]),
    [
      ['dup-excluded', 'duplicate'],
      ['superseded-excluded', 'superseded'],
      ['by-id', 'duplicate'],
      ['dup-normal', 'duplicate'],
      ['superseded-normal', 'superseded'],
    ],
  )
})
