// WebDAV 同步：计划是纯计算，应用打一个真的 假的 WebDAV 服务（两台假机器各一个库）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, utimesSync } from 'node:fs'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'

import { decompress } from 'fzstd'

import type { AttachmentRef } from '../../../src/shared/attachments.ts'
import { isImportedSessionLog } from '../../../src/shared/attachments.ts'
import { createDavClient, type DavPort } from '../../../src/operations/sync/dav.ts'
import { scanAllAsync, type DiscoveredSession } from '../../../src/shared/library/discovery.ts'
import { readManifest } from '../../../src/shared/journal.ts'
import { sessionDir } from '../../../src/shared/paths.ts'
import { projectKey } from '../../../src/shared/project-key.ts'
import { mainDirectoryOf, workspaceStartingIn, readRegistry, writeRegistryAtomic } from '../../../src/shared/registry.ts'
import {
  SYNC_INDEX_FILE,
  SYNC_INDEX_UNIT,
  SYNC_INDEX_VERSION,
  machineDirName,
  attachmentRefsOfFiles,
  contentFingerprint,
  contentFingerprintChunked,
  createAttachmentRefCache,
  createFingerprintCache,
  SYNC_NAMESPACE_DIR,
  fileFingerprint,
  normalizeMapping,
  parseIndex,
  collectLeftovers,
  planSync,
  planTidy,
  prepareSync,
  replanPrepared,
  readRemoteLibrary,
  relation,
  SYNC_ATTACHMENTS_DIR,
  remoteAttachmentPath,
  remoteBundlePath,
  remoteIndexPath,
  remotePlacements,
  removeRemoteCopies,
  runSync,
  runTidy,
  syncPrepared,
  testSyncConnection,
  type FileFingerprint,
  type RemoteLibrary,
  type RemoteSessionEntry,
  type SyncDeps,
  type SyncProgress,
  type SyncSettings,
  type SyncDecision,
  type ContentRelation,
} from '../../../src/operations/sync/sync.ts'
import type { DiffRelation } from '../../../src/operations/sync/session-diff.ts'
import { createRepoLocationCache, type GitRunner } from '../../../src/shared/repo.ts'
import type { DecodeAll, SessionHeader, WorkspaceRegistryState } from '../../../src/shared/types.ts'
import { encodeRawFrame } from '../../../src/shared/log/zstd-frame.ts'
import { attachmentRefCache } from '../../../src/operations/sync/attachments.ts'
import { attachmentEvent, attachmentIdOf, assistantSourceEvent, makeAttachmentStore } from '../../fixtures/attachment-fixture.ts'
import { BUNDLE_MIN_FORMAT_VERSION, buildBundle, readBundle } from '../../../src/operations/transfer/transfer.ts'
import { putRemoteSession, startDavFixture, type DavFixture } from '../../fixtures/dav-fixture.ts'
import { fakeHost } from '../../fixtures/fake-host.ts'
import { sandboxDir } from '../../fixtures/sandbox.ts'
import { workspaceTables } from '../../fixtures/registry.ts'

const decodeAll: DecodeAll = (buf: Uint8Array): string => Buffer.from(decompress(buf)).toString('utf8')
const SANDBOX = sandboxDir('sync')

// ── 假机器 ────────────────────────────────────────────────────────────────

interface Machine {
  base: string
  cwd: string
  sessionsRoot: string
  registryPath: string
}

/** 造一台机器：一个真实存在的工作区目录、一个空的会话库、一份登记了它的注册表。 */
function makeMachine(name: string): Machine {
  const base = join(SANDBOX, name)
  rmSync(base, { recursive: true, force: true })
  const cwd = join(base, 'proj')
  mkdirSync(cwd, { recursive: true })
  const sessionsRoot = join(base, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })
  const registryPath = join(base, 'workspace.json')
  const registry: WorkspaceRegistryState = {
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: {}, environments: {} },
  }
  writeRegistryAtomic(registryPath, registry)
  return { base, cwd, sessionsRoot, registryPath }
}

/** 往一台机器的库里写一条会话（格式与宿主写的一致：多帧 zstd 的 raw block）。 */
function writeSession(
  machine: Machine,
  id: string,
  createdAt: number,
  options: {
    title?: string
    cwd?: string
    eventLines?: string[]
    parentSession?: string
    origin?: 'subagent' | 'side'
  } = {},
): void {
  const header: SessionHeader = {
    type: 'session',
    version: 4,
    id,
    createdAt,
    cwd: options.cwd ?? machine.cwd,
    isSeeded: false,
    delegationDepth: 0,
    ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
  }
  const lines = [JSON.stringify(header), JSON.stringify({ type: 'user/message', seq: 0, data: {} })]
  // 引用附件的那些行由调用方给（见 test/fixtures/attachment-fixture.ts 的 `attachmentEvent()`）：日志正文的形状
  // 是宿主那边的事，这一层只管把它写进这一代日志里。
  lines.push(...(options.eventLines ?? []))
  if (options.title !== undefined) {
    lines.push(JSON.stringify({ type: 'session/title', seq: 1, data: { title: options.title, source: { kind: 'fallback' } } }))
  }
  const dir = sessionDir(machine.sessionsRoot, header.cwd, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map((line) => encodeRawFrame(`${line}\n`))))
}

/**
 * 给一条已有会话再加一代日志（宿主续写会话就是这个形状：同一个目录里多一个 `session.vN`）。
 *
 * `event` 缺席就是"只有 header"那一代；给了就多一帧——两边各自续写、内容不同，靠它造出**真正分叉**
 * 的两份（只有 cwd 不同的两份会被内容指纹认成同一份，那是刻意的）。
 */
function addGeneration(machine: Machine, id: string, version: number, event?: string): void {
  const dir = sessionDir(machine.sessionsRoot, machine.cwd, id)
  const header: SessionHeader = {
    type: 'session',
    version,
    id,
    createdAt: 1000,
    cwd: machine.cwd,
    isSeeded: false,
    delegationDepth: 0,
  }
  const frames = [encodeRawFrame(JSON.stringify(header)), encodeRawFrame('\n')]
  if (event !== undefined) frames.push(encodeRawFrame(`${event}\n`))
  writeFileSync(join(dir, `session.v${version}.jsonl.zstd`), Buffer.concat(frames))
}


/** 宿主续写：往当前最高代次日志追加一帧（同一个 `session.vN` 文件变长，不是多一个代次）。 */
async function appendToLatest(machine: Machine, id: string, event: string): Promise<void> {
  const session = (await scanAllAsync(machine.sessionsRoot, decodeAll)).find((item) => item.id === id)
  assert.ok(session !== undefined, `找不到会话 ${id}`)
  const file = [...session.files].sort((left, right) => right.version - left.version)[0]
  assert.ok(file !== undefined, `会话 ${id} 没有日志`)
  writeFileSync(file.path, Buffer.concat([readFileSync(file.path), encodeRawFrame(`${event}\n`)]))
}

/** 这台机器的同步设置。 */
function settings(machine: Machine, overrides: Partial<SyncSettings> = {}): SyncSettings {
  return { url: '', machineId: 'robot-a', mapping: {}, ...overrides }
}

/** 跑一次同步时可以换掉的几样（见 `syncDepsOf()`）。 */
interface SyncTestOptions {
  titles?: Record<string, string>
  git?: GitRunner
  onProgress?: (event: SyncProgress) => void
  /** 读宿主投影缓存那两件事（空白与最后活动时间）；缺省什么都不知道（与没挂投影缓存的宿主一样）。 */
  sessionMeta?: SyncDeps['sessionMeta']
  /** 扫本机那一趟读的投影记录；同时给 `sessionMeta` 时以扫描读到的这份为准。 */
  projection?: SyncDeps['projection']
  /** 宿主内存里活着的会话。 */
  liveSessionIds?: () => ReadonlySet<string>
  /** 宿主那套"改注册表"的动作（见 src/shared/host/take-effect.ts）；缺省 = 这个宿主没有这个能力。 */
  hostRegistry?: SyncDeps['hostRegistry']
  /** 宿主那套"补投影检查点"的服务（见 src/shared/host/checkpoint-warm.ts）；缺省 = 这个宿主补不了。 */
  hostCheckpoints?: SyncDeps['hostCheckpoints']
  /** 备份根目录（缺省 `machine.base/backups`）；指向坏位置可以验"备份不成功就一条都不动"。 */
  backupRoot?: string
  /** 宿主的附件库端口（缺省 = 这个宿主没有附件服务，见 `SyncDeps.attachments`）。 */
  attachments?: SyncDeps['attachments']
  /** 这次是只推不拉那一路（自动推送那条，见 `SyncDeps.pushOnly`）。 */
  pushOnly?: boolean
  /** 宿主的官方删除接口；缺省用假宿主，给 `() => undefined` = 这个宿主删不了。 */
  sessionDeletion?: SyncDeps['sessionDeletion']
  /** 两边各自写过时的裁决（会话 id → 正本）。 */
  decisions?: ReadonlyMap<string, SyncDecision>
  /** 应用这次要不要顺手整理自己那一格（见 `planTidy()`）。 */
  tidy?: boolean
}

/** 造一次同步的依赖（界面与工具层注入的那一套）。 */
function syncDepsOf(
  machine: Machine,
  dav: ReturnType<typeof createDavClient>,
  config: SyncSettings,
  options: SyncTestOptions = {},
): SyncDeps {
  return {
    dav,
    settings: config,
    sessionsRoot: machine.sessionsRoot,
    registryPath: machine.registryPath,
    backupRoot: options.backupRoot ?? join(machine.base, 'backups'),
    decodeAll,
    ...(options.titles === undefined ? {} : { resolveTitle: ({ id }: { id: string }) => options.titles?.[id] }),
    ...(options.git === undefined ? {} : { git: options.git }),
    ...(options.sessionMeta === undefined ? {} : { sessionMeta: options.sessionMeta }),
    ...(options.projection === undefined ? {} : { projection: options.projection }),
    ...(options.liveSessionIds === undefined ? {} : { liveSessionIds: options.liveSessionIds }),
    ...(options.hostRegistry === undefined ? {} : { hostRegistry: options.hostRegistry }),
    ...(options.hostCheckpoints === undefined ? {} : { hostCheckpoints: options.hostCheckpoints }),
    ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
    ...(options.pushOnly === undefined ? {} : { pushOnly: options.pushOnly }),
    sessionDeletion: options.sessionDeletion ?? fakeHost({ ...machine, decodeAll }).sessionDeletion,
    pluginVersion: '0.0.1-test',
    now: () => new Date('2026-10-01T00:00:00.000Z'),
  }
}

/** 用一台机器的库跑一次同步。 */
async function syncMachine(
  machine: Machine,
  dav: ReturnType<typeof createDavClient>,
  config: SyncSettings,
  options: SyncTestOptions & { apply: boolean },
): Promise<Awaited<ReturnType<typeof runSync>>> {
  return runSync(syncDepsOf(machine, dav, config, options), {
    apply: options.apply,
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.decisions === undefined ? {} : { decisions: options.decisions }),
    ...(options.tidy === undefined ? {} : { tidy: options.tidy }),
  })
}

/**
 * 只留**写入磁盘**那两段的进度（拉 / 推）。
 *
 * 算计划的三段（扫本机 / 读远端索引 / 比对内容）每次都报，`planPhases()` 单看它们——两者混在
 * 一起比，任何一处改动都会让另一处的失败信息看不出说的是谁。
 */
function writePhases(events: readonly SyncProgress[]): string[] {
  return events
    .filter((event) => event.phase === 'pull' || event.phase === 'push')
    .map((event) => `${event.phase} ${event.done}/${event.total}`)
}

/** 只留附件对象那一段的进度（`progress.attach`，推 / 拉 / 补对象三处共用同一个相位名）。 */
function attachPhases(events: readonly SyncProgress[]): string[] {
  return events.filter((event) => event.phase === 'attach').map((event) => `attach ${event.done}/${event.total}`)
}

/** 只留算计划那三段的进度。 */
function planPhases(events: readonly SyncProgress[]): string[] {
  return events
    .filter(
      (event) =>
        event.phase === 'scan' || event.phase === 'remote' || event.phase === 'repo' || event.phase === 'compare',
    )
    .map((event) => `${event.phase} ${event.done}/${event.total}`)
}

test('scanAllAsync：进度分母是"这次要尝试的条目数"，跨项目目录也是同一个分母', async () => {
  // 分母数少了（比如只数真会话）进度条会停在 33%；数多了又永远走不到头；而**按项目目录分别报**
  // 会让进度条每换一个目录就跳回 0。这里的库跨两个项目目录：A 里两条会话 + 一个只有临时文件的
  // 目录 + 一个普通文件（4 个条目），B 里一条会话（1 个条目）——分母是 5，一条条数到 4。
  const machine = makeMachine('scan-progress')
  try {
    writeSession(machine, 'one', 1000)
    writeSession(machine, 'two', 2000)
    const elsewhere = join(machine.base, 'other')
    mkdirSync(elsewhere, { recursive: true })
    writeSession(machine, 'three', 3000, { cwd: elsewhere })
    const projectDir = dirname(sessionDir(machine.sessionsRoot, machine.cwd, 'one'))
    mkdirSync(join(projectDir, 'half-written'), { recursive: true })
    writeFileSync(join(projectDir, 'stray.txt'), 'not a session')

    const seen: string[] = []
    const sessions = await scanAllAsync(machine.sessionsRoot, decodeAll, {
      onProgress: (done, total) => seen.push(`${done}/${total}`),
    })
    // 目录遍历顺序由文件系统给，所以只钉形状：每条报一次、分母不变、done 从 0 数到 total - 1。
    assert.deepEqual(
      seen.map((entry) => entry.split('/')[1]),
      ['5', '5', '5', '5', '5'],
      '分母是整库要尝试的条目数（跨项目目录累加，含那两个不成会话的条目）',
    )
    assert.deepEqual(
      seen.map((entry) => Number(entry.split('/')[0])),
      [0, 1, 2, 3, 4],
      'done 从 0 数起：事件发在开始处理那一条之前（与同步那两段同一个标准）',
    )
    assert.equal(sessions.length, 3, '不成会话的条目只是让进度走一格，不进结果')
  } finally {
    rmSync(machine.base, { recursive: true, force: true })
  }
})

/** 读一条日志的首帧（header）。 */
function readHeader(machine: Machine, cwd: string, id: string): SessionHeader {
  const buf = readFileSync(join(sessionDir(machine.sessionsRoot, cwd, id), 'session.v4.jsonl.zstd'))
  const [first] = decodeAll(buf).split('\n')
  return JSON.parse(first ?? '{}') as SessionHeader
}

/** 把一条路径登记成工作区（"我在这台机器上打开过这个项目"）。 */
function registerWorkspace(machine: Machine, path: string): void {
  const registry = readRegistry(machine.registryPath)
  const id = 'ws-1'
  const at = new Date(1000).toISOString()
  registry.tables = workspaceTables({ [id]: { path, title: 'proj', sessionIds: [], createdAt: at, updatedAt: at } })
  registry.global.workspaceIds = [id]
  writeRegistryAtomic(machine.registryPath, registry)
}

/** 假的 git：按目录回答"这里的仓库是什么"，省得测试真去建仓库。 */
function fakeGit(answers: Record<string, { root: string; url: string }>): GitRunner {
  return async (args, cwd) => {
    const answer = answers[cwd]
    if (answer === undefined) throw new Error(`不是仓库：${cwd}`)
    if (args[0] === 'rev-parse') return `${answer.root}\n`
    if (args[0] === 'remote') return 'origin\n'
    if (args[0] === 'config') return `${answer.url}\n`
    throw new Error(`unexpected ${args.join(' ')}`)
  }
}

// ── 计划（纯计算） ────────────────────────────────────────────────────────

function fp(version: number, sha: string, bytes = 10): FileFingerprint {
  return { version, bytes, sha256: sha }
}

/**
 * 造一条发现出来的会话（只填计划用得上的那几个字段）。
 * @param entries `[sha, 代次]`，配合假哈希用。
 */
function fakeSession(id: string, entries: Array<[string, number]>, title?: string): DiscoveredSession {
  const createdAt = 1000
  return {
    dirName: `~${id}`,
    dir: `/sessions/${id}`,
    id,
    cwd: '/opt/work/proj',
    createdAt,
    version: 4,
    header: { type: 'session', version: 4, id, createdAt, cwd: '/opt/work/proj', isSeeded: false, delegationDepth: 0 },
    files: entries.map(([sha, version]) => ({
      name: `session.v${version}.jsonl.zstd`,
      path: `${sha}@${version}`,
      version,
      compression: 'zstd',
      bytes: 1,
    })),
    ...(title === undefined ? {} : { title }),
  }
}

function remoteOf(
  entries: Array<{
    machine: string
    id: string
    cwd?: string
    title?: string
    createdAt?: number
    /** 索引里记的最后一枚钟（版本 3 写它；跨机器比"谁更新"用）。 */
    lastActiveAt?: number
    /** 版本 2 那枚钟（最后一次提问）——读的一侧仍然认。 */
    lastPromptAt?: number
    files: FileFingerprint[]
    repo?: string
    repoPath?: string
  }>,
): RemoteLibrary {
  const map = new Map<string, RemoteSessionEntry>()
  const indexes = new Map<string, { machineId: string; entries: Array<Omit<RemoteSessionEntry, 'machine'>> }>()
  for (const entry of entries) {
    const { machine, createdAt, ...rest } = entry
    const full = { ...rest, createdAt: createdAt ?? 0 }
    map.set(entry.id, { ...full, machine })
    const index = indexes.get(machine) ?? { machineId: machine, entries: [] }
    index.entries.push(full)
    indexes.set(machine, index)
  }
  return { machines: [...indexes.keys()].sort(), entries: map, indexes, problems: [] }
}

test('sync：远端路径的第一层是插件命名空间，机器格在它下面', () => {
  assert.equal(remoteIndexPath('robot-a'), 'dsh-session-manager/robot-a/index.json')
  assert.equal(remoteBundlePath('robot-a', 'session-a'), 'dsh-session-manager/robot-a/session-a.dshsess')
  // 机器名不是安全路径段时按 encodeSegment 编码（与宿主目录名的标准一致）
  assert.equal(remoteIndexPath('robot/a'), 'dsh-session-manager/robot~002Fa/index.json')
})

test('sync：映射归一化去掉结尾斜杠，空值与重名如实报', () => {
  const { mapping, problems } = normalizeMapping({
    '/home/a/dev/proj/': '/opt/work/proj/',
    '  /srv/x  ': '  /srv/y  ',
    '': '/nowhere',
    '/empty': '   ',
    '/dup/': '/one',
    '/dup': '/two',
  })
  assert.deepEqual(
    [...mapping.entries()],
    [
      ['/home/a/dev/proj', '/opt/work/proj'],
      ['/srv/x', '/srv/y'],
      ['/dup', '/one'],
    ],
  )
  assert.equal(problems.length, 3)
  assert.match(problems.join('\n'), /空的来源路径/)
  assert.match(problems.join('\n'), /目标是空路径/)
  assert.match(problems.join('\n'), /出现了两次/)
})

test('sync：relation 区分一致 / 本机领先 / 远端领先 / 分叉', () => {
  const v0 = fp(0, 'a')
  const v1 = fp(1, 'b')
  const v1other = fp(1, 'c')
  assert.equal(relation([v0, v1], [v0, v1]), 'identical')
  assert.equal(relation([v0, v1], [v0]), 'local-ahead')
  assert.equal(relation([v0], [v0, v1]), 'remote-ahead')
  assert.equal(relation([v0, v1], [v0, v1other]), 'diverged')
  assert.equal(relation([v0, v1], [v0, fp(2, 'd')]), 'diverged')
})

test('sync：计划——远端独有要拉取，没有映射 / 目标不存在都跳过并说明', () => {
  const dirs = new Set(['/opt/work/proj'])
  const plan = planSync({
    local: [],
    remote: remoteOf([
      { machine: 'robot-a', id: 's1', cwd: '/home/a/dev/proj', files: [fp(0, 'a')] },
      { machine: 'robot-a', id: 's2', cwd: '/home/other/proj', files: [fp(0, 'b')] },
      { machine: 'robot-a', id: 's3', files: [fp(0, 'c')] },
      { machine: 'robot-a', id: 's4', cwd: '/gone/proj', files: [fp(0, 'd')] },
    ]),
    mapping: new Map([
      ['/home/a/dev/proj', '/opt/work/proj'],
      ['/gone/proj', '/opt/gone'],
    ]),
    isDirectory: (path) => dirs.has(path),
  })
  assert.deepEqual(plan.pullIds, ['s1', 's3'])
  assert.deepEqual(
    plan.pull.map((entry) => `${entry.id}:${entry.action}`),
    ['s1:create', 's2:skip', 's3:create', 's4:skip'],
  )
  assert.equal(plan.pull[0]?.toCwd, '/opt/work/proj')
  assert.match(plan.pull[1]?.reason ?? '', /没有 \/home\/other\/proj → 本机的同步映射/)
  assert.match(plan.pull[3]?.reason ?? '', /目标目录不存在/)
  assert.equal(plan.ok, false, '映射指到不存在的目录是阻塞问题')
  assert.match(plan.problems.join('\n'), /但那不是一个存在的目录/)
  assert.equal(plan.bytesIn, 20, 's1 与 s3 各 10 字节')
})

test('sync：计划——本机独有要推送，本机领先重推，远端领先覆盖本机，判不出高下的分叉不动', () => {
  // 计划阶段只为"两边都有"的会话算指纹，所以这里的假哈希把 sha 编进文件路径里：
  // `path` 是 `sha@version`，`fakeHash` 再把它拆回来。
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  const plan = planSync({
    local: [
      fakeSession('only-local', [['x', 0]], '本机独有'),
      fakeSession('behind', [['a', 0], ['b', 1]]),
      fakeSession('same', [['a', 0]]),
      fakeSession('ahead', [['a', 0]]),
      fakeSession('fork', [['a', 0], ['zzz', 1]]),
    ],
    remote: remoteOf([
      { machine: 'robot-b', id: 'behind', cwd: '/home/b/proj', files: [fp(0, 'a')] },
      { machine: 'robot-b', id: 'same', cwd: '/home/b/proj', files: [fp(0, 'a')] },
      { machine: 'robot-b', id: 'ahead', cwd: '/home/b/proj', files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'fork', cwd: '/home/b/proj', files: [fp(0, 'a'), fp(1, 'b')] },
    ]),
    mapping: new Map(),
    hashFile: fakeHash,
  })
  assert.deepEqual(plan.pushIds.sort(), ['behind', 'only-local'])
  const byId = new Map(plan.push.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('only-local')?.action, 'upload')
  assert.equal(byId.get('only-local')?.title, '本机独有')
  assert.equal(byId.get('behind')?.action, 'update', '本机严格领先 → 重新推送刷新')
  assert.equal(byId.get('same')?.action, 'skip')
  // 远端领先是**结构性**的（本机这份确实是它的前缀，不必比时间）：不留在推送表里，改走覆盖本机那条路。
  assert.equal(byId.get('ahead'), undefined, '远端领先不再只是"不动"一行')
  const replaced = plan.pull.find((entry) => entry.id === 'ahead')
  assert.equal(replaced?.action, 'replace')
  assert.equal(replaced?.code, 'remote-ahead')
  assert.equal(replaced?.fromCwd, '/home/b/proj')
  assert.equal(replaced?.toCwd, '/opt/work/proj', '覆盖时留在本机这条自己的目录里，不跟远端那条路径走')
  // 分叉且一边都没有活动时间（老索引 / 没挂投影缓存）→ 退回旧标准：两条都不动。
  assert.equal(byId.get('fork')?.action, 'skip')
  assert.match(byId.get('fork')?.reason ?? '', /各自写了对方没有的条目/)
  assert.match(byId.get('fork')?.reason ?? '', /判不出谁更新/)
  assert.deepEqual(plan.pullIds, ['ahead'], '会拉取的两类：新建（这里没有）与覆盖本机')
  assert.deepEqual(plan.blank, [], '没有投影缓存时谁都不算空白（宁可不判）')
})

test('sync：计划——裁决把真分叉改写成 keep-local / keep-remote，只留选中的那一侧', () => {
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  const input = {
    local: [fakeSession('fork', [['a', 0], ['mine', 1]])],
    remote: remoteOf([{ machine: 'robot-b', id: 'fork', cwd: '/home/b/proj', files: [fp(0, 'a'), fp(1, 'theirs')] }]),
    mapping: new Map<string, string>(),
    hashFile: fakeHash,
  }
  const local = planSync({ ...input, decisions: new Map([['fork', 'keep-local']]) })
  assert.deepEqual(local.pullIds, [])
  assert.equal(local.pushIds.length, 1)
  assert.equal(local.push[0]?.code, 'keep-local')
  assert.equal(local.push[0]?.action, 'update')
  assert.equal(local.push[0]?.keepLoser, undefined, '选单边不留另一份')
  assert.match(local.push[0]?.reason ?? '', /只保留本机这份/)

  const remote = planSync({ ...input, decisions: new Map([['fork', 'keep-remote']]) })
  assert.deepEqual(remote.pushIds, [])
  assert.deepEqual(remote.pullIds, ['fork'])
  assert.equal(remote.pull[0]?.code, 'keep-remote')
  assert.equal(remote.pull[0]?.action, 'replace')
  assert.equal(remote.pull[0]?.keepLoser, undefined, '选单边不留另一份')
  assert.match(remote.pull[0]?.reason ?? '', /只保留 robot-b 那份/)
})

test('sync：计划——keep-both 按最后活动时间定谁占原 id，判不出或远端写不进去地时归本机', () => {
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  const input = {
    local: [fakeSession('fork', [['a', 0], ['mine', 1]])],
    remote: remoteOf([
      {
        machine: 'robot-b',
        id: 'fork',
        cwd: '/home/b/proj',
        lastActiveAt: 2000,
        files: [fp(0, 'a'), fp(1, 'theirs')],
      },
    ]),
    mapping: new Map<string, string>(),
    hashFile: fakeHash,
  }
  const decided = (meta?: { lastPromptAt?: number }, live = false) =>
    planSync({
      ...input,
      decisions: new Map([['fork', 'keep-both']]),
      ...(meta === undefined ? {} : { sessionMeta: () => meta }),
      ...(live ? { isLive: () => true } : {}),
    })

  // 本机更晚：本机占原 id，远端那份落成新会话。
  const localNewer = decided({ lastPromptAt: 5000 })
  assert.equal(localNewer.push[0]?.code, 'keep-local')
  assert.equal(localNewer.push[0]?.keepLoser, true)
  assert.match(localNewer.push[0]?.reason ?? '', /两份都保留：本机这份更晚/)

  // 远端更晚、这次落得下来：远端占原 id，本机那份落成新会话。
  const remoteNewer = decided({ lastPromptAt: 1000 })
  assert.equal(remoteNewer.pull[0]?.code, 'keep-remote')
  assert.equal(remoteNewer.pull[0]?.keepLoser, true)
  assert.match(remoteNewer.pull[0]?.reason ?? '', /两份都保留：robot-b 那份更晚/)

  // 判不出谁更晚（两边都没有那枚钟）：由本机占。
  const unknown = decided()
  assert.equal(unknown.push[0]?.code, 'keep-local')
  assert.equal(unknown.push[0]?.keepLoser, true)
  assert.match(unknown.push[0]?.reason ?? '', /比不出哪份更晚/)

  // 远端更晚但它正开着（写不进去地）：改由本机占，并说清为什么。
  const blocked = decided({ lastPromptAt: 1000 }, true)
  assert.equal(blocked.push[0]?.code, 'keep-local')
  assert.equal(blocked.push[0]?.keepLoser, true)
  assert.match(blocked.push[0]?.reason ?? '', /写不进去地/)
})

test('sync：计划——两边各自写过时比最后活动时间；空白会话不上传', () => {
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  // 本机这份：v1 与远端不同（各自写过），时间由这个表给。
  const divergedLocal = [['a', 0], ['zzz', 1]] as Array<[string, number]>
  const meta = new Map<string, { blank?: boolean; lastPromptAt?: number; lastMessageAt?: number }>([
    ['local-newer', { lastPromptAt: 5000 }],
    ['remote-newer', { lastPromptAt: 1000 }],
    ['tie', { lastPromptAt: 3000 }],
    // 两枚钟各说各的：**取晚的那枚**。下面这几条正是"提问时间一样、本机后来又跑了几轮"那个局面
    // （只比提问时间的话，这样的会话永远判不出来）。
    ['fine-local', { lastPromptAt: 3000, lastMessageAt: 8000 }],
    ['fine-remote', { lastPromptAt: 3000, lastMessageAt: 4000 }],
    ['fine-tie', { lastPromptAt: 3000, lastMessageAt: 3000 }],
    ['legacy-clock', { lastMessageAt: 5000 }],
    ['unknown-local', {}],
    ['blank-local', { blank: true }],
    ['blank-identical', { blank: true }],
    ['blank-behind', { blank: true }],
    ['blank-only', { blank: true }],
  ])
  const plan = planSync({
    local: [
      fakeSession('local-newer', divergedLocal),
      fakeSession('remote-newer', divergedLocal),
      fakeSession('tie', divergedLocal),
      fakeSession('fine-local', divergedLocal),
      fakeSession('fine-remote', divergedLocal),
      fakeSession('fine-tie', divergedLocal),
      fakeSession('legacy-clock', divergedLocal),
      fakeSession('unknown-local', divergedLocal),
      fakeSession('unknown-remote', divergedLocal),
      fakeSession('blank-local', divergedLocal),
      fakeSession('blank-identical', [['a', 0]]),
      fakeSession('blank-behind', divergedLocal),
      fakeSession('blank-only', [['a', 0], ['b', 1]]),
    ],
    remote: remoteOf([
      { machine: 'robot-b', id: 'local-newer', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'remote-newer', cwd: '/home/b/proj', lastPromptAt: 9000, files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'tie', cwd: '/home/b/proj', lastActiveAt: 3000, files: [fp(0, 'a'), fp(1, 'b')] },
      // 远端那枚钟就只有 3000：本机细的那枚（8000）更晚 → 本机更新
      { machine: 'robot-b', id: 'fine-local', cwd: '/home/b/proj', lastActiveAt: 3000, files: [fp(0, 'a'), fp(1, 'b')] },
      // 本机细的那枚 4000 仍早于远端 9000 → 远端更新
      { machine: 'robot-b', id: 'fine-remote', cwd: '/home/b/proj', lastActiveAt: 9000, files: [fp(0, 'a'), fp(1, 'b')] },
      // 两枚都撞上远端那枚 → 判不出高下（不去猜）
      { machine: 'robot-b', id: 'fine-tie', cwd: '/home/b/proj', lastActiveAt: 3000, files: [fp(0, 'a'), fp(1, 'b')] },
      // 版本 2 的格子只有 lastPromptAt：拿它当活动时间，本机 5000 更晚
      { machine: 'robot-b', id: 'legacy-clock', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'unknown-local', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a'), fp(1, 'b')] },
      // 老索引：没有 lastPromptAt 这一项
      { machine: 'robot-b', id: 'unknown-remote', cwd: '/home/b/proj', files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'blank-local', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a'), fp(1, 'b')] },
      { machine: 'robot-b', id: 'blank-identical', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a')] },
      { machine: 'robot-b', id: 'blank-behind', cwd: '/home/b/proj', lastPromptAt: 1000, files: [fp(0, 'a')] },
    ]),
    mapping: new Map(),
    hashFile: fakeHash,
    sessionMeta: (session) => meta.get(session.id),
  })
  const byId = new Map(plan.push.map((entry) => [entry.id, entry]))

  // 本机更晚 → 重新推送自己这一格
  assert.equal(byId.get('local-newer')?.action, 'update')
  assert.equal(byId.get('local-newer')?.code, 'local-newer')
  assert.equal(byId.get('local-newer')?.machine, 'robot-b')
  // 远端更晚 → 覆盖本机那份（代码与"远端领先"分开，界面上的整句不同）
  assert.equal(plan.pull.find((entry) => entry.id === 'remote-newer')?.action, 'replace')
  assert.equal(plan.pull.find((entry) => entry.id === 'remote-newer')?.code, 'remote-newer')
  // 两枚钟取晚的那枚：细的那枚分得出高下时照分（不管提问时间一不一样）
  assert.equal(byId.get('fine-local')?.code, 'local-newer', '本机细的那枚更晚 → 本机更新')
  assert.equal(plan.pull.find((entry) => entry.id === 'fine-remote')?.code, 'remote-newer', '远端更晚 → 覆盖本机')
  // 版本 2 的格子（只有提问时间）照旧能分高下：丢掉这枚等于让已经推送过的那些格子白瞎
  assert.equal(byId.get('legacy-clock')?.code, 'local-newer', '认版本 2 那枚钟')
  // 一样新 / 有一边读不到 → 两条都不动
  for (const id of ['tie', 'fine-tie', 'unknown-local', 'unknown-remote']) {
    assert.equal(byId.get(id)?.action, 'skip', id)
    assert.equal(byId.get(id)?.code, 'diverged', id)
    assert.match(byId.get(id)?.reason ?? '', /判不出谁更新|各自写了对方没有的条目/, id)
  }
  // 空白：本机没内容，远端有 → 以远端为准（走覆盖那条路，不推送）
  assert.equal(plan.pull.find((entry) => entry.id === 'blank-local')?.action, 'replace')
  assert.equal(plan.pull.find((entry) => entry.id === 'blank-local')?.code, 'blank-local')
  // 空白且两边内容一样 / 本机领先 → 不上传，只进 blank（"远端已经有这一份"那种行也不给）
  assert.equal(byId.get('blank-identical'), undefined)
  assert.equal(byId.get('blank-behind'), undefined)
  assert.deepEqual(plan.blank, ['blank-identical', 'blank-behind', 'blank-only'])
  assert.deepEqual(plan.pushIds.sort(), ['fine-local', 'legacy-clock', 'local-newer'])
  assert.deepEqual(plan.pullIds.sort(), ['blank-local', 'fine-remote', 'remote-newer'])
})

test('sync：索引解析宽容——坏 JSON / 缺 id / 没有代次都不炸整次同步', () => {
  const problems: string[] = []
  assert.equal(parseIndex('{不是 JSON', 'robot-a', problems), undefined)
  assert.match(problems.join('\n'), /不是合法 JSON/)

  const index = parseIndex(
    JSON.stringify({
      entries: [
        { files: [{ version: 0, bytes: 1, sha256: 'a' }] },
        { id: 'no-files', files: [] },
        { id: 'ok', cwd: '/home/a/proj', title: '标题', createdAt: 5, files: [{ version: 0, bytes: 3, sha256: 'b' }] },
      ],
    }),
    'robot-a',
    problems,
  )
  assert.deepEqual(
    index?.entries.map((entry) => entry.id),
    ['ok'],
  )
  assert.match(problems.join('\n'), /没有 id/)
  assert.match(problems.join('\n'), /没有任何代次记录/)

  // 删除记录（墓碑）：读得出来的留着，读不出来的跳过并说一句——不编一个时间（编出来的要么让活着的
  // 会话被删掉，要么让该删的复活）。
  const withTombstones = parseIndex(
    JSON.stringify({
      entries: [],
      deleted: [
        { id: 'gone-1', at: 1700000000000 },
        { id: 'bad-no-time' },
        { at: 1 },
      ],
    }),
    'robot-b',
    problems,
  )
  assert.deepEqual(withTombstones?.deleted, [{ id: 'gone-1', at: 1700000000000 }])
  assert.match(problems.join('\n'), /读不出来的删除记录/)
})

test('sync：索引的自描述字段与附件 id 要校验，坏值不参与同步', () => {
  const problems: string[] = []
  assert.equal(parseIndex('{}', 'robot-a', problems), undefined)
  assert.match(problems.join('\n'), /没有 entries 数组/)

  assert.equal(
    parseIndex(JSON.stringify({ unit: 'other-tool/sync', version: 3, entries: [] }), 'robot-a', problems),
    undefined,
  )
  assert.match(problems.join('\n'), /不是本插件的索引/)

  assert.equal(
    parseIndex(JSON.stringify({ unit: 'dsh-session-manager/sync', version: 99, entries: [] }), 'robot-a', problems),
    undefined,
  )
  assert.match(problems.join('\n'), /版本 99 不受支持/)

  const hex = 'a'.repeat(64)
  const index = parseIndex(
    JSON.stringify({
      unit: 'dsh-session-manager/sync',
      version: 3,
      entries: [
        {
          id: 'ok',
          files: [{ version: 0, bytes: 3, sha256: 'b' }],
          attachments: [
            { kind: 'image', id: 'sha256:../../outside' },
            { kind: 'image', id: `sha256:${hex}` },
          ],
        },
      ],
    }),
    'robot-a',
    problems,
  )
  assert.deepEqual(index?.entries[0]?.attachments, [{ kind: 'image', id: `sha256:${hex}` }])
})

test('readRemoteLibrary：各机器格的索引同时读，不按格子排队', async () => {
  const names = ['alpha', 'beta', 'gamma']
  let started = 0
  let releaseAll: (() => void) | undefined
  const allStarted = new Promise<void>((resolve) => {
    releaseAll = resolve
  })
  const index = (machine: string): Buffer =>
    Buffer.from(
      JSON.stringify({
        unit: SYNC_INDEX_UNIT,
        version: SYNC_INDEX_VERSION,
        machineId: machine,
        entries: [],
      }),
    )
  const dav: DavPort = {
    baseUrl: 'https://dav.example.com/dsh',
    list: async () => names.map((name) => ({ name, kind: 'collection' as const })),
    get: async (path) => {
      started += 1
      if (started === names.length) releaseAll?.()
      // 三台都开始读了才放行：串行实现会卡在这里，被下面的超时判红。
      await allStarted
      return index(path.split('/')[1] ?? '')
    },
    put: async () => {},
    delete: async () => {},
    ensure: async () => {},
    probe: async () => {
      throw new Error('这条用例不探测')
    },
  }
  let timeout: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error('索引读取没有并发：第一台还在等，后面的没开始')), 1000)
  })
  try {
    const library = await Promise.race([
      readRemoteLibrary(dav, { url: 'https://dav.example.com/dsh', machineId: 'alpha', mapping: {} }),
      guard,
    ])
    assert.deepEqual(library.machines, names)
    assert.equal(started, names.length, '三台都发起了读取')
    assert.deepEqual(library.problems, [])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
})

// ── 应用（真服务） ────────────────────────────────────────────────────────

test('sync：端到端——A 推送、B 拉取，cwd 改写成 B 的路径且注册表跟着登记', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 's1', 1000, { title: '第一条' })
    writeSession(a, 's2', 2000)
    writeSession(a, 's3', 3000, { cwd: join(a.base, 'elsewhere') }) // B 没有它的映射

    const pushed = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      titles: { s1: '第一条' },
    })
    assert.deepEqual(pushed.pushed.map((entry) => entry.id).sort(), ['s1', 's2', 's3'])
    assert.equal(pushed.indexWritten, true)
    assert.equal(pushed.registryWritten, false, '推送的那一侧不碰注册表')

    // 远端索引里带着标题与代次指纹
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.deepEqual(remote.machines, ['robot-a'])
    assert.equal(remote.entries.get('s1')?.title, '第一条')
    assert.equal(remote.entries.get('s2')?.files.length, 1)

    const bConfig = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const preview = await syncMachine(b, dav, bConfig, { apply: false })
    assert.deepEqual([...preview.plan.pullIds].sort(), ['s1', 's2'])
    assert.deepEqual(preview.plan.pushIds, [])
    assert.match(
      preview.plan.pull.find((entry) => entry.id === 's3')?.reason ?? '',
      /没有 .*elsewhere → 本机的同步映射/,
    )

    // 拉取会改注册表（把会话挂到目标工作区），写入磁盘之后把活儿交给宿主：整批只"重看磁盘"一次，
    // 而且必须在注册表写好之后——所以台账记的是"那一刻文件里的成员"。
    const reloads: string[] = []
    const hostWorkspaces = new Map<string, { id: string; path: string; sessionIds: string[] }>()
    let minted = 0
    const hostEntity = (id: string): { sessionIds: string[] } | undefined => hostWorkspaces.get(id)
    const hostPort: NonNullable<SyncDeps['hostRegistry']> = () => ({
      refreshIndex: async () => {
        const written = readRegistry(b.registryPath)
        const record = written.tables.workspaces[workspaceStartingIn(written, b.cwd) ?? '']
        reloads.push([...(record?.sessionIds ?? [])].sort().join(','))
      },
      ensureWorkspace: async (path: string) => {
        for (const rec of hostWorkspaces.values()) if (rec.path === path) return rec.id
        minted += 1
        const id = `ws-host-${minted}`
        hostWorkspaces.set(id, { id, path, sessionIds: [] })
        return id
      },
      attachSession: async (workspaceId: string, sessionId: string) => {
        const rec = hostEntity(workspaceId)
        if (rec !== undefined && !rec.sessionIds.includes(sessionId)) rec.sessionIds.push(sessionId)
      },
      detachSession: async (workspaceId: string, sessionId: string) => {
        const rec = hostEntity(workspaceId)
        if (rec !== undefined) rec.sessionIds = rec.sessionIds.filter((s) => s !== sessionId)
      },
      members: async (workspaceId: string) => [...(hostEntity(workspaceId)?.sessionIds ?? [])],
      removeWorkspace: async (workspaceId: string) => {
        hostWorkspaces.delete(workspaceId)
      },
    })
    // 同一次统一处理里还要请宿主把拉来的这两条折进投影检查点：它们从没在本机活过，侧边栏本来会显示"未命名"。
    const warmed: string[] = []
    const pulled = await syncMachine(b, dav, bConfig, {
      apply: true,
      hostRegistry: hostPort,
      hostCheckpoints: () => ({
        warm: async (sessionId: string) => {
          warmed.push(sessionId)
        },
      }),
    })
    assert.deepEqual(pulled.pulled.sort(), ['s1', 's2'])
    assert.equal(pulled.registryWritten, true)
    assert.equal(pulled.indexWritten, true, '拉取完也要写自己那一格（把所有自己的会话列出来）')
    assert.equal(pulled.effect?.kind, 'applied')
    assert.deepEqual(reloads, ['s1,s2'], '两条一起应用也只重看一次磁盘，且发生在注册表写入磁盘之后')
    assert.deepEqual([...warmed].sort(), ['s1', 's2'], '应用的两条各补一次')
    assert.equal(pulled.warm?.warmed, 2)

    // 应用位置与 cwd：按 B 的路径重新算项目目录
    for (const id of ['s1', 's2']) {
      assert.ok(existsSync(join(sessionDir(b.sessionsRoot, b.cwd, id), 'session.v4.jsonl.zstd')))
      assert.equal(readHeader(b, b.cwd, id).cwd, b.cwd)
    }
    assert.equal(existsSync(join(b.sessionsRoot, projectKey(a.cwd))), false, 'A 的项目目录不该在 B 上出现')

    // 注册表：B 上新建了指向本机路径的工作区，拉取来的会话登记在里面
    const registry = readRegistry(b.registryPath)
    const record = registry.tables.workspaces[workspaceStartingIn(registry, b.cwd) ?? '']
    assert.ok(record, 'B 上应当登记了目标工作区')
    assert.deepEqual([...record.sessionIds].sort(), ['s1', 's2'])
    assert.equal(registry.global.workspaceIds.length, 1)

    // 第二次同步：两边都不动
    const again = await syncMachine(b, dav, bConfig, { apply: true })
    assert.deepEqual(again.pulled, [])
    assert.deepEqual(again.pushed, [])
    assert.equal(again.effect, undefined, '这次没写注册表，就没有要交给宿主的东西')
    assert.equal(again.warm, undefined, '没落到本机任何一条：这一步根本没跑，不摆空结论')
    const aPlan = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: false })
    assert.deepEqual(aPlan.plan.pullIds, [])
    assert.deepEqual(aPlan.plan.pushIds, [])

    // 宿主没有那套动作（只有工具的前端 / 老版本）时如实回报"只能重启"，而不是假装已经接管。
    const c = makeMachine('robot-c')
    const noPort = await syncMachine(c, dav, settings(c, { machineId: 'robot-c', mapping: { [a.cwd]: c.cwd } }), { apply: true })
    assert.deepEqual(noPort.pulled.sort(), ['s1', 's2'])
    assert.equal(noPort.effect?.kind, 'unavailable')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// ── 不同步的工作区：应用之后远端留下什么 ────────────────────────────────────────

test('同步：被排除的工作区不再推拉，但已同步的条目留在自己索引里，别的机器照旧拉得到', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-exclude-keep') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('exclude-keep-a')
  const b = makeMachine('exclude-keep-b')
  const c = makeMachine('exclude-keep-c')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  const configA = settings(a, { machineId: 'robot-a' })
  const excludedA = settings(a, { machineId: 'robot-a', excludeWorkspaces: [a.cwd] })
  const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  const configC = settings(c, { machineId: 'robot-c', mapping: { [a.cwd]: c.cwd, [b.cwd]: c.cwd } })
  const cellA = join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-a'))
  try {
    // A 先把两条都同步出去；B 拉下来、把 s1 续写并推回去——B 那份比 A 那格的更全，照常理 A 整理时会删 s1。
    writeSession(a, 's1', 1000)
    writeSession(a, 's2', 1000)
    await syncMachine(a, dav, configA, { apply: true, git: gitNone })
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B 又写了一条"}}')
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })

    // A 现在把整个工作区排除掉，再同步并勾上整理。
    const outcome = await syncMachine(a, dav, excludedA, { apply: true, git: gitNone, tidy: true })
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.pulled, [], '排除之后不再拉别处的新版本')
    assert.deepEqual(outcome.pushed, [], '也不推')
    assert.equal(outcome.tidy?.removed, 0, '排除的条目不参与整理：不算被 B 那份取代')
    assert.equal(outcome.tidy?.orphans, 0, '留在索引里的条目不是孤儿')

    const remote = await readRemoteLibrary(dav, excludedA)
    assert.deepEqual(
      remote.indexes.get(machineDirName('robot-a'))?.entries.map((entry) => entry.id).sort(),
      ['s1', 's2'],
      '自己这格索引里两条都还在，没有被撤下来',
    )
    assert.equal(existsSync(join(cellA, 's1.dshsess')), true, '已交出去的包留在远端')
    assert.equal(existsSync(join(cellA, 's2.dshsess')), true)
    assert.equal(outcome.plan.excluded.sort().join(','), 's1,s2')

    // 一台还没拉过的新机器：从远端照旧能拿到这两条（s1 取 B 续写过的版本）。
    const fresh = await syncMachine(c, dav, configC, { apply: true, git: gitNone })
    assert.deepEqual(fresh.pulled.sort(), ['s1', 's2'], '已经同步过的版本别的机器依旧拉得到')
    assert.deepEqual(fresh.problems, [])
    assert.equal(existsSync(sessionDir(c.sessionsRoot, c.cwd, 's1')), true)
    assert.equal(existsSync(sessionDir(c.sessionsRoot, c.cwd, 's2')), true)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：被排除的会话不补传也不上传附件，去掉排除才照常补', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-exclude-attach') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('exclude-attach-a')
  const store = makeAttachmentStore('exclude-attach-store')
  const image = Buffer.from('被排除的工作区里的会话引用的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  const configA = settings(a, { machineId: 'robot-a' })
  const excludedA = settings(a, { machineId: 'robot-a', excludeWorkspaces: [a.cwd] })
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })

    // 老样子推一次（这个宿主没有附件服务）：日志与索引已上远端，共享库里没有对象。
    await syncMachine(a, dav, configA, { apply: true })
    assert.equal(existsSync(remoteObjectOnDisk(fixture.root, ref)), false)

    // 带上附件服务、但把工作区排除掉再同步：日志不用再推，缺的对象也不能顺手补传。
    const outcome = await syncMachine(a, dav, excludedA, { apply: true, attachments: () => store.port })
    assert.deepEqual(outcome.pushed, [])
    assert.deepEqual(outcome.attachmentOut, { uploaded: 0, skipped: 0, bytes: 0, missing: 0 })
    assert.equal(existsSync(remoteObjectOnDisk(fixture.root, ref)), false, '排除的会话不为它往共享库放对象')
    assert.deepEqual(outcome.problems, [])

    // 对照：同一条会话、同一个附件服务，只是不排除——照常补传（证明上面不是服务没生效）。
    const allowed = await syncMachine(a, dav, configA, { apply: true, attachments: () => store.port })
    assert.deepEqual(allowed.attachmentOut, { uploaded: 1, skipped: 0, bytes: image.length, missing: 0 })
    assert.deepEqual(readFileSync(remoteObjectOnDisk(fixture.root, ref)), image)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// ── 预览那份接着应用：确认之后不再把同一份计划算第二遍 ──────────────────────
//
// 这一组钉的是"两次调用是一件事"：预览算出来的计划与它的输入留在 `SyncPrepared` 里，确认那次照它走
// （`syncPrepared()`）；只有那份数据已经不作数时才退回从零重算。判据只有一处能看见——应用那次报的
// 进度段：照预览走就只剩"重读一次远端索引"（验数据有没有变），重算才有算计划那四段。

test('sync：确认之后照着预览那份数据应用——同一份计划不再算第二遍', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    // A 先推一条上去：B 这次既有得拉（远端独有），又有得推（本机独有），两段都走得到。
    // 项目身份用一个认不出任何仓库的假 git：不然真 git 会把这个沙箱认成当前检出的仓库，预览里就多一段
    // `repo`（那一段与这条用例想钉的东西无关）。
    writeSession(a, 's1', 1000, { title: '第一条' })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true, git: fakeGit({}) })
    writeSession(b, 's2', 2000)
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, configB, { git: fakeGit({}) })

    const previewPhases: string[] = []
    const prepared = await prepareSync(deps, { onProgress: (event) => previewPhases.push(event.phase) })
    assert.deepEqual([...prepared.plan.pullIds], ['s1'])
    assert.deepEqual([...prepared.plan.pushIds], ['s2'])
    assert.deepEqual(previewPhases, ['scan', 'remote'], '预览报的是算计划的那几段（这次两边没有同 id 的会话，比对那段一个文件都不用读）')

    const appliedPhases: string[] = []
    const outcome = await syncPrepared(deps, prepared, { onProgress: (event) => appliedPhases.push(event.phase) })
    assert.deepEqual(outcome.planSource, { kind: 'reused' })
    assert.equal(outcome.plan, prepared.plan, '应用用的就是预览那一份计划（同一个对象，不是重算出来的另一份）')
    assert.deepEqual(outcome.pulled, ['s1'])
    assert.deepEqual(outcome.pushed, [{ id: 's2', action: 'upload' }])
    assert.deepEqual(
      appliedPhases,
      ['remote', 'pull', 'push'],
      '应用那次只重读一次远端索引（验那份数据还作不作数），扫本机 / 问 git / 比对内容一段都不再走',
    )

    // 拉来的那条落在 B 的路径上（cwd 改写过）。
    assert.ok(existsSync(join(sessionDir(b.sessionsRoot, b.cwd, 's1'), 'session.v4.jsonl.zstd')))
    assert.equal(readHeader(b, b.cwd, 's1').cwd, b.cwd)

    // 应用把预览算过的指纹写进了自己那一格：再预览一次，两边都不该有事可做（写错指纹的话这里会
    // 冒出一条"重新推送"）。
    const after = await syncMachine(b, dav, configB, { apply: false })
    assert.deepEqual(after.plan.pullIds, [])
    assert.deepEqual(after.plan.pushIds, [])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：扫描读到的投影记录优先于注入的 sessionMeta（同一份文件不读第二遍）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const machine = makeMachine('meta-once')
  try {
    writeSession(machine, 's1', 1000, { title: '第一条' })
    let asked = 0
    const deps = syncDepsOf(machine, dav, settings(machine), {
      git: fakeGit({}),
      // 扫描那一趟读到的记录：不空白、最后提问 2222。
      projection: () => ({ blank: false, lastPromptAt: 2222, lastMessageAt: 3333 }),
      // 注入的那一份说"空白"：按老顺序它会让这条会话被当成空白会话、不上传。
      sessionMeta: () => {
        asked += 1
        return { blank: true, lastPromptAt: 1111 }
      },
    })

    const prepared = await prepareSync(deps)
    assert.equal(prepared.meta.get('s1')?.blank, false, '以扫描读到的那份为准')
    assert.equal(prepared.meta.get('s1')?.lastPromptAt, 2222)
    assert.equal(asked, 0, '扫描已经读过记录，就不该再问注入的读取器')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})
test('sync：预览之后本机多了一代，应用退回从零重算（旧的计划漏掉了它）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    writeSession(b, 's2', 2000)
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, configB)

    const prepared = await prepareSync(deps)
    assert.deepEqual(prepared.plan.pushIds, ['s2'])
    // 预览之后本机这条又长了一代：照旧那份走只会把 v4 推上去，v5 永远留在本机。
    addGeneration(b, 's2', 5, '{"type":"user/message","seq":1}')

    const appliedPhases: string[] = []
    const outcome = await syncPrepared(deps, prepared, { onProgress: (event) => appliedPhases.push(event.phase) })
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /s2.*多了一代/,
      '理由点名是哪一条对不上',
    )
    assert.notEqual(outcome.plan, prepared.plan, '重算出来的是一份新的计划')
    assert.ok(appliedPhases.includes('scan'), '重算那一次把算计划的那几段照报一遍')
    assert.deepEqual(outcome.pushed, [{ id: 's2', action: 'upload' }])

    // 推上去的是**两代**：重算读的才是眼下真实的本机，旧计划那份只认得 v4。
    const remote = await readRemoteLibrary(dav, configB)
    assert.deepEqual(remote.entries.get('s2')?.files.map((file) => file.version), [4, 5])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：预览之后本机那条原文件被改写，应用退回从零重算', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    writeSession(b, 's2', 2000)
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, configB)
    const prepared = await prepareSync(deps)

    // 文件名集合没变，变的是内容与字节数（宿主重写一整代就是这个形状）。
    const log = join(sessionDir(b.sessionsRoot, b.cwd, 's2'), 'session.v4.jsonl.zstd')
    writeFileSync(log, Buffer.concat([readFileSync(log), encodeRawFrame('{"type":"user/message","seq":9}\n')]))

    const outcome = await syncPrepared(deps, prepared)
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /s2.*又动过/,
      '代次文件没多没少、内容变了也算不新鲜（字节数与 mtime 都要对上）',
    )
    const remote = await readRemoteLibrary(dav, configB)
    assert.equal(remote.entries.get('s2')?.files[0]?.bytes, readFileSync(log).length)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：预览之后别的机器推了东西，应用退回从零重算（新那条也拉得到）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, configB)
    const prepared = await prepareSync(deps)
    assert.deepEqual(prepared.plan.pullIds, ['s1'])

    // 预览之后 A 又推了一条：照旧那份走会漏掉它（这一格索引的指纹变了）。
    writeSession(a, 's9', 3000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    const outcome = await syncPrepared(deps, prepared)
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /远端.*变了/,
      '理由说的是远端那份索引对不上',
    )
    assert.deepEqual([...outcome.plan.pullIds].sort(), ['s1', 's9'], '新推来的那条这次也拉上')
    assert.deepEqual([...outcome.pulled].sort(), ['s1', 's9'])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：预览之后要覆盖的那条又活了，应用退回从零重算（这次不动它）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    // A 推 v4，B 拉下来；A 再续一代推上去——B 这份因此是"远端领先"，计划里会**覆盖本机**。
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, configB, { apply: true })
    addGeneration(a, 's1', 5, '{"type":"user/message","seq":1}')
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    const live = new Set<string>()
    const deps = syncDepsOf(b, dav, configB, { liveSessionIds: () => live })
    const prepared = await prepareSync(deps)
    assert.equal(prepared.plan.pull.find((entry) => entry.id === 's1')?.action, 'replace')

    // 预览之后宿主把它打开了：覆盖那一步要撤掉本机目录，与删除拒掉活会话同一个理由。
    live.add('s1')
    const outcome = await syncPrepared(deps, prepared)
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /s1.*还在宿主内存里/,
    )
    assert.deepEqual(outcome.pulled, [], '重算之后这条不改了')
    assert.deepEqual(outcome.plan.pullIds, [])
    const kept = outcome.plan.push.find((entry) => entry.id === 's1')
    assert.equal(kept?.action, 'skip')
    assert.equal(kept?.code, 'remote-ahead')
    assert.match(kept?.reason ?? '', /还在宿主内存里/)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：预览之后宿主那份列表元数据变了，应用退回从零重算', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    // B 已经有远端那条（内容一致）：这份计划两边都不动，判据全落在投影缓存那两件事上。
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, configB, { apply: true })

    // 预览之后宿主又折了一版元数据（最后一条消息的时间晚了）：它决定"两边各自写过时谁更新"，
    // 照旧那份走就等于拿一刻钟前的判据去覆盖本机。
    const meta: { blank?: boolean; lastPromptAt?: number; lastMessageAt?: number } = { lastMessageAt: 100 }
    // 每次读都造一份新的（真实读取器就是这样）：返回同一个对象的话，下面那次改动会把"预览那一刻的那份"
    // 一起改掉，这条用例就成了自己骗自己。
    const deps = syncDepsOf(b, dav, configB, { sessionMeta: () => ({ ...meta }) })
    const prepared = await prepareSync(deps)
    assert.deepEqual(prepared.plan.pullIds, [])
    assert.deepEqual(prepared.plan.pushIds, [])

    meta.lastMessageAt = 900

    const outcome = await syncPrepared(deps, prepared)
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /s1.*列表元数据/,
      '理由说的是宿主那份元数据对不上',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：预览之后同步设置改过，应用退回从零重算（不拿旧映射表应用）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    writeSession(b, 's2', 2000)
    const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, configB, { git: fakeGit({}) })
    const prepared = await prepareSync(deps)
    assert.deepEqual(prepared.plan.pullIds, ['s1'])

    // 预览之后映射表被改掉（确认那次是宿主重新解析的配置）：照旧那份走会把会话落到旧目录。
    const changed = syncDepsOf(b, dav, settings(b, { machineId: 'robot-b' }), { git: fakeGit({}) })
    const outcome = await syncPrepared(changed, prepared)
    assert.equal(outcome.planSource?.kind, 'recomputed')
    assert.match(
      outcome.planSource?.kind === 'recomputed' ? outcome.planSource.reason : '',
      /同步设置/,
      '理由说的是那套输入变了',
    )
    assert.deepEqual(outcome.pulled, [], '新设置下这条没有映射，写不进去地')
    assert.equal(outcome.plan.pull.find((entry) => entry.id === 's1')?.code, 'no-mapping')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——两边各推送各的；远端领先时本机那份先备份再换成它', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 'a1', 1000)
    writeSession(b, 'b1', 1500)
    const aConfig = settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } })
    const bConfig = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })

    await syncMachine(a, dav, aConfig, { apply: true })
    await syncMachine(b, dav, bConfig, { apply: true })
    // 各自推了自己的那条、也拉了对方那条
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.deepEqual([...remote.entries.keys()].sort(), ['a1', 'b1'])
    assert.deepEqual(remote.machines, ['robot-a', 'robot-b'])
    // 两台机器的格子各写各的：A 的索引里不该有 b1
    assert.deepEqual(
      remote.indexes.get('robot-a')?.entries.map((entry) => entry.id),
      ['a1'],
    )
    assert.deepEqual(
      remote.indexes.get('robot-b')?.entries.map((entry) => entry.id),
      ['b1'],
    )

    // A 上 a1 多出一代（本机严格领先）→ 下一次同步重新推送，而不是跳过
    addGeneration(a, 'a1', 5)
    const grown = await syncMachine(a, dav, aConfig, { apply: false })
    assert.deepEqual(grown.plan.pushIds, ['a1'])
    assert.equal(grown.plan.push.find((entry) => entry.id === 'a1')?.action, 'update')
    assert.match(grown.plan.push.find((entry) => entry.id === 'a1')?.reason ?? '', /远端停在 v4，本机到 v4–v5/)

    const applied = await syncMachine(a, dav, aConfig, { apply: true })
    assert.deepEqual(applied.pushed, [{ id: 'a1', action: 'update' }])
    const refreshed = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.equal(refreshed.entries.get('a1')?.files.length, 2, '重新推送后远端记录到两代')

    /*
     * B 那边已经有 a1（当初拉来的只有一代），而远端现在是两代 → **远端领先**：以远端为准，
     * 但本机原来那份要先备份（备份是旧那份唯一的副本，落在 b.base/backups 下、kind=replace）。
     */
    const bAgain = await syncMachine(b, dav, bConfig, { apply: false })
    const replaceEntry = bAgain.plan.pull.find((entry) => entry.id === 'a1')
    assert.deepEqual(bAgain.plan.pullIds, ['a1'])
    assert.equal(replaceEntry?.action, 'replace')
    assert.equal(replaceEntry?.code, 'remote-ahead')
    assert.equal(replaceEntry?.machine, 'robot-a')

    const bApplied = await syncMachine(b, dav, bConfig, { apply: true })
    assert.deepEqual(bApplied.pulled, ['a1'])
    assert.deepEqual(bApplied.replaced, ['a1'], '覆盖掉的单独报出来，界面据此多说一句')
    // 本机这份成了两代、而且与 A 那份逐代同名（内容指纹与 cwd 无关）
    const localAfter = (await scanAllAsync(b.sessionsRoot, decodeAll)).find((session) => session.id === 'a1')
    assert.deepEqual(localAfter?.files.map((file) => file.version), [4, 5])

    const backupDir = join(b.base, 'backups', '2026-10-01T00-00-00-000Z')
    const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8')) as {
      kind?: string
      sessions: Array<{ id: string; files: string[] }>
    }
    assert.equal(manifest.kind, 'replace', '这份备份是"覆盖前的那一份"，与删除/迁移分开计数')
    assert.deepEqual(manifest.sessions.map((session) => session.id), ['a1'])
    assert.deepEqual(manifest.sessions[0]?.files, ['session.v4.jsonl.zstd'], '备份里是换掉之前的那一代')
    assert.ok(
      existsSync(join(backupDir, 'sessions', projectKey(b.cwd), 'a1', 'session.v4.jsonl.zstd')),
      '旧那份整目录都备份下来了（可回滚/恢复）',
    )

    // 换过之后两边代次一样多 → 再同步一次就没得做了（收敛，不会来回换）
    const settled = await syncMachine(b, dav, bConfig, { apply: false })
    assert.deepEqual(settled.plan.pullIds, [])
    assert.deepEqual(settled.plan.pushIds, [])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——空白会话不上传，也从自己那格索引里撤下来', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const config = settings(a, { machineId: 'robot-a' })
  try {
    writeSession(a, 'real', 1000)
    writeSession(a, 'blank', 2000)
    // 第一次：宿主没给投影缓存（＝什么都不知道）→ 两条都推送，这就是老版本留下的局面。
    await syncMachine(a, dav, config, { apply: true })
    const before = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.deepEqual([...before.entries.keys()].sort(), ['blank', 'real'])

    // 第二次：宿主说 blank 那条是空白、real 最后活动在这一刻 → 空白不上传，还要从自己那格撤下来。
    // 两枚钟都给上，且**细的那枚更晚**：索引里该记下晚的那枚（只记提问时间会漏掉本机后来自己写的那些）。
    const meta = (query: { id: string }): { blank?: boolean; lastPromptAt?: number; lastMessageAt?: number } =>
      query.id === 'blank' ? { blank: true } : { lastPromptAt: 1700000000000, lastMessageAt: 1750000000000 }
    const plan = await syncMachine(a, dav, config, { apply: false, sessionMeta: meta })
    assert.deepEqual(plan.plan.blank, ['blank'])
    assert.deepEqual(plan.plan.pushIds, [], 'real 完全一致、blank 是空白 → 一条都不推')
    const applied = await syncMachine(a, dav, config, { apply: true, sessionMeta: meta })
    assert.deepEqual(applied.pushed, [])
    const after = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.deepEqual([...after.entries.keys()], ['real'], '别的机器不再看得到那条空白会话')
    assert.deepEqual(after.indexes.get('robot-a')?.entries.map((entry) => entry.id), ['real'])
    assert.equal(
      after.entries.get('real')?.lastActiveAt,
      1750000000000,
      '活动时间记进索引，取的是两枚钟里晚的那枚（别的机器靠它判谁更新）',
    )
    assert.equal(after.entries.get('real')?.lastPromptAt, undefined, '旧的提问时间那枚不再写进索引')
    assert.ok(
      existsSync(join(fixture.root, SYNC_NAMESPACE_DIR, 'robot-a', 'blank.dshsess')),
      '远端那份包不主动删（只是不再被索引点名）',
    )
    // 那条会话后来开始了（宿主不再判它空白）→ 下一次推送照旧把它带上
    const later = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual(later.pushed, [{ id: 'blank', action: 'upload' }])

    // 真正"推送"那一刻（不是上面"本来就一致、顺手补钟"那条路）也要把晚的那枚钟写进索引：
    // 别的机器拿到的活动时间就从这里来，写错等于让择新永远比不出高下。
    writeSession(a, 'fresh', 3000)
    const pushed = await syncMachine(a, dav, config, {
      apply: true,
      sessionMeta: () => ({ lastPromptAt: 1700000000000, lastMessageAt: 1760000000000 }),
    })
    assert.deepEqual(pushed.pushed, [{ id: 'fresh', action: 'upload' }])
    const afterPush = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.equal(afterPush.entries.get('fresh')?.lastActiveAt, 1760000000000, '推送时记的是两枚钟里晚的那枚')
    assert.equal(afterPush.entries.get('fresh')?.lastPromptAt, undefined, '不写旧的那枚字段')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——要覆盖本机那份之前先问"还在跑吗"；备份失败就一条都不动', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const aConfig = settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } })
  const bConfig = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, aConfig, { apply: true })
    await syncMachine(b, dav, bConfig, { apply: true })
    addGeneration(a, 's1', 5)
    await syncMachine(a, dav, aConfig, { apply: true })

    // 这条还活在宿主内存里（运行中或已打开）→ 不覆盖它，只在推送表里留一行说明
    const live = await syncMachine(b, dav, bConfig, {
      apply: false,
      liveSessionIds: () => new Set(['s1']),
    })
    assert.deepEqual(live.plan.pullIds, [])
    const row = live.plan.push.find((entry) => entry.id === 's1')
    assert.equal(row?.action, 'skip')
    assert.equal(row?.code, 'remote-ahead')
    assert.match(row?.reason ?? '', /还在宿主内存里/)

    // 备份根指向"父路径是个文件"的位置 → 备份必失败 → 一条都不动（本机那份照旧只有一代）
    const blocked = join(b.base, 'not-a-dir')
    writeFileSync(blocked, 'x')
    const failed = await syncMachine(b, dav, bConfig, { apply: true, backupRoot: join(blocked, 'backups') })
    assert.deepEqual(failed.pulled, [])
    assert.deepEqual(failed.replaced, [])
    assert.match(failed.problems.join('\n'), /备份失败/)
    const untouched = (await scanAllAsync(b.sessionsRoot, decodeAll)).find((session) => session.id === 's1')
    assert.deepEqual(untouched?.files.map((file) => file.version), [4], '本机那份一个字节都没动')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——各自写过时以更新的那份为准，两台机器最后收敛到同一份', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const aConfig = settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } })
  const bConfig = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  // 两台"最后活动时间"：a 那份更晚（宿主折出来的值，跨机器只能靠索引里记的那个比）
  const aMeta = (): { lastPromptAt: number } => ({ lastPromptAt: 2000 })
  const bMeta = (): { lastPromptAt: number } => ({ lastPromptAt: 1000 })
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, aConfig, { apply: true })
    await syncMachine(b, dav, bConfig, { apply: true })
    // 两台各自续写一代：同名的 v5、内容不同 → 真正分叉（只有 cwd 不同会被内容指纹认成同一份）
    addGeneration(a, 's1', 5, '{"type":"event","seq":5,"who":"a"}')
    addGeneration(b, 's1', 5, '{"type":"event","seq":5,"who":"b"}')

    // b 先把本机领先那份推送（对它自己来说，a 那格停在 v4）
    const bPush = await syncMachine(b, dav, bConfig, { apply: true, sessionMeta: bMeta })
    assert.deepEqual(bPush.pushed, [{ id: 's1', action: 'update' }])

    // a：远端那份（b 的 v5b）与本机（v5a）各自写过，而本机更晚 → 重推自己这一格
    const aPlan = await syncMachine(a, dav, aConfig, { apply: false, sessionMeta: aMeta })
    assert.equal(aPlan.plan.push.find((entry) => entry.id === 's1')?.code, 'local-newer')
    assert.deepEqual(aPlan.plan.pullIds, [])
    await syncMachine(a, dav, aConfig, { apply: true, sessionMeta: aMeta })

    // b 上的人把这条会话归到了另一个目录的工作区（0.4 起归属与目录无关）：覆盖换的是内容，归属不能变。
    const owned = readRegistry(b.registryPath)
    owned.global.workspaceIds = ['ws-other']
    owned.tables = workspaceTables({ 'ws-other': { path: b.base, title: 'other', sessionIds: ['s1'], createdAt: 'x', updatedAt: 'x' } })
    writeRegistryAtomic(b.registryPath, owned)

    // b 再同步：两台各贡献一份、没有领先关系 → 活动时间更晚的那份赢 → 换成本机那份，旧的那份进备份
    const bAdopt = await syncMachine(b, dav, bConfig, { apply: true, sessionMeta: bMeta })
    assert.deepEqual(bAdopt.replaced, ['s1'])
    assert.deepEqual(readRegistry(b.registryPath), owned, '注册表一个字都不该动')
    const library = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.equal(library.entries.get('s1')?.machine, 'robot-a', '联集取活动时间更晚的那份')
    assert.deepEqual(
      library.indexes.get('robot-b')?.entries.map((entry) => entry.id),
      [],
      'b 那格的旧记录撤掉了（它描述的是已经被顶掉的那份）',
    )
    // 收敛：b 本机那份的 v5 与 a 的 v5 内容指纹相同（判据与 cwd 无关；字节数会随 cwd 长短变，不比它）
    const fingerprintOf = (machine: Machine): FileFingerprint =>
      contentFingerprint(join(sessionDir(machine.sessionsRoot, machine.cwd, 's1'), 'session.v5.jsonl.zstd'), 5, 'zstd', decodeAll)
    assert.equal(fingerprintOf(b).sha256, fingerprintOf(a).sha256, 'b 换过来的就是 a 那份内容')
    assert.equal(fingerprintOf(b).version, 5)
    // 再同步一次：两边都没得做（不会来回换）
    const settled = await syncMachine(b, dav, bConfig, { apply: false, sessionMeta: bMeta })
    assert.deepEqual(settled.plan.pullIds, [])
    assert.deepEqual(settled.plan.pushIds, [])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——坏包只记问题，不挡住同一批里其它会话', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 'good', 1000)
    writeSession(a, 'bad', 2000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    // 把远端那份 bad 的包砸坏（模拟传输损坏 / 别的工具写脏）
    const badPath = join(fixture.root, SYNC_NAMESPACE_DIR, 'robot-a', 'bad.dshsess')
    writeFileSync(badPath, Buffer.from('这不是一个 gzip 包'))

    const outcome = await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
    })
    assert.deepEqual(outcome.pulled, ['good'])
    assert.equal(outcome.problems.length, 1)
    assert.match(outcome.problems[0] ?? '', /拉取 bad 失败/)
    assert.ok(existsSync(join(sessionDir(b.sessionsRoot, b.cwd, 'good'), 'session.v4.jsonl.zstd')))
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——远端索引点名的包不在时只记问题', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  try {
    writeSession(a, 'gone', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    rmSync(join(fixture.root, SYNC_NAMESPACE_DIR, 'robot-a', 'gone.dshsess'))

    const outcome = await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
    })
    assert.deepEqual(outcome.pulled, [])
    assert.match(outcome.problems.join('\n'), /拉取 gone 失败/)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——扫描出来的会话与指纹能被远端读回认出（同源校验）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    const local = await scanAllAsync(a.sessionsRoot, decodeAll)
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    const mine =
      local[0]?.files.map((file) => contentFingerprint(file.path, file.version, file.compression, decodeAll)) ?? []
    assert.equal(relation(mine, remote.entries.get('s1')?.files ?? []), 'identical')
    assert.ok(existsSync(join(fixture.root, remoteIndexPath('robot-a'))))
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('contentFingerprint：cwd 不同、内容相同的两份会话哈希相同，且等于冻结值', () => {
  // 冻结值来自"解整篇 + 自校验"的旧实现：换实现不许改哈希标准，否则远端索引里已发布的
  // 指纹会被判成"两边各自写过"。同一份日志用两个 cwd 各算一次，钉住"cwd 无关"。
  const FROZEN = 'f22b7f75e4cc10d9b3dd31fabfe99c168c27756dbdc89fceebe1a51792422d3a'
  const dir = join(SANDBOX, 'fingerprint')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const make = (cwd: string): string => {
    const header: SessionHeader = {
      type: 'session',
      version: 4,
      id: 'session-abc',
      createdAt: 1,
      cwd,
      isSeeded: false,
      delegationDepth: 0,
    }
    const path = join(dir, `${cwd.replaceAll('/', '_')}.zstd`)
    writeFileSync(
      path,
      Buffer.concat([
        encodeRawFrame(JSON.stringify(header) + '\n'),
        encodeRawFrame('{"type":"turn/start","seq":0}\n'),
        encodeRawFrame('{"type":"turn/end","seq":1}\n'),
      ]),
    )
    return path
  }
  const mine = contentFingerprint(make('/home/u/dev/one'), 1, 'zstd', decodeAll)
  const theirs = contentFingerprint(make('/home/u/dev/two'), 1, 'zstd', decodeAll)
  assert.equal(mine.sha256, FROZEN)
  assert.equal(theirs.sha256, FROZEN, 'cwd 不同不该改哈希')
  assert.equal(mine.bytes, 210, 'bytes 仍是文件的真实长度')
  rmSync(dir, { recursive: true, force: true })
})

test('createFingerprintCache：同一个文件戳只算一次，写过就重算', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshsm-fingerprint-'))
  try {
    const path = join(dir, 'session.v4.jsonl.zstd')
    writeFileSync(path, encodeRawFrame('{"type":"user/message","seq":1}\n'))
    let decoded = 0
    const counting: DecodeAll = (buf) => {
      decoded += 1
      return decodeAll(buf)
    }
    const fingerprint = createFingerprintCache(counting)
    const first = fingerprint(path, 4, 'zstd')
    const again = fingerprint(path, 4, 'zstd')
    assert.deepEqual(again, first, '戳没变就给同一个值')
    assert.equal(decoded, 1, '第二次不再解码这个文件')

    // 改写：显式把 mtime 推后，避开同一毫秒（真实写入不会两次落在同一毫秒里）
    writeFileSync(path, encodeRawFrame('{"type":"user/message","seq":2}\n'))
    utimesSync(path, new Date(), new Date(Date.now() + 5000))
    const changed = fingerprint(path, 4, 'zstd')
    assert.notEqual(changed.sha256, first.sha256, '写过的文件要重新算')
    assert.equal(decoded, 2)

    // 文件不在：照原样抛（不拿缓存替它编一个答案）
    rmSync(path)
    assert.throws(() => fingerprint(path, 4, 'zstd'), /ENOENT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync：项目身份按目录缓存，第二次预览不再问 git', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const url = 'git@github.com:he0119/demo-proj.git'
  const gitA = fakeGit({ [a.cwd]: { root: a.cwd, url } })
  const realB = fakeGit({ [b.cwd]: { root: b.cwd, url } })
  let calls = 0
  const gitB: GitRunner = async (args, cwd) => {
    calls += 1
    return realB(args, cwd)
  }
  const config: SyncSettings = { url: '', machineId: 'robot-a', mapping: {} }
  try {
    registerWorkspace(b, b.cwd)
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, { ...config, machineId: 'robot-a' }, { apply: true, git: gitA })

    const deps: SyncDeps = {
      ...syncDepsOf(b, dav, { ...config, machineId: 'robot-b' }, { git: gitB }),
      repoLocations: createRepoLocationCache(gitB),
    }
    const first = await prepareSync(deps)
    assert.ok(calls > 0, '第一次预览要为候选目录问 git')
    const asked = calls

    const second = await prepareSync(deps)
    assert.equal(calls, asked, '第二次预览一个 git 都不问（目录 → 身份那份缓存）')
    assert.deepEqual(second.plan.pullIds, first.plan.pullIds, '省掉的是重复劳动，结论不变')
    assert.deepEqual(second.plan.pushIds, first.plan.pushIds)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：项目身份——一条映射都不配也能应用（两台机器共用同一份配置）', () => {
  const remote = remoteOf([
    {
      machine: 'robot-a',
      id: 's1',
      cwd: '/home/alice/dev/proj/packages/web',
      createdAt: 1,
      files: [fp(1, 'aa')],
      repo: 'github.com/o/r',
      repoPath: 'packages/web',
    },
  ])
  const plan = planSync({
    local: [],
    remote,
    mapping: new Map(),
    repos: new Map([['github.com/o/r', '/work/proj']]),
    isDirectory: () => true,
  })
  assert.equal(plan.pull[0]?.toCwd, '/work/proj/packages/web', '仓库根 + 仓库内相对路径')
  assert.deepEqual(plan.pullIds, ['s1'])
  assert.equal(plan.pull[0]?.action, 'create')

  // 仓库根自己（repoPath 是 `.`）：落回根，不拼出多余的一层
  const rootOnly = planSync({
    local: [],
    remote: remoteOf([
      { machine: 'robot-a', id: 's2', cwd: '/home/alice/dev/proj', createdAt: 1, files: [fp(1, 'bb')], repo: 'github.com/o/r', repoPath: '.' },
    ]),
    mapping: new Map(),
    repos: new Map([['github.com/o/r', '/work/proj']]),
    isDirectory: () => true,
  })
  assert.equal(rootOnly.pull[0]?.toCwd, '/work/proj')
})

test('sync：项目身份——显式映射优先；本机认不出这个项目就跳过并指名仓库', () => {
  const remote = remoteOf([
    {
      machine: 'robot-a',
      id: 's1',
      cwd: '/home/alice/dev/proj/packages/web',
      createdAt: 1,
      files: [fp(1, 'aa')],
      repo: 'github.com/o/r',
      repoPath: 'packages/web',
    },
  ])
  // 用户配了映射：按他说的落，不会因为"本机恰好也有这个仓库"而改道
  const explicit = planSync({
    local: [],
    remote,
    mapping: new Map([['/home/alice/dev/proj/packages/web', '/somewhere/else']]),
    repos: new Map([['github.com/o/r', '/work/proj']]),
    isDirectory: () => true,
  })
  assert.equal(explicit.pull[0]?.toCwd, '/somewhere/else')

  // 本机没有这个项目：跳过，理由里点名仓库（用户据此知道该在本机打开哪个项目）
  const unknown = planSync({ local: [], remote, mapping: new Map(), repos: new Map(), isDirectory: () => true })
  assert.equal(unknown.pull[0]?.action, 'skip')
  assert.equal(unknown.pull[0]?.code, 'no-mapping')
  assert.match(unknown.pull[0]?.reason ?? '', /github\.com\/o\/r/)

  // 老索引（没有身份那两项）+ 空映射：照旧跳过，不因为新机制出现就改变老行为
  const legacy = planSync({
    local: [],
    remote: remoteOf([{ machine: 'robot-a', id: 's1', cwd: '/home/alice/dev/proj', createdAt: 1, files: [fp(1, 'aa')] }]),
    mapping: new Map(),
    repos: new Map([['github.com/o/r', '/work/proj']]),
    isDirectory: () => true,
  })
  assert.equal(legacy.pull[0]?.action, 'skip')
  assert.equal(legacy.pull[0]?.code, 'no-mapping')
  assert.doesNotMatch(legacy.pull[0]?.reason ?? '', /也没在本机找到仓库/)
})

test('sync：目标目录先归一，计划里报的就是应用用的那个字符串', () => {
  // 两条来路都会给出"另一种拼写"：仓库根来自 git（Windows 上是 `C:/…`），映射值来自用户手输。
  // 这里用一份假的归一表，验的是"计划阶段就归一"这件事，与平台无关。
  const canonical = (path: string): string => path.replaceAll('/', '\\')
  const remote = remoteOf([
    {
      machine: 'robot-a',
      id: 's1',
      cwd: '/home/alice/dev/proj',
      createdAt: 1,
      files: [fp(1, 'aa')],
      repo: 'github.com/o/r',
      repoPath: '.',
    },
    { machine: 'robot-a', id: 's2', cwd: '/home/alice/other', createdAt: 1, files: [fp(1, 'bb')] },
  ])
  const plan = planSync({
    local: [],
    remote,
    mapping: new Map([['/home/alice/other', 'C:/Users/me/other']]),
    repos: new Map([['github.com/o/r', 'C:/Users/me/proj']]),
    isDirectory: () => true,
    canonicalize: canonical,
  })
  const byId = new Map(plan.pull.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('s1')?.toCwd, 'C:\\Users\\me\\proj', '仓库根（repoPath 是 .）也要归一')
  assert.equal(byId.get('s2')?.toCwd, 'C:\\Users\\me\\other', '显式映射同样归一')
})

test('sync：覆盖本机那份时，本机这条的 cwd 也归一（拼写给正，不新建一条记录）', () => {
  const canonical = (path: string): string => path.replaceAll('/', '\\')
  // 假哈希（与上面那条计划测试同一标准）：`path` 是 `sha@version`
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  const remote = remoteOf([
    { machine: 'robot-a', id: 's1', cwd: '/home/alice/dev/proj', createdAt: 1, files: [fp(4, 'aa'), fp(5, 'bb')] },
  ])
  // 本机这条的 cwd 是另一种拼写（git 在 Windows 上给的就是正斜杠），内容比远端少一代 → 远端领先 → 覆盖本机
  const at = fakeSession('s1', [['aa', 4]])
  const local: DiscoveredSession = { ...at, cwd: 'C:/Users/me/proj', header: { ...at.header, cwd: 'C:/Users/me/proj' } }
  const plan = planSync({
    local: [local],
    remote,
    mapping: new Map(),
    repos: new Map(),
    isDirectory: () => true,
    hashFile: fakeHash,
    canonicalize: canonical,
  })
  assert.equal(plan.pull[0]?.action, 'replace')
  assert.equal(plan.pull[0]?.toCwd, 'C:\\Users\\me\\proj', '目标目录取本机这条自己的 cwd，归一之后再落')
})

test('sync：端到端——目标目录先归一，同一个目录不会多出一条工作区记录', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const url = 'git@github.com:he0119/demo-proj.git'
  const gitA = fakeGit({ [a.cwd]: { root: a.cwd, url } })
  // B 这边的 git 报的是**另一种拼写**。Windows 真机上它就是 `C:/…`（见 canonical-path.test.ts 那条
  // 正斜杠断言），这里用两个平台都算另一种写法的结尾 `.` 段，验的是同一段归一代码。
  const spelled = `${b.cwd}${sep}.`
  const gitB = fakeGit({ [b.cwd]: { root: spelled, url } })
  const config: SyncSettings = { url: '', machineId: 'robot-a', mapping: {} }
  try {
    registerWorkspace(b, b.cwd)
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, { ...config, machineId: 'robot-a' }, { apply: true, git: gitA })
    const outcome = await syncMachine(b, dav, { ...config, machineId: 'robot-b' }, { apply: true, git: gitB })
    assert.deepEqual(outcome.pulled, ['s1'])

    const registry = readRegistry(b.registryPath)
    const records = Object.entries(registry.tables.workspaces)
    assert.equal(records.length, 1, '复用已有的那条工作区，而不是凭另一种拼写新建一条')
    assert.equal(mainDirectoryOf(registry, records[0]![0]), b.cwd, '注册表里的主目录 是宿主会存的那个字符串')
    assert.deepEqual(records[0]?.[1].sessionIds, ['s1'], '会话登记在那条已有的记录上')
    assert.equal(readHeader(b, b.cwd, 's1').cwd, b.cwd, '应用那条会话的 header 也是同一个字符串')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——两个不同路径的克隆靠 git remote 认成同一个项目', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  // 两台机器上同一个仓库：A 在 robot-a/proj，B 在 robot-b/proj——路径不同，remote 相同
  const aSub = join(a.cwd, 'packages', 'web')
  const bSub = join(b.cwd, 'packages', 'web')
  for (const dir of [aSub, bSub]) mkdirSync(dir, { recursive: true })
  registerWorkspace(a, a.cwd)
  registerWorkspace(b, b.cwd)
  const url = 'git@github.com:he0119/demo-proj.git'
  const gitA = fakeGit({ [aSub]: { root: a.cwd, url } })
  const gitB = fakeGit({ [b.cwd]: { root: b.cwd, url } })
  // 两边都是同一份配置：同样的 url、同样的空映射（machineId 缺省时连它也一样）
  const config: SyncSettings = { url: '', machineId: 'robot-a', mapping: {} }
  try {
    writeSession(a, 's1', 1000, { cwd: aSub })
    await syncMachine(a, dav, { ...config, machineId: 'robot-a' }, { apply: true, git: gitA })
    const remote = await readRemoteLibrary(dav, { ...config, machineId: 'robot-b' })
    assert.equal(remote.entries.get('s1')?.repo, 'github.com/he0119/demo-proj', '推送的索引带着项目身份')
    assert.equal(remote.entries.get('s1')?.repoPath, 'packages/web', '以及仓库内相对路径')

    const probing: SyncProgress[] = []
    const outcome = await syncMachine(b, dav, { ...config, machineId: 'robot-b' }, {
      apply: true,
      git: gitB,
      onProgress: (event) => probing.push(event),
    })
    assert.deepEqual(outcome.pulled, ['s1'])
    // 认仓库身份那一段（真机上它比前两段加起来还长：每个候选目录一个 git 进程）也要报进度。
    assert.deepEqual(
      planPhases(probing),
      ['remote 0/0', 'repo 0/1'],
      '本机还没有会话、注册表里有一个工作区：扫本机没有条目可数，候选目录就那一个',
    )
    const local = await scanAllAsync(b.sessionsRoot, decodeAll)
    assert.equal(local.length, 1)
    assert.equal(local[0]?.cwd, bSub, 'cwd 改写成这台机器的克隆路径（中间那条映射一个字都没配）')
    assert.equal(readHeader(b, bSub, 's1').cwd, bSub, '应用那条会话的 header 也是新路径')
    assert.notEqual(bSub, aSub)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：项目身份——索引里不写 remote 原文（凭据不进远端）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  try {
    writeSession(a, 's1', 1000)
    const git = fakeGit({ [a.cwd]: { root: a.cwd, url: 'https://alice:ghp_secrettoken@github.com/o/r.git' } })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true, git })
    const index = readFileSync(join(fixture.root, remoteIndexPath('robot-a')), 'utf8')
    assert.match(index, /github\.com\/o\/r/, '身份写进了索引')
    assert.doesNotMatch(index, /ghp_secrettoken/, '令牌不进索引')
    assert.doesNotMatch(index, /alice@/, '用户名也不进索引')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：拉取之后继续写，还能推送回远端（判据不看 cwd，只看内容）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  // A 那边的会话在 `/home/alice/dev/proj`，B 应用时会被改写成 b.cwd —— 两份的**字节不同**
  const remoteCwd = '/home/alice/dev/proj'
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000, { cwd: remoteCwd })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true, git: gitNone })
    const pulled = await syncMachine(
      b,
      dav,
      settings(b, { machineId: 'robot-b', mapping: { [remoteCwd]: b.cwd } }),
      { apply: true, git: gitNone },
    )
    assert.deepEqual(pulled.pulled, ['s1'])
    const file = (await scanAllAsync(b.sessionsRoot, decodeAll))[0]?.files[0]
    assert.ok(file !== undefined)
    assert.notEqual(
      createHash('sha256').update(readFileSync(file.path)).digest('hex'),
      readFileSync(join(fixture.root, remoteIndexPath('robot-a')), 'utf8').match(/"sha256": "([^"]+)"/)?.[1],
      '两边的字节确实不同（cwd 被改写过），判据得绕开它',
    )

    // 再预览一次：拉取的这份就是远端那份，判"内容一致"，而不是"两边各自写过"
    const again = await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: {} }), { apply: false, git: gitNone })
    assert.equal(again.plan.push.length, 1)
    assert.equal(again.plan.push[0]?.code, 'identical')

    // 在这台机器上继续写：多一个 v5（宿主就是往同一批文件上追加一帧）
    const appended = Buffer.concat([readFileSync(file.path), encodeRawFrame('{"type":"event","seq":5}\n')])
    writeFileSync(join(dirname(file.path), 'session.v5.jsonl.zstd'), appended)
    const pushed = await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: {} }), { apply: true, git: gitNone })
    assert.deepEqual(pushed.pushed, [{ id: 's1', action: 'update' }], '本机领先就该重推，而不是因为 cwd 不同判成 diverged')
    const bIndex = await readRemoteLibrary(dav, settings(b, { machineId: 'robot-b' }))
    assert.equal(bIndex.indexes.get('robot-b')?.entries[0]?.files.length, 2, 'B 的格子里是它自己的两个代次')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步：从别的机器拉回来、续写一条再推上去，下一轮预览不该还叫「重推刷新」', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-pull-then-push') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('pull-push-a')
  const b = makeMachine('pull-push-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  const configA = settings(a, { machineId: 'robot-a' })
  const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  try {
    // A 写一条、推上去；B 拉下来——这一步之后这条会话的副本在远端属于 A 的格子。
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, configA, { apply: true, git: gitNone })
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })
    assert.equal((await scanAllAsync(b.sessionsRoot, decodeAll)).length, 1, '前提：B 拉到了这一条')

    // B 这边续写一条（宿主在同一份日志后面追加），再推上去。
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B 又写了一条"}}')
    const pushed = await syncMachine(b, dav, configB, { apply: true, git: gitNone })
    assert.deepEqual(pushed.problems, [])
    assert.deepEqual(pushed.pushed, [{ id: 's1', action: 'update' }])

    // 远端那两格现在都记着 s1：B 的格子更长（续写过），合并视图该选它。
    const remote = await readRemoteLibrary(dav, configB)
    assert.equal(remote.entries.get('s1')?.machine, 'robot-b', '同一代次下更长的那份是续写过的，合并时它赢')

    // 于是再预览一次：两边就是同一份，不该再要求重推。
    const prepared = await prepareSync(syncDepsOf(b, dav, configB, { git: gitNone }))
    const row = prepared.plan.push.find((entry) => entry.id === 's1')
    assert.equal(row?.code, 'identical', `推完一轮之后这一条不该再要求重推（实际 ${row?.code}）`)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：裁决 keep-remote——只留远端那份，本机这份先备份再被顶掉（不另存一条）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 1000 }),
    })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
    })
    await appendToLatest(a, 's1', '{"type":"user/message","seq":1,"data":{"text":"A-tail"}}')
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B-tail"}}')
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 2000 }),
    })

    const outcome = await syncMachine(
      a,
      dav,
      settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } }),
      {
        apply: true,
        git: gitNone,
        sessionMeta: () => ({ lastPromptAt: 1000 }),
        decisions: new Map([['s1', 'keep-remote']]),
      },
    )
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.replaced, ['s1'])
    assert.deepEqual(outcome.pulled, ['s1'], '只留远端那份：本机这份不另存一条')
    const sessions = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.equal(sessions.length, 1, '选单边就只留一份')
    const original = sessions[0]
    assert.ok(original !== undefined)
    assert.equal(original.id, 's1', '原 id 由远端那份占住')
    const textOf = (session: DiscoveredSession): string =>
      [...session.files]
        .sort((left, right) => right.version - left.version)
        .map((file) => decodeAll(readFileSync(file.path)))
        .join('\n')
    assert.match(textOf(original), /B-tail/, '原 id 现在是远端那份')
    assert.doesNotMatch(textOf(original), /A-tail/, '本机那份被顶掉了（不拼接）')
    assert.ok(readdirSync(join(a.base, 'backups')).length > 0, '覆盖前留了备份')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：改一次裁决只重算计划那一层——不再读远端包，结果与从零预览逐字相同', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-replan') })
  const inner = createDavClient({ baseUrl: fixture.url })
  /** 这一轮取了几次会话包（`.dshsess`）——内容判据那一步每对要取一份，重算计划一次都不该再取。 */
  let bundleGets = 0
  const dav: DavPort = {
    baseUrl: inner.baseUrl,
    list: (collection) => inner.list(collection),
    get: (path) => {
      if (path.endsWith('.dshsess')) bundleGets += 1
      return inner.get(path)
    },
    put: (path, bytes) => inner.put(path, bytes),
    delete: (path) => inner.delete(path),
    ensure: (collection) => inner.ensure(collection),
    probe: (collection) => inner.probe(collection),
  }
  const a = makeMachine('replan-a')
  const b = makeMachine('replan-b')
  try {
    // 远端那一份是 A 写的；B 这边同一条 id、同样的代次、**内容不同**——代次与哈希都筛不掉，只能读内容。
    writeSession(a, 's1', 1000, {
      eventLines: [JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'A 写的那一条' } })],
    })
    const [source] = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.ok(source !== undefined)
    const log = source.files[0]
    assert.ok(log !== undefined)
    await putRemoteSession(inner, 'robot-a', {
      id: 's1',
      createdAt: 1000,
      logPath: log.path,
      logName: log.name,
      logVersion: log.version,
      cwd: a.cwd,
    })
    writeSession(b, 's1', 1000, {
      eventLines: [JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'B 写的那一条' } })],
    })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const deps = syncDepsOf(b, dav, config)
    const prepared = await prepareSync(deps)
    assert.deepEqual(prepared.plan.needsContent, ['s1'], '前提：这一对要读内容才判得出来')
    const getsAfterPrepare = bundleGets

    const decided = replanPrepared(prepared, deps, new Map([['s1', 'keep-local']]))
    assert.equal(bundleGets, getsAfterPrepare, '重算计划不再读远端包（内容关系已经在预览里判过了）')
    assert.equal(decided.facts, prepared.facts, '事实快照沿用预览那一份')
    assert.equal(decided.local, prepared.local, '本机清单也沿用')
    assert.deepEqual(decided.plan.pullIds, [])
    assert.equal(decided.plan.push[0]?.code, 'keep-local', '裁决当场生效')

    // 换回"不挑正本"：那一对重新变成"两边都不动"（还是那几对要读内容）。
    const back = replanPrepared(prepared, deps)
    assert.equal(back.plan.needsContent.includes('s1'), true)
    assert.equal(back.plan.push[0]?.code, 'diverged')

    // 与从零预览一次逐字相同：重算不能比"重新走一遍"少算或多算任何一格。
    const direct = await prepareSync(deps, { decisions: new Map([['s1', 'keep-local']]) })
    assert.deepEqual(decided.plan, direct.plan)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：裁决 keep-local——只留本机这份，远端那份不落到本机，原 id 仍推上去', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 1000 }),
    })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
    })
    await appendToLatest(a, 's1', '{"type":"user/message","seq":1,"data":{"text":"A-tail"}}')
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B-tail"}}')
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 2000 }),
    })

    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 3000 }),
      decisions: new Map([['s1', 'keep-local']]),
    })
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.pushed, [{ id: 's1', action: 'update' }])
    assert.deepEqual(outcome.pulled, [], '只留本机这份：远端那份不落到本机')
    const sessions = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.equal(sessions.length, 1, '选单边就只留一份')
    const original = sessions[0]
    assert.ok(original !== undefined)
    assert.equal(original.id, 's1', '本机这份占住原 id')
    const textOf = (session: DiscoveredSession): string =>
      [...session.files]
        .sort((left, right) => right.version - left.version)
        .map((file) => decodeAll(readFileSync(file.path)))
        .join('\n')
    assert.match(textOf(original), /A-tail/)
    assert.doesNotMatch(textOf(original), /B-tail/)
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.equal(remote.entries.get('s1')?.machine, 'robot-a', '原 id 在远端被本机这份刷新')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：裁决 keep-both——两份都留，更晚的本机这份占原 id，远端那份落成新会话', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 1000 }),
    })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
    })
    await appendToLatest(a, 's1', '{"type":"user/message","seq":1,"data":{"text":"A-tail"}}')
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B-tail"}}')
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 2000 }),
    })

    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 3000 }),
      decisions: new Map([['s1', 'keep-both']]),
    })
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.pushed, [{ id: 's1', action: 'update' }], '更晚的本机这份占原 id')
    assert.equal(outcome.pulled.length, 1, '远端那份落成了一条新会话')
    assert.ok(!outcome.pulled.includes('s1'), '原 id 仍是本机这份，不是从远端拉回来')
    const sessions = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.equal(sessions.length, 2, '两份都在')
    const original = sessions.find((session) => session.id === 's1')
    const branch = sessions.find((session) => session.id !== 's1')
    assert.ok(original !== undefined && branch !== undefined)
    assert.match(branch.id, /^session-/)
    const textOf = (session: DiscoveredSession): string =>
      [...session.files]
        .sort((left, right) => right.version - left.version)
        .map((file) => decodeAll(readFileSync(file.path)))
        .join('\n')
    assert.match(textOf(original), /A-tail/)
    assert.doesNotMatch(textOf(original), /B-tail/)
    assert.match(textOf(branch), /B-tail/, '远端那份没有丢')
    assert.doesNotMatch(textOf(branch), /A-tail/)
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.equal(remote.entries.get('s1')?.machine, 'robot-a', '原 id 在远端被本机这份刷新')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：裁决 keep-both 而远端更晚——远端那份占原 id，本机这份落成新会话', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 1000 }),
    })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
    })
    await appendToLatest(a, 's1', '{"type":"user/message","seq":1,"data":{"text":"A-tail"}}')
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B-tail"}}')
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 4000 }),
    })

    const outcome = await syncMachine(
      a,
      dav,
      settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } }),
      {
        apply: true,
        git: gitNone,
        // 本机这份停在 3000，远端那格记的是 4000：更晚的是远端那份。
        sessionMeta: () => ({ lastPromptAt: 3000 }),
        decisions: new Map([['s1', 'keep-both']]),
      },
    )
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.replaced, ['s1'], '原 id 由远端那份占住')
    assert.equal(outcome.pulled.length, 2, '落选的本机那份 + 拉回来的正本')
    const sessions = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.equal(sessions.length, 2, '两份都在')
    const original = sessions.find((session) => session.id === 's1')
    const branch = sessions.find((session) => session.id !== 's1')
    assert.ok(original !== undefined && branch !== undefined)
    assert.match(branch.id, /^session-/)
    const textOf = (session: DiscoveredSession): string =>
      [...session.files]
        .sort((left, right) => right.version - left.version)
        .map((file) => decodeAll(readFileSync(file.path)))
        .join('\n')
    assert.match(textOf(original), /B-tail/)
    assert.doesNotMatch(textOf(original), /A-tail/)
    assert.match(textOf(branch), /A-tail/, '本机那份落成了新会话')
    assert.doesNotMatch(textOf(branch), /B-tail/)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：裁决 keep-both 时落选那份没能落成新会话，这一条就一条都不推', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 1000 }),
    })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
    })
    await appendToLatest(a, 's1', '{"type":"user/message","seq":1,"data":{"text":"A-tail"}}')
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B-tail"}}')
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 2000 }),
    })

    // 远端那一包读不出来：落选那份落不成新会话，这一条就不该推（推了会把远端那份盖掉）。
    const flaky: DavPort = {
      baseUrl: dav.baseUrl,
      list: (collection) => dav.list(collection),
      get: async (path) => {
        if (path.endsWith('s1.dshsess')) throw new Error('远端那一包取不到')
        return dav.get(path)
      },
      put: (path, bytes) => dav.put(path, bytes),
      delete: (path) => dav.delete(path),
      ensure: (collection) => dav.ensure(collection),
      probe: (collection) => dav.probe(collection),
    }
    const outcome = await syncMachine(a, flaky, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      git: gitNone,
      sessionMeta: () => ({ lastPromptAt: 3000 }),
      decisions: new Map([['s1', 'keep-both']]),
    })
    assert.deepEqual(outcome.pushed, [], '另一份还没落到本机，这一条不推')
    assert.ok(
      outcome.problems.some((problem) => problem.includes('落成新会话失败')),
      `失败要说出来（实际 ${JSON.stringify(outcome.problems)}）`,
    )
    assert.equal((await scanAllAsync(a.sessionsRoot, decodeAll)).length, 1, '没多出一条只应用一半的副本')
    const textOf = (session: DiscoveredSession): string =>
      [...session.files]
        .sort((left, right) => right.version - left.version)
        .map((file) => decodeAll(readFileSync(file.path)))
        .join('\n')
    const only = (await scanAllAsync(a.sessionsRoot, decodeAll))[0]
    assert.ok(only !== undefined)
    assert.match(textOf(only), /A-tail/, '本机这份原样没动')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：同一个 id 有多台贡献时，联集取领先的那份（不是格子名排前面的）', async () => {
  // robot-a 只有 v4，robot-b 有 v4+v5 且共有代次一致 → 拉回来的应该是 robot-b 那份
  const shared = fp(4, 'aaaa')
  const longer = fp(5, 'bbbb')
  const remote = remoteOf([
    { machine: 'robot-a', id: 's1', cwd: '/x', createdAt: 1, files: [shared] },
    { machine: 'robot-b', id: 's1', cwd: '/x', createdAt: 1, files: [shared, longer] },
  ])
  // remoteOf 直接建联集时是"后来的覆盖"？不是——它按传入顺序 set，这里显式核对 readRemoteLibrary 的
  // 判据用的是同一套：直接调 relation 层面的等价断言。
  assert.equal(remote.entries.get('s1')?.files.length, 2, '测试脚手架本身按传入顺序覆盖，真判据在 readRemoteLibrary')

  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  try {
    // s2 是两边**各自写过**（v5 的哈希不同，也没有领先关系）：这时格子名说了不算，活动时间更晚的赢。
    // 刻意让格子名排在前面的 robot-a 是旧的那份——按格子名取第一个的老标准会取到它。
    const forkA = fp(5, 'aaaa')
    const forkB = fp(5, 'bbbb')
    const shortIndex = {
      unit: 'dsh-session-manager/sync',
      version: 2,
      machineId: 'robot-a',
      entries: [
        { id: 's1', cwd: '/x', createdAt: 1, files: [shared], lastPromptAt: 100 },
        { id: 's2', cwd: '/x', createdAt: 1, files: [shared, forkA], lastPromptAt: 100 },
      ],
    }
    const longIndex = {
      unit: 'dsh-session-manager/sync',
      version: 2,
      machineId: 'robot-b',
      entries: [
        { id: 's1', cwd: '/x', createdAt: 1, files: [shared, longer], lastPromptAt: 100 },
        { id: 's2', cwd: '/x', createdAt: 1, files: [shared, forkB], lastPromptAt: 900 },
      ],
    }
    for (const [machine, payload] of [
      ['robot-a', shortIndex],
      ['robot-b', longIndex],
    ] as const) {
      mkdirSync(join(fixture.root, SYNC_NAMESPACE_DIR, machine), { recursive: true })
      writeFileSync(
        join(fixture.root, `${SYNC_NAMESPACE_DIR}/${machine}/${SYNC_INDEX_FILE}`),
        JSON.stringify(payload),
      )
    }
    const library = await readRemoteLibrary(dav, settings(makeMachine('robot-c'), { machineId: 'robot-c' }))
    assert.equal(library.entries.get('s1')?.machine, 'robot-b', '领先的那份（v5 在这台机器上）')
    assert.equal(library.entries.get('s1')?.files.length, 2)
    assert.equal(library.entries.get('s2')?.machine, 'robot-b', '各自写过时按活动时间取更晚的那份')
    assert.equal(library.entries.get('s2')?.files[1]?.sha256, 'bbbb')
    // 老索引（没有活动时间）里各自写过的两份仍然按格子名排序取第一个：结果要确定
    writeFileSync(
      join(fixture.root, `${SYNC_NAMESPACE_DIR}/robot-a/${SYNC_INDEX_FILE}`),
      JSON.stringify({
        ...shortIndex,
        entries: [{ id: 's2', cwd: '/x', createdAt: 1, files: [shared, forkA] }],
      }),
    )
    writeFileSync(
      join(fixture.root, `${SYNC_NAMESPACE_DIR}/robot-b/${SYNC_INDEX_FILE}`),
      JSON.stringify({
        ...longIndex,
        entries: [{ id: 's2', cwd: '/x', createdAt: 1, files: [shared, forkB] }],
      }),
    )
    const legacy = await readRemoteLibrary(dav, settings(makeMachine('robot-d'), { machineId: 'robot-d' }))
    assert.equal(legacy.entries.get('s2')?.machine, 'robot-a', '读不到时间就退回旧标准（结果是确定的）')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：端到端——真 git 认身份，两台机器仓库路径不同、映射为空', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  // 两台机器上各一个**真的**仓库：路径不同、remote 相同（不注入 git，走 createGitRunner）
  const url = 'git@github.com:he0119/demo-proj.git'
  const aSub = join(a.cwd, 'packages', 'web')
  const bSub = join(b.cwd, 'packages', 'web')
  mkdirSync(aSub, { recursive: true })
  mkdirSync(bSub, { recursive: true })
  for (const dir of [a.cwd, b.cwd]) {
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'origin', url], { cwd: dir })
  }
  // B 上这个项目只以"登记过的工作区"出现（库里还没有会话）——候选目录的另一半来源
  registerWorkspace(b, b.cwd)
  // 除了 machineId（同一台宿主上跑两个实例，主机名会撞），两边是同一份配置：url 相同、映射为空
  const config: SyncSettings = { url: '', machineId: 'robot-a', mapping: {} }
  try {
    writeSession(a, 's1', 1000, { cwd: aSub })
    await syncMachine(a, dav, config, { apply: true })
    const remote = await readRemoteLibrary(dav, { ...config, machineId: 'robot-b' })
    assert.equal(remote.entries.get('s1')?.repo, 'github.com/he0119/demo-proj', '真 git 读出来的身份')
    assert.equal(remote.entries.get('s1')?.repoPath, 'packages/web', '仓库内相对路径')

    const outcome = await syncMachine(b, dav, { ...config, machineId: 'robot-b' }, { apply: true })
    assert.deepEqual(outcome.pulled, ['s1'], '一条映射都没配，靠身份应用')
    assert.equal((await scanAllAsync(b.sessionsRoot, decodeAll))[0]?.cwd, bSub)
    assert.equal(readHeader(b, bSub, 's1').cwd, bSub, '应用那条会话的 header 也是本机克隆里的路径')
    assert.notEqual(aSub, bSub)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// ── 测试连接（只读探一次） ────────────────────────────────────────────────

/** 拿一组"探到的东西"造一个远端面：分类是纯判定，不必每次都起真服务。 */
function probeStub(probe: {
  rootStatus: number
  rootOk: boolean
  collectionStatus: number
  collectionExists: boolean
  entries?: Array<{ name: string; kind: 'collection' | 'file' }>
  detail?: string
}): DavPort {
  return {
    baseUrl: 'https://dav.example.com/dsh',
    list: async () => [],
    get: async () => Buffer.alloc(0),
    put: async () => {},
    delete: async () => {},
    ensure: async () => {},
    probe: async () => ({ entries: [], ...probe }),
  }
}

test('sync：测试连接把每种失败分开（码 + 判定依据的状态码，不抛）', async () => {
  const unauthorizedProbe = { rootStatus: 401, rootOk: false, collectionStatus: 0, collectionExists: false, detail: 'PROPFIND … 返回 401 Unauthorized' }
  const cases: Array<[string, Parameters<typeof probeStub>[0], number]> = [
    ['401 认证失败', unauthorizedProbe, 401],
    ['403 没权限', { rootStatus: 403, rootOk: false, collectionStatus: 0, collectionExists: false }, 403],
    ['404 地址不对', { rootStatus: 404, rootOk: false, collectionStatus: 0, collectionExists: false }, 404],
    ['405 不支持 PROPFIND', { rootStatus: 405, rootOk: false, collectionStatus: 0, collectionExists: false }, 405],
    ['501 没实现', { rootStatus: 501, rootOk: false, collectionStatus: 0, collectionExists: false }, 501],
    ['503 服务器出错', { rootStatus: 503, rootOk: false, collectionStatus: 0, collectionExists: false }, 503],
    ['418 认不出来也照实报', { rootStatus: 418, rootOk: false, collectionStatus: 0, collectionExists: false }, 418],
    ['连不上（状态码 0）', { rootStatus: 0, rootOk: false, collectionStatus: 0, collectionExists: false, detail: 'fetch failed' }, 0],
  ]
  const codes = {
    401: 'unauthenticated',
    403: 'forbidden',
    404: 'notFound',
    405: 'unsupported',
    501: 'unsupported',
    503: 'serverError',
    418: 'other',
    0: 'unreachable',
  } as const
  for (const [name, probe, status] of cases) {
    const result = await testSyncConnection(probeStub(probe))
    assert.equal(result.code, codes[status as keyof typeof codes], name)
    assert.equal(result.status, status, name)
    assert.deepEqual(result.machines, [], name)
    assert.equal(result.namespaceExists, false, name)
  }
  // 原始原因原样带出去（界面要把它显示出来），认不出来的码也一样。
  const unauthorized = await testSyncConnection(probeStub(unauthorizedProbe))
  assert.match(String(unauthorized.detail), /401/)
})

test('sync：测试连接把"命名空间还没建"当成功，并列出已有的机器格', async () => {
  // 资源根过了、这一层还没有：成功，且说得清"还没有"。
  const first = await testSyncConnection(
    probeStub({ rootStatus: 207, rootOk: true, collectionStatus: 404, collectionExists: false }),
  )
  assert.deepEqual(first, { code: 'ok', status: 207, namespaceExists: false, machines: [], entries: 0 })

  // 资源根过了、这一层也在：把里面的机器格按名字报出来（文件不算机器格）。
  const existing = await testSyncConnection(
    probeStub({
      rootStatus: 207,
      rootOk: true,
      collectionStatus: 207,
      collectionExists: true,
      entries: [
        { name: 'robot-b', kind: 'collection' },
        { name: 'robot-a', kind: 'collection' },
        // 共享对象库与机器格同级：它不该被念成一台机器（条目数仍然照实算上它）。
        { name: 'attachments', kind: 'collection' },
        { name: 'stray.txt', kind: 'file' },
      ],
    }),
  )
  assert.deepEqual(existing, {
    code: 'ok',
    status: 207,
    namespaceExists: true,
    machines: ['robot-a', 'robot-b'],
    entries: 4,
  })

  // 命名空间那一次不是 404 也不是 207（例如 403）：那才是失败，码取自它。
  const denied = await testSyncConnection(
    probeStub({ rootStatus: 207, rootOk: true, collectionStatus: 403, collectionExists: false }),
  )
  assert.equal(denied.code, 'forbidden')
  assert.equal(denied.status, 403)
})

test('sync：测试连接打真服务——空远端、已有机器格、凭据不对三种情形', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const root = join(SANDBOX, 'probe-dav')
  const fixture = await startDavFixture({ root, auth: { username: 'webdav', password: 's3cret' } })
  try {
    const good = createDavClient({ baseUrl: fixture.url, username: 'webdav', password: 's3cret' })
    const empty = await testSyncConnection(good)
    assert.deepEqual(empty, { code: 'ok', status: 207, namespaceExists: false, machines: [], entries: 0 })

    // 远端已经有这台机器的格子：报出来（这是"地址对不对"最直接的证据）。
    await good.ensure(`${SYNC_NAMESPACE_DIR}/robot-a`)

    // 远端已经推过附件对象（共享对象库那一层就在旁边）：机器清单里不该出现它。
    await good.put(`${SYNC_NAMESPACE_DIR}/attachments/objects/ab/${'ab'.repeat(32)}`, Buffer.from('x'))

    const before = fixture.requests.length

    const withMachine = await testSyncConnection(good)
    assert.deepEqual(withMachine.machines, ['robot-a'])
    assert.equal(withMachine.namespaceExists, true)
    // 只读：探测本身只有两次 PROPFIND，没有 MKCOL / PUT / GET（上面那次 PUT 是造测试数据，不算在探测里）。
    assert.deepEqual(
      fixture.requests.slice(before).map((line) => line.split(' ')[0]),
      ['PROPFIND', 'PROPFIND'],
    )

    const wrong = createDavClient({ baseUrl: fixture.url, username: 'webdav', password: 'nope' })
    const denied = await testSyncConnection(wrong)
    assert.equal(denied.code, 'unauthenticated')
    assert.equal(denied.status, 401)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// 同步是这个插件里唯一"按条走网络"的长动作：本机几百条会话时，一次整库同步就是几百次往返。进度事件
// 是界面在那几十秒里唯一能看的东西，所以这里钉住它的形状与顺序——**发在开始处理一条之前**（`done`
// 是已经做完的条数），跳过的那些不进分母（否则进度条永远走不满）。

test('sync：每开始处理一条报一次进度，拉取与推送各自一段', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('robot-a')
  const b = makeMachine('robot-b')
  // 这一条只关心"按条报进度"，不要 git 身份那一路掺进来：沙箱本身就在一个仓库里，认得出身份的话
  // `far` 会靠"同一个仓库 + 相对路径"落到本机，它就从"落不下来"变成"能拉"了。
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  try {
    writeSession(a, 'one', 1000)
    writeSession(a, 'two', 2000)
    // 第三条在另一个目录里：b 没有它的映射，于是它在计划里是一条 `skip`（落不下来）。进度分母必须
    // 把它排掉——否则界面上会出现"拉到 3 / 3 完成"但库里只多了两条。
    const far = join(SANDBOX, 'far-project')
    mkdirSync(far, { recursive: true })
    writeSession(a, 'far', 3000, { cwd: far })

    const pushing: SyncProgress[] = []
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      titles: { one: '第一条' },
      git: gitNone,
      onProgress: (event) => pushing.push(event),
    })
    assert.deepEqual(
      writePhases(pushing),
      ['push 0/3', 'push 1/3', 'push 2/3'],
      '推那一段：三条各报一次，done 从 0 数起（事件发在开始处理那条之前）',
    )
    assert.deepEqual(
      [...new Set(pushing.filter((event) => event.phase === 'push').map((event) => event.id))].sort(),
      ['far', 'one', 'two'],
    )
    assert.equal(pushing.find((event) => event.id === 'one')?.label, '第一条', 'label 用读到的标题')
    assert.equal(pushing.find((event) => event.id === 'two')?.label, 'two', '读不到标题就退回 id')
    assert.deepEqual(
      planPhases(pushing),
      ['scan 0/3', 'scan 1/3', 'scan 2/3', 'remote 0/0'],
      '应用前先算计划：本机三条会话各报一次、远端索引前后各一条——按下确认后到第一条推送之间不空等',
    )

    const pulling: SyncProgress[] = []
    const outcome = await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
      onProgress: (event) => pulling.push(event),
    })
    assert.deepEqual([...outcome.pulled].sort(), ['one', 'two'])
    assert.deepEqual(
      planPhases(pulling),
      ['remote 0/0'],
      '本机库是空的：扫本机一段一条都数不到，就不报（分母 0 的进度条闪一下只是噪声）',
    )
    assert.deepEqual(
      writePhases(pulling),
      ['pull 0/2', 'pull 1/2'],
      '拉那一段同样逐条报，分母排掉落不下来的那条（`far`：没配映射），也不掺进推送那一段',
    )
    assert.deepEqual(
      [...new Set(pulling.filter((event) => event.phase === 'pull').map((event) => event.id))].sort(),
      ['one', 'two'],
      'skip 的那条不报进度',
    )
    assert.equal(pulling.find((event) => event.id === 'one')?.label, '第一条', '远端记的标题跟着包一起过来')

    // 再同步一次：库里有同 id、远端那份也一样，全是 skip。
    const again: SyncProgress[] = []
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      git: gitNone,
      onProgress: (event) => again.push(event),
    })
    assert.deepEqual(writePhases(again), [], '跳过的那些不进分母，也不报进度——报了进度条就永远走不满')
    assert.deepEqual(
      planPhases(again),
      ['scan 0/2', 'scan 1/2', 'remote 0/0', 'compare 0/2', 'compare 1/2'],
      '全都跳过时也要报算计划那三段：时间照花（读本机、读远端、逐条比对内容），只是没有写入磁盘那两段',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// ── 附件对象：远端共享库（包本身照旧只有日志） ────────────────────────────────

/** 把对象直接放进远端共享库的写入磁盘位置（模拟"另一台机器推过它"）。 */
function seedRemoteObject(root: string, ref: AttachmentRef, bytes: Buffer): void {
  const path = join(root, remoteAttachmentPath(ref))
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

/** 远端共享库的写入磁盘位置（假服务的根就是 `fixture.root`）。 */
function remoteObjectOnDisk(root: string, ref: AttachmentRef): string {
  return join(root, remoteAttachmentPath(ref))
}

/** 这一轮里对共享库发过的请求（`METHOD 路径` 原样，供"一个字节都不该再传"这类断言用）。 */
function objectRequests(fixture: DavFixture, method: 'GET' | 'PUT' | 'PROPFIND'): string[] {
  return fixture.requests.filter(
    (line) => line.startsWith(`${method} `) && line.includes(`/${SYNC_ATTACHMENTS_DIR}/`),
  )
}

test('同步推送：引用的对象进远端共享库，包本身照旧只有日志（v1）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-push') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-push-a')
  const store = makeAttachmentStore('attach-push-store')
  const image = Buffer.from('推送用的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })

    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => store.port,
    })

    assert.deepEqual(outcome.pushed.map((entry) => entry.id), ['s1'])
    assert.deepEqual(
      outcome.attachmentOut,
      { uploaded: 1, skipped: 0, bytes: image.length, missing: 0 },
      '一个对象上传一次，字节数按对象算',
    )
    assert.deepEqual(outcome.attachmentIn, { written: 0, present: 0, bytes: 0 }, '推送这一侧不取对象')
    const hex = ref.id.slice('sha256:'.length)
    assert.deepEqual(
      objectRequests(fixture, 'PUT'),
      [`PUT /dav/${SYNC_NAMESPACE_DIR}/${SYNC_ATTACHMENTS_DIR}/objects/${hex.slice(0, 2)}/${hex}`],
      '远端布局是字面量：命名空间 / attachments / objects / 前两位 / sha',
    )
    assert.deepEqual(readFileSync(remoteObjectOnDisk(fixture.root, ref)), image, '远端那份与本地逐字节相同')

    // 包本身只有日志：格式号照"包里多带了什么"定，一个对象都没带就是 v1、清单里连那一节都没有。
    const parsed = readBundle(await dav.get(remoteBundlePath('robot-a', 's1')))
    assert.equal(parsed.formatVersion, BUNDLE_MIN_FORMAT_VERSION)
    assert.deepEqual(parsed.attachments, [], '包里的对象表是空的：对象走的是共享库那条路')

    // 共享库那一层与机器格同级，列机器格时跳过它（不然远端会多出一台叫 attachments 的"机器"）。
    const remote = await readRemoteLibrary(dav, settings(a, { machineId: 'robot-a' }))
    assert.deepEqual(remote.machines, ['robot-a'])
    assert.deepEqual(
      remote.entries.get('s1')?.attachments,
      [{ kind: 'image', id: ref.id, name: 'image.png' }],
      '附件清单跟着索引一起上去：别的机器补对象时读它就够，不必再解一遍本机日志',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步推送：远端已有的对象不再传第二遍（每轮重推时只有包在动）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-skip') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-skip-a')
  const store = makeAttachmentStore('attach-skip-store')
  // 挑两个 sha 前两位一样的对象：共享库按前两位分桶，同一层里放两个才验得到"这一层只列一次"。
  const one = Buffer.from('共享库前缀撞车-10')
  const two = Buffer.from('共享库前缀撞车-14')
  const refs: AttachmentRef[] = [
    { id: attachmentIdOf(one), kind: 'image' },
    { id: attachmentIdOf(two), kind: 'image' },
  ]
  const config = settings(a, { machineId: 'robot-a' })
  try {
    assert.equal(
      refs[0]!.id.slice('sha256:'.length, 'sha256:'.length + 2),
      refs[1]!.id.slice('sha256:'.length, 'sha256:'.length + 2),
      '这两个对象必须落在同一层目录里（挑这几条数据的前提，不成立这条测试就没在验缓存）',
    )
    store.put(refs[0]!, one)
    store.put(refs[1]!, two)
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(refs[0]!, one.length), attachmentEvent(refs[1]!, two.length)],
    })

    const first = await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })
    assert.deepEqual(first.attachmentOut, { uploaded: 2, skipped: 0, bytes: one.length + two.length, missing: 0 })
    assert.equal(objectRequests(fixture, 'PUT').length, 2)
    assert.equal(objectRequests(fixture, 'PROPFIND').length, 1, '两个对象在同一层：这一层只列一次')

    // 续写一代再推：这条会话这次是 update，包要重推，但对象一个字节都不该再动。
    addGeneration(a, 's1', 5, JSON.stringify({ type: 'turn/end', seq: 9, data: {} }))
    const second = await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })
    assert.deepEqual(second.pushed, [{ id: 's1', action: 'update' }])
    assert.deepEqual(second.attachmentOut, { uploaded: 0, skipped: 2, bytes: 0, missing: 0 })
    assert.equal(objectRequests(fixture, 'PUT').length, 2, '重推的包里一个对象都不再传')
    assert.equal(
      objectRequests(fixture, 'PROPFIND').length,
      2,
      '这次同步照旧把那一层列一次（缓存只在一次同步之内，不是永久记住）',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步推送：本机缺对象时如实报 missing，包照旧推上去', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-missing') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-missing-a')
  const store = makeAttachmentStore('attach-missing-store')
  const image = Buffer.from('本地库里就没有的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    // 只写日志、不往库里放对象：引用在、字节不在。
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => store.port,
    })
    assert.deepEqual(outcome.pushed.map((entry) => entry.id), ['s1'], '一个对象缺了不挡这一条会话')
    assert.deepEqual(outcome.attachmentOut, { uploaded: 0, skipped: 0, bytes: 0, missing: 1 })
    assert.equal(existsSync(remoteObjectOnDisk(fixture.root, ref)), false)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步拉取：包只有日志时，缺的对象从共享库取回（0o400），本机已有的一个字节都不取', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-pull') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-pull-a')
  const b = makeMachine('attach-pull-b')
  const storeA = makeAttachmentStore('attach-pull-store-a')
  const storeB = makeAttachmentStore('attach-pull-store-b')
  const image = Buffer.from('拉过去的那张图')
  const notes = Buffer.from('拉过去的那个文件对象')
  const imageRef: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  const fileRef: AttachmentRef = { id: attachmentIdOf(notes), kind: 'file', name: 'notes.txt' }
  try {
    storeA.put(imageRef, image)
    storeA.put(fileRef, notes)
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(imageRef, image.length), attachmentEvent(fileRef, notes.length, 'notes.txt')],
    })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
    })

    // B 本来就有那张图（另一条会话早先带过来过）：这一个不该再取，另一个（文件对象）要取回来。
    storeB.put(imageRef, image)
    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const outcome = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(outcome.pulled, ['s1'])
    assert.deepEqual(
      outcome.attachmentIn,
      { written: 1, present: 1, bytes: notes.length },
      '已有的那个按 present 记，缺的那个按 written 记',
    )
    assert.deepEqual(outcome.attachmentOut, { uploaded: 0, skipped: 0, bytes: 0, missing: 0 })
    // 落点是宿主那条带名字的路径：名字在日志的引用里，本机缺名字就算不出这个位置。
    assert.deepEqual(readFileSync(storeB.pathOf(fileRef)), notes, '文件对象落在宿主那条带名字的路径上')
    assert.deepEqual(
      storeB.pathOf(fileRef),
      join(storeB.root, 'files', fileRef.id.slice(7, 9), fileRef.id.slice(7), 'notes.txt'),
    )
    assert.equal(statSync(storeB.pathOf(fileRef)).mode & 0o777, 0o400, '应用的对象权限位照本机附件库的规格')
    assert.deepEqual(
      objectRequests(fixture, 'GET').map((line) => line.includes(fileRef.id.slice('sha256:'.length))),
      [true],
      '只取缺的那一个，本机已有的那个一次都不取',
    )
    assert.equal(
      objectRequests(fixture, 'GET')[0]?.includes(`/${SYNC_ATTACHMENTS_DIR}/file-objects/`),
      true,
      '文件对象走 file-objects 那个库（与宿主本机那两个库同形，不是都塞进 objects）',
    )

    // 再同步一次：两个对象本机都有了，一个字节都不该再取（远端那份也没变，整条会话都是 skip）。
    await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.equal(objectRequests(fixture, 'GET').length, 1, '本机已有的对象不再取第二遍')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步拉取：远端共享库里没有这个对象时只记问题，会话照旧可用', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-absent') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-absent-a')
  const b = makeMachine('attach-absent-b')
  const storeB = makeAttachmentStore('attach-absent-store-b')
  const image = Buffer.from('远端也没有的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    // A 这台机器没有附件服务：包只有日志，共享库里也没有这个对象。
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    const pushing = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    assert.equal(pushing.attachmentOut, undefined, '宿主没有附件服务时这一项缺席，不是零')

    const outcome = await syncMachine(
      b,
      dav,
      settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }),
      { apply: true, attachments: () => storeB.port },
    )
    assert.deepEqual(outcome.pulled, ['s1'], '一个对象取不回来不挡这一条会话应用')
    assert.deepEqual(outcome.attachmentIn, { written: 0, present: 0, bytes: 0 })
    assert.equal(existsSync(storeB.pathOf(ref)), false)
    // 整轮汇总成一句，且**不点名**单个对象：这是"持有这些对象的机器还没推送它们"这一种状态，
    // 一个会话引用几十张图时逐条报会把问题清单淹掉。数报在那句里，是哪条会话由 `absentAttachments`
    // 说（界面据此逐条点名、给出「只看这一条」）。
    assert.deepEqual(
      outcome.problems,
      ['本机有 1 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 1 条会话'],
    )
    assert.deepEqual(outcome.absentAttachments, [{ sessionId: 's1', count: 1 }], '说得出是哪条会话')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步进度：附件对象那一段也报 attach（带发起它的那条会话，补对象那趟不带）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-progress') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-progress-a')
  const b = makeMachine('attach-progress-b')
  const storeA = makeAttachmentStore('attach-progress-store-a')
  const storeB = makeAttachmentStore('attach-progress-store-b')
  const image = Buffer.from('这一张只为了看进度')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    writeSession(a, 's1', 1000, { title: '带图的那条', eventLines: [attachmentEvent(ref, image.length)] })
    storeA.put(ref, image)

    // 推：对象那一段也报 attach，label 是这条会话的名字（几兆字节在给谁搬）。
    const pushed: SyncProgress[] = []
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
      // 标题由测试数据给（真宿主从投影缓存读）：label 断言要的正是"读到的那个名字"。
      titles: { s1: '带图的那条' },
      onProgress: (event) => pushed.push(event),
    })
    assert.deepEqual(attachPhases(pushed), ['attach 0/1'], '推对象时报一段，分母是这条会话要看的对象数')
    const pushAttach = pushed.find((event) => event.phase === 'attach')
    assert.equal(pushAttach?.label, '带图的那条', 'label 说明这一段在给哪条会话搬')
    assert.equal(pushAttach?.id, ref.id, 'id 是当前那一个对象')

    // 拉：同一条会话的另一台机器也报（包只有日志，对象从共享库取）。
    const pulled: SyncProgress[] = []
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      attachments: () => storeB.port,
      onProgress: (event) => pulled.push(event),
    })
    const pullAttach = pulled.find((event) => event.phase === 'attach')
    assert.deepEqual(attachPhases(pulled), ['attach 0/1'])
    assert.equal(pullAttach?.label, '带图的那条', '拉取那一段同样点名是哪条会话')

    // 补对象那一趟：日志两边一样、本机缺对象。它也报，但**不带 label**——它不属于任何一条会话。
    rmSync(storeB.pathOf(ref), { force: true })
    const repaired: SyncProgress[] = []
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }), {
      apply: true,
      attachments: () => storeB.port,
      onProgress: (event) => repaired.push(event),
    })
    const repairAttach = repaired.find((event) => event.phase === 'attach')
    assert.deepEqual(attachPhases(repaired), ['attach 0/1'], '补对象那趟也报（以前这一趟一个字都不报）')
    assert.equal(repairAttach?.label, undefined, '补对象那一趟不属于任何一条会话，不给 label')
    assert.equal(existsSync(storeB.pathOf(ref)), true, '而对象确实补回来了')

    // 分拣标准：远端已经有的对象**不进分母**。A 那条会话再长一代重推一次，它的对象远端早有，
    // 于是这一次一个 attach 都不该报（报了就会出现"正在传 1 / 1"却一个字节都没传）。
    addGeneration(a, 's1', 5, '{"type":"user/message","seq":9}')
    const again: SyncProgress[] = []
    const repush = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
      onProgress: (event) => again.push(event),
    })
    assert.deepEqual(repush.pushed, [{ id: 's1', action: 'update' }], '这一条确实重推了（日志长了一代）')
    assert.deepEqual(repush.attachmentOut, { uploaded: 0, skipped: 1, bytes: 0, missing: 0 })
    assert.deepEqual(attachPhases(again), [], '远端早有的对象不进分母：一个 attach 都不报')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步拉取：两条会话各缺一个对象时也只汇总一句（数量按对象去重）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-absent-many') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-absent-many-a')
  const b = makeMachine('attach-absent-many-b')
  const storeB = makeAttachmentStore('attach-absent-many-store-b')
  const first = Buffer.from('第一条会话要的那张图')
  const second = Buffer.from('第二条会话要的那张图')
  const refOne: AttachmentRef = { id: attachmentIdOf(first), kind: 'image' }
  const refTwo: AttachmentRef = { id: attachmentIdOf(second), kind: 'image' }
  try {
    // A 没有附件服务：三条会话的包都只有日志，共享库里那两个对象都没有（前两条引用的是**同一个**）。
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(refOne, first.length)] })
    writeSession(a, 's2', 2000, { eventLines: [attachmentEvent(refOne, first.length)] })
    writeSession(a, 's3', 3000, { eventLines: [attachmentEvent(refTwo, second.length)] })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    const outcome = await syncMachine(
      b,
      dav,
      settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }),
      { apply: true, attachments: () => storeB.port },
    )
    assert.deepEqual([...outcome.pulled].sort(), ['s1', 's2', 's3'], '三条都应用，取不回对象不挡它们')
    assert.deepEqual(outcome.attachmentIn, { written: 0, present: 0, bytes: 0 })
    assert.deepEqual(
      outcome.problems,
      // 两条会话引用同一个对象：按**对象**算 2 个（去重），不是按引用次数算 3 个。
      ['本机有 2 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 3 条会话'],
    )
    // 按会话折：三条各缺一个（前两条共用同一个对象，但那仍然只有一个是它们引用的）。
    assert.deepEqual(
      [...(outcome.absentAttachments ?? [])].sort((left, right) => (left.sessionId < right.sessionId ? -1 : 1)),
      [
        { sessionId: 's1', count: 1 },
        { sessionId: 's2', count: 1 },
        { sessionId: 's3', count: 1 },
      ],
      '每一条引用过这些对象的会话都点名，不按对象去重',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：本机已有那条会话（计划里是 skip）也去共享库把缺的对象补回来', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-repair') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-repair-a')
  const b = makeMachine('attach-repair-b')
  const storeA = makeAttachmentStore('attach-repair-store-a')
  const storeB = makeAttachmentStore('attach-repair-store-b')
  const image = Buffer.from('补回来的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    storeA.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
    })

    // 第一次拉取发生在"对象能跟着同步走"之前的样子：日志写进去了，对象一个都没来。
    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const first = await syncMachine(b, dav, config, { apply: false })
    assert.deepEqual(first.plan.pullIds, ['s1'])
    await syncMachine(b, dav, config, { apply: true })
    assert.equal(existsSync(storeB.pathOf(ref)), false, '没有附件服务时对象不会跟着日志过来')

    // 这次带着附件接口同步：两边日志一模一样（计划里没有一条要拉），但本机缺那个对象——补对象那一步
    // 才是这条路能修好"早就拉坏了的会话"的地方。
    const repair = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(repair.pulled, [], '日志两边一样，没有一条要拉')
    assert.deepEqual(repair.attachmentIn, { written: 1, present: 0, bytes: image.length })
    assert.deepEqual(readFileSync(storeB.pathOf(ref)), image)
    assert.equal(repair.problems.length, 0, '补上了就不该报问题')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：远端共享库里也没有时汇总成一句，不逐条刷屏', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-repair-absent') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-repair-absent-a')
  const b = makeMachine('attach-repair-absent-b')
  const storeB = makeAttachmentStore('attach-repair-absent-store-b')
  const one = Buffer.from('第一张')
  const two = Buffer.from('第二张')
  const refs: AttachmentRef[] = [
    { id: attachmentIdOf(one), kind: 'image' },
    { id: attachmentIdOf(two), kind: 'image' },
  ]
  try {
    writeSession(a, 's1', 1000, {
      eventLines: refs.map((ref, index) => attachmentEvent(ref, index === 0 ? one.length : two.length)),
    })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, config, { apply: true })
    const repair = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(repair.attachmentIn, { written: 0, present: 0, bytes: 0 })
    assert.deepEqual(
      repair.problems.filter((line) => line.includes('在远端共享库里也没有')),
      ['本机有 2 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 1 条会话'],
      '缺两个也只说一句，而且把数说清楚',
    )
    assert.deepEqual(
      repair.absentAttachments,
      [{ sessionId: 's1', count: 2 }],
      '补对象这一路同样点名：这条会话的两个对象两边都没有',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步拉取：导入会话（deepseek-chat-export）的合成引用不报「缺附件」', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-imported-pull') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-imported-pull-a')
  const b = makeMachine('attach-imported-pull-b')
  const storeB = makeAttachmentStore('attach-imported-pull-store-b')
  /*
   * 导入器给非图片文件写的是**合成**引用：id 由导出里的文件 id 算出来，字节从来没有进过任何附件库
   * （见 `syntheticFileRef()`）。这里照那个形状造一个。
   */
  const synthetic: AttachmentRef = {
    id: attachmentIdOf(Buffer.from('deepseek-chat-export:file-1')),
    kind: 'file',
    name: 'paper.pdf',
  }
  try {
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(synthetic, 1024, 'paper.pdf'), assistantSourceEvent('deepseek-chat-export')],
    })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    // 拉取那条路：标志从**包里**的日志读（本机那份这会儿还不存在）。
    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    const pulled = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(pulled.pulled, ['s1'])
    assert.deepEqual(
      pulled.problems.filter((line) => line.includes('在远端共享库里也没有')),
      [],
      '导入会话的合成引用没有字节可等，不报',
    )
    assert.equal(pulled.absentAttachments, undefined, '也不点名')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：导入会话里真有的对象照旧取回，不因为整条会话被认出来就丢', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-imported-mixed') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-imported-mixed-a')
  const b = makeMachine('attach-imported-mixed-b')
  const storeA = makeAttachmentStore('attach-imported-mixed-store-a')
  const storeB = makeAttachmentStore('attach-imported-mixed-store-b')
  // 导入会话里的**图片**是真存下来的（导出带字节时导入器会写进附件库）：它必须照旧被取回。
  const image = Buffer.from('导入会话里那张图')
  const imageRef: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  const synthetic: AttachmentRef = {
    id: attachmentIdOf(Buffer.from('deepseek-chat-export:file-2')),
    kind: 'file',
    name: 'paper.pdf',
  }
  try {
    storeA.put(imageRef, image)
    writeSession(a, 's1', 1000, {
      eventLines: [
        attachmentEvent(imageRef, image.length),
        attachmentEvent(synthetic, 1024, 'paper.pdf'),
        assistantSourceEvent('deepseek-chat-export'),
      ],
    })
    // 推送那一侧得带着附件库，图片才会真的传进共享库（没有它的宿主只能记 missing）。
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true, attachments: () => storeA.port })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    // 先只拉日志（这个宿主没有附件服务），再带着附件服务补一次对象：走的是补对象那一条路。
    await syncMachine(b, dav, config, { apply: true })
    const repair = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(repair.attachmentIn, { written: 1, present: 0, bytes: image.length }, '图片照旧从共享库取回')
    assert.equal(existsSync(storeB.pathOf(imageRef)), true)
    assert.deepEqual(
      repair.problems.filter((line) => line.includes('在远端共享库里也没有')),
      [],
      '同一批里那个合成引用不报',
    )
    assert.equal(repair.absentAttachments, undefined)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：同一个对象还被真实会话引用时照旧报（只忽略「引用它的全是导入会话」）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-imported-shared') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-imported-shared-a')
  const b = makeMachine('attach-imported-shared-b')
  const storeB = makeAttachmentStore('attach-imported-shared-store-b')
  const one = Buffer.from('两条会话共用的那个对象')
  const shared: AttachmentRef = { id: attachmentIdOf(one), kind: 'image' }
  try {
    // s1 是导入会话，s2 是普通会话（`workbuddy` 来源），两条引用同一个对象。
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(shared, one.length), assistantSourceEvent('deepseek-chat-export')],
    })
    writeSession(a, 's2', 2000, {
      eventLines: [attachmentEvent(shared, one.length), assistantSourceEvent('workbuddy')],
    })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, config, { apply: true })
    const repair = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(
      repair.problems.filter((line) => line.includes('在远端共享库里也没有')),
      ['本机有 1 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 2 条会话'],
      '真实会话也引用了它：这条缺失仍然要报',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步（没有附件服务）：远端连共享库那一层都不建，行为与升级前逐字节相同', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-noport') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-noport-a')
  const store = makeAttachmentStore('attach-noport-store')
  const image = Buffer.from('没有附件服务时的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true })
    assert.deepEqual(outcome.pushed.map((entry) => entry.id), ['s1'])
    assert.equal(outcome.attachmentIn, undefined)
    assert.equal(outcome.attachmentOut, undefined)
    assert.equal(existsSync(join(fixture.root, remoteAttachmentPath(ref))), false)
    assert.equal(objectRequests(fixture, 'PROPFIND').length, 0, '一个对象都不扫、一层目录都不列')
    assert.equal(readBundle(await dav.get(remoteBundlePath('robot-a', 's1'))).formatVersion, BUNDLE_MIN_FORMAT_VERSION)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步：机器标识撞上共享对象库那个保留名时明说，而不是让自己的格子谁都读不到', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-reserved') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-reserved-a')
  try {
    writeSession(a, 's1', 1000)
    // `attachments` 这一层被共享对象库占了：别的机器列机器格时会跳过它，这台机器推上去的东西谁也读不到。
    const reserved = await syncMachine(a, dav, settings(a, { machineId: 'attachments' }), { apply: false })
    assert.equal(reserved.plan.ok, false)
    assert.deepEqual(
      reserved.plan.problems,
      ['机器标识不能叫 attachments：这个名字留给远端共享的附件对象库了（改 sync.machineId）'],
    )

    // 换个名字照旧一切正常（这条只是把哨兵钉在"正好撞上"那一侧）。
    const fine = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: false })
    assert.equal(fine.plan.ok, true)
    assert.deepEqual(fine.plan.problems, [])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步拉取：远端那份包自带对象（v2）时由导入应用，不去共享库白跑一趟', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-packed') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-packed-a')
  const b = makeMachine('attach-packed-b')
  const storeA = makeAttachmentStore('attach-packed-store-a')
  const storeB = makeAttachmentStore('attach-packed-store-b')
  const image = Buffer.from('包里自带的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    storeA.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    const [source] = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.ok(source !== undefined)
    const log = source.files[0]
    assert.ok(log !== undefined)

    // 远端那一份是**自带对象**的 v2 包（旧版本推上去的、或别人手工放上去的）：同步这一侧照旧读得懂。
    await putRemoteSession(dav, 'robot-a', {
      id: 's1',
      createdAt: 1000,
      logPath: log.path,
      logName: log.name,
      logVersion: log.version,
      cwd: a.cwd,
    })
    const packed = buildBundle(
      [{ id: 's1', cwd: a.cwd, createdAt: 1000, dir: source.dir, files: source.files }],
      { now: '2026-10-01T00:00:00.000Z', attachments: { port: storeA.port, decodeAll } },
    )
    assert.equal(readBundle(packed).attachments.length, 1, '前提：这一份包确实自带对象')
    await dav.put(remoteBundlePath('robot-a', 's1'), packed)

    const outcome = await syncMachine(
      b,
      dav,
      settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } }),
      { apply: true, attachments: () => storeB.port },
    )
    assert.deepEqual(outcome.pulled, ['s1'])
    assert.deepEqual(outcome.attachmentIn, { written: 1, present: 0, bytes: image.length }, '随包来的对象也算进这次搬了几个')
    assert.deepEqual(readFileSync(storeB.pathOf(ref)), image)
    assert.equal(objectRequests(fixture, 'GET').length, 0, '包里已经带着它了，不必去共享库取')
    assert.deepEqual(outcome.problems, [], '也不该因为共享库里没有它而报一句')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：后台那条只推不拉的路不跑它（整库扫一遍只花在手动同步上）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-pushonly') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-pushonly-a')
  const b = makeMachine('attach-pushonly-b')
  const storeA = makeAttachmentStore('attach-pushonly-store-a')
  const storeB = makeAttachmentStore('attach-pushonly-store-b')
  const image = Buffer.from('只该手动同步才补的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    storeA.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
    })

    // B 早先不带附件服务拉过一次：会话在库里、对象一个没有。
    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, config, { apply: true })

    const auto = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port, pushOnly: true })
    assert.deepEqual(auto.attachmentIn, { written: 0, present: 0, bytes: 0 })
    assert.equal(existsSync(storeB.pathOf(ref)), false, '后台那一路不补对象')
    assert.equal(objectRequests(fixture, 'GET').length, 0)

    const manual = await syncMachine(b, dav, config, { apply: true, attachments: () => storeB.port })
    assert.deepEqual(manual.attachmentIn, { written: 1, present: 0, bytes: image.length }, '手动同步才补')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：索引里记着附件清单时不再解本机日志（老条目才扫一次）', { skip: process.platform === 'win32' }, async () => {
  /*
   * 判据是"本机这条日志读不动了也照样能补"。先把日志的读权限收掉（`0o000`），再走"预览 → 应用"：
   * 预览那一步还读得动（先算指纹、扫描会话头），应用这一步只有补对象会去读日志——它要是去读了，
   * 这里会直接 EACCES 把同步炸掉；实际补上了，就说明它用的是索引里那份清单。
   */
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-index') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-index-a')
  const b = makeMachine('attach-index-b')
  const storeA = makeAttachmentStore('attach-index-store-a')
  const storeB = makeAttachmentStore('attach-index-store-b')
  const image = Buffer.from('索引里记过的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    storeA.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => storeA.port,
    })

    // B 先把日志拉下来，但那时没有附件服务：对象一个都没来。
    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, config, { apply: true })
    assert.equal(existsSync(storeB.pathOf(ref)), false)

    const deps = syncDepsOf(b, dav, config, { attachments: () => storeB.port })
    const prepared = await prepareSync(deps)
    const file = prepared.local.find((session) => session.id === 's1')?.files[0]
    assert.ok(file !== undefined)
    chmodSync(file.path, 0o000)
    const events: SyncProgress[] = []
    try {
      const outcome = await syncPrepared(deps, prepared, { onProgress: (event) => events.push(event) })
      assert.deepEqual(outcome.attachmentIn, { written: 1, present: 0, bytes: image.length }, '读不动日志也把对象补了回来')
      assert.deepEqual(readFileSync(storeB.pathOf(ref)), image)
      assert.ok(
        events.some((event) => event.phase === 'attachScan' && event.total === 1),
        '补对象之前逐条核对，报 attachScan（整库扫描也要有进度）',
      )
    } finally {
      chmodSync(file.path, 0o644)
    }
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：老索引没有附件清单时，扫一次顺手补进自己那一格', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-learn') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-learn-a')
  const store = makeAttachmentStore('attach-learn-store')
  const image = Buffer.from('补进索引的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  const config = settings(a, { machineId: 'robot-a' })
  const indexPath = join(fixture.root, remoteIndexPath('robot-a'))
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    writeSession(a, 's2', 2000)
    await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })

    // 把两份清单都抹掉，装成"升级前写下的老条目"：这一趟没有任何会话要推，补对象那一步只能自己扫。
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { entries: Array<{ id: string; attachments?: unknown }> }
    for (const entry of index.entries) delete entry.attachments
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')

    const again = await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })
    assert.deepEqual(again.pushed, [], '日志没变，一条都不推')
    const after = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      entries: Array<{ id: string; attachments?: unknown }>
    }
    assert.deepEqual(
      after.entries.find((entry) => entry.id === 's1')?.attachments,
      [{ kind: 'image', id: ref.id, name: 'image.png' }],
      '扫过之后补进自己那一格：下一次（重启之后）不必再解一遍',
    )
    assert.deepEqual(
      after.entries.find((entry) => entry.id === 's2')?.attachments,
      [],
      '一个都没引用的也要记成空数组：空数组是"查过、没有"，与"没查过"分得开',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：索引里记着「导入会话」时不解日志、也不报缺附件', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-imported-index') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-imported-index-a')
  const b = makeMachine('attach-imported-index-b')
  const storeA = makeAttachmentStore('attach-imported-index-store-a')
  const storeB = makeAttachmentStore('attach-imported-index-store-b')
  const synthetic: AttachmentRef = {
    id: attachmentIdOf(Buffer.from('deepseek-chat-export:file-3')),
    kind: 'file',
    name: 'paper.pdf',
  }
  try {
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(synthetic, 1024, 'paper.pdf'), assistantSourceEvent('deepseek-chat-export')],
    })
    // 推送那一侧把"这条是导入的"写进自己那格的索引（本机也没有那个对象，只能记 missing）。
    await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), { apply: true, attachments: () => storeA.port })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    await syncMachine(b, dav, config, { apply: true })

    const deps = syncDepsOf(b, dav, config, { attachments: () => storeB.port })
    const prepared = await prepareSync(deps)
    const file = prepared.local.find((session) => session.id === 's1')?.files[0]
    assert.ok(file !== undefined)
    /*
     * 判据来自条目里那个标记，不是又解了一遍日志：清空引用缓存再跑这一趟，跑完这份日志不该出现在
     * 缓存里（`attachmentRefsOfFile()` 每解一份就把它记进去）。
     */
    attachmentRefCache.clear()
    const outcome = await syncPrepared(deps, prepared, {})
    assert.equal(attachmentRefCache.has(file.path), false, '补对象那一步没有解这份日志')
    assert.deepEqual(
      outcome.problems.filter((line) => line.includes('在远端共享库里也没有')),
      [],
      '条目记着导入会话：合成引用不报',
    )
    assert.equal(outcome.absentAttachments, undefined)
    assert.deepEqual(outcome.attachmentIn, { written: 0, present: 0, bytes: 0 })
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：自己那格的条目缺导入标记时，扫一次判出来并写回索引', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-imported-learn') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-imported-learn-a')
  const store = makeAttachmentStore('attach-imported-learn-store')
  const config = settings(a, { machineId: 'robot-a' })
  const indexPath = join(fixture.root, remoteIndexPath('robot-a'))
  const synthetic: AttachmentRef = {
    id: attachmentIdOf(Buffer.from('deepseek-chat-export:file-4')),
    kind: 'file',
    name: 'paper.pdf',
  }
  try {
    writeSession(a, 's1', 1000, {
      eventLines: [attachmentEvent(synthetic, 1024, 'paper.pdf'), assistantSourceEvent('deepseek-chat-export')],
    })
    await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })

    // 装成"升级前写下的老条目"：把标记抹掉，这一趟没有任何会话要推，判据只能自己扫一遍。
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      entries: Array<{ id: string; imported?: boolean }>
    }
    for (const entry of index.entries) delete entry.imported
    writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')

    const again = await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })
    assert.deepEqual(again.pushed, [], '日志没变，一条都不推')
    const after = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      entries: Array<{ id: string; imported?: boolean }>
    }
    assert.equal(
      after.entries.find((entry) => entry.id === 's1')?.imported,
      true,
      '扫出来之后补进自己那一格：下一次（重启之后）不必再解一遍',
    )
    assert.deepEqual(
      again.problems.filter((line) => line.includes('在远端共享库里也没有')),
      [],
      '判出来是导入会话，合成引用不报',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('isImportedSessionLog：按 assistant 的来源名判，正文里提到那个包名不算', () => {
  assert.equal(isImportedSessionLog(''), false, '空日志不是导入会话')
  assert.equal(isImportedSessionLog(assistantSourceEvent('deepseek-chat-export')), true, '来源名对上才算')

  /*
   * 反例（实测踩过的那条）：正文里出现过这个包名，来源却是别的 provider。纯子串判会把它当成导入会话，
   * 于是它真正缺的附件永远不报了。
   */
  const decoy = [
    JSON.stringify({
      type: 'user/message',
      data: { content: [{ type: 'text', text: '装 @deepseek-ai/dsh-deepseek-chat-import 之后就能导入' }] },
    }),
    JSON.stringify({ type: 'tool/result', data: { output: 'provider: deepseek-chat-export' } }),
    assistantSourceEvent('workbuddy', '我们说的是 deepseek-chat-export', 'global:deepseek-v4.1-flash'),
  ].join('\n')
  assert.equal(isImportedSessionLog(decoy), false, '字符串出现不等于来源名对上')

  // 崩在写入中途的半截行：跳过它，不炸也不误判。
  const truncated = '{"type":"assistant/message","data":{"message":{"source":{"provider":"deepseek-chat-export"'
  assert.equal(isImportedSessionLog(`${truncated}\n`), false)
})

test('附件引用按文件缓存：戳没变就复用，改写之后重算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshsm-attach-cache-'))
  try {
    const machine = { sessionsRoot: dir, cwd: '/home/u/dev/cache', registryPath: join(dir, 'registry.json') } as Machine
    const image = Buffer.from('缓存用的那张图')
    const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
    writeSession(machine, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    const cache = createAttachmentRefCache()
    const files = async (): Promise<Awaited<ReturnType<typeof scanAllAsync>>[number]['files']> => (await scanAllAsync(dir, decodeAll))[0]?.files ?? []
    const first = await attachmentRefsOfFiles(await files(), cache)
    assert.equal(first.refs.length, 1)
    assert.equal(first.imported, false, '没有导入来源的日志不算导入会话')
    assert.equal(cache.size, 1, '一个文件只占一项')
    assert.deepEqual(await attachmentRefsOfFiles(await files(), cache), first, '戳没变就给同一份结论')

    // 改写同一份文件（追加一条新引用）：戳变了，缓存必须跟着重算。
    const file = (await files())[0]
    assert.ok(file !== undefined)
    const second = Buffer.from('第二张图')
    const refTwo: AttachmentRef = { id: attachmentIdOf(second), kind: 'image' }
    writeFileSync(file.path, Buffer.concat([readFileSync(file.path), encodeRawFrame(`${attachmentEvent(refTwo, second.length)}\n`)]))
    const updated = await attachmentRefsOfFiles(await files(), cache)
    assert.equal(updated.refs.length, 2, '新引用扫得出来')
    assert.equal(cache.size, 1, '同一个路径还是只占一项（换掉旧的那份）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('contentFingerprintChunked：与整份哈希逐字段相同（分块不换标准）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshsm-fp-chunked-'))
  try {
    const header: SessionHeader = {
      type: 'session',
      version: 4,
      id: 'session-chunk',
      createdAt: 1,
      cwd: '/home/u/dev/chunk',
      isSeeded: false,
      delegationDepth: 0,
    }
    const path = join(dir, 'session.v4.jsonl.zstd')
    const body = Array.from({ length: 40 }, (_, index) => `{"type":"event","seq":${String(index)}}\n`).join('')
    writeFileSync(
      path,
      Buffer.concat([encodeRawFrame(JSON.stringify(header) + '\n'), ...body.split('\n').filter(Boolean).map((line) => encodeRawFrame(line + '\n'))]),
    )
    const whole = contentFingerprint(path, 4, 'zstd', decodeAll)
    const chunked = await contentFingerprintChunked(path, 4, 'zstd', decodeAll)
    assert.deepEqual(chunked, whole, '分块哈希与整份哈希给出同一个 sha256 与 bytes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('同步补对象：这条会话早就推上去了（旧版本只推了日志），再同步一次把缺的对象补传上去', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-repush') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-repush-a')
  const store = makeAttachmentStore('attach-repush-store')
  const image = Buffer.from('旧版本推上去的会话缺的那张图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  const config = settings(a, { machineId: 'robot-a' })
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })

    // 老样子推一次（这个宿主没有附件服务）：远端有了这条会话与它的索引，共享库里一个对象都没有。
    await syncMachine(a, dav, config, { apply: true })
    assert.equal(existsSync(remoteObjectOnDisk(fixture.root, ref)), false)

    // 换上带附件服务的版本之后再同步：日志与远端逐字节一样（计划里是"不动"），但对象要补上去。
    const outcome = await syncMachine(a, dav, config, { apply: true, attachments: () => store.port })
    assert.deepEqual(outcome.pushed, [], '日志两边一样，没有一条要推')
    assert.deepEqual(outcome.attachmentOut, { uploaded: 1, skipped: 0, bytes: image.length, missing: 0 })
    assert.deepEqual(readFileSync(remoteObjectOnDisk(fixture.root, ref)), image)
    assert.deepEqual(outcome.problems, [])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步补对象：远端压根不认得的那条会话（空白会话）不替它往共享库传对象', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-attach-unknown') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('attach-unknown-a')
  const store = makeAttachmentStore('attach-unknown-store')
  const image = Buffer.from('那条根本没同步过的会话里的图')
  const ref: AttachmentRef = { id: attachmentIdOf(image), kind: 'image' }
  try {
    store.put(ref, image)
    writeSession(a, 's1', 1000, { eventLines: [attachmentEvent(ref, image.length)] })
    // 宿主说这条是空白会话：整类不参与同步（既不推日志，也不该替它把对象占进远端共享库）。
    const outcome = await syncMachine(a, dav, settings(a, { machineId: 'robot-a' }), {
      apply: true,
      attachments: () => store.port,
      sessionMeta: () => ({ blank: true }),
    })
    assert.deepEqual(outcome.pushed, [])
    assert.deepEqual(outcome.attachmentOut, { uploaded: 0, skipped: 0, bytes: 0, missing: 0 })
    assert.equal(
      existsSync(remoteObjectOnDisk(fixture.root, ref)),
      false,
      '远端压根不认得这条会话，不替它往共享库里放东西',
    )
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})


// ── 判据只有一条：谁是谁的前缀（代次与哈希只是快筛） ─────────────────────────────

const contentOf = (relation: DiffRelation, localTail = 0, remoteTail = 0): ContentRelation => ({ relation, localTail, remoteTail })

test('sync：relation 认内容关系——续写 / 被续写 / 真分叉各归各位', () => {
  const v0 = fp(0, 'a')
  assert.equal(relation([v0, fp(1, 'c')], [v0, fp(1, 'b')], contentOf('local-extends', 2, 0)), 'local-ahead')
  assert.equal(relation([v0, fp(1, 'b')], [v0, fp(1, 'c')], contentOf('remote-extends', 0, 2)), 'remote-ahead')
  assert.equal(relation([v0, fp(1, 'c')], [v0, fp(1, 'b')], contentOf('forked', 1, 1)), 'diverged')
  assert.equal(relation([v0, fp(1, 'c')], [v0, fp(1, 'b')], contentOf('same')), 'identical')
  // 没算内容关系的那些对照旧归分叉：两条都不动（下限是不丢内容）。
  assert.equal(relation([v0, fp(1, 'c')], [v0, fp(1, 'b')]), 'diverged')
  // 快筛已经定了的不受内容关系摆布：两边说的是同一件事。
  assert.equal(relation([v0, fp(1, 'b')], [v0], contentOf('forked', 1, 1)), 'local-ahead')
})

test('sync：计划——代次筛不动的对按内容关系归类，说明写"续写了几条"', () => {
  // 计划阶段只为"两边都有"的会话算指纹：sha 编进文件路径，假哈希再拆回来。
  const fakeHash = (path: string, version: number): FileFingerprint => ({
    version,
    bytes: 1,
    sha256: path.split('@')[0] ?? '',
  })
  const base = {
    local: [fakeSession('s1', [['a', 0], ['c', 1]])],
    remote: remoteOf([
      { machine: 'robot-a', id: 's1', cwd: '/home/a/dev/proj', files: [fp(0, 'a'), fp(1, 'b')] },
    ]),
    mapping: new Map([['/home/a/dev/proj', '/opt/work/proj']]),
    hashFile: fakeHash,
    isDirectory: () => true,
  }
  // 没有内容关系：快筛分不出，两条都不动，这一对进"要内容判据"名单。
  const before = planSync(base)
  assert.deepEqual(before.push.map((entry) => entry.code), ['diverged'])
  assert.deepEqual(before.needsContent, ['s1'])
  // 有了内容关系（远端那份是本机的前缀）：归"本机领先"，自动推送，说明按结论说话。
  const after = planSync({ ...base, contentRelations: new Map([['s1', contentOf('local-extends', 2, 0)]]) })
  assert.deepEqual(after.push.map((entry) => entry.code), ['local-ahead'])
  assert.deepEqual(after.pushIds, ['s1'])
  assert.match(after.push[0]?.reason ?? '', /本机续写了 2 条/)
  assert.deepEqual(after.needsContent, [])
  // 真分叉照旧进时间桶，说明里带上两边各多几条（不再拿"两边各自写过"当分组名）。
  const forked = planSync({ ...base, contentRelations: new Map([['s1', contentOf('forked', 1, 2)]]) })
  assert.match(forked.push[0]?.reason ?? '', /各自写了对方没有的条目（本机多 1 条、robot-a 多 2 条）/)
})

test('同步内容判据：两边都没再动的那一对，第二轮不再去远端取包、也不再重解日志', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-relate-cache') })
  const inner = createDavClient({ baseUrl: fixture.url })
  /** 这一轮取了几次会话包（`.dshsess`）——内容判据那一步每对要取一份。 */
  let bundleGets = 0
  const dav: DavPort = {
    baseUrl: inner.baseUrl,
    list: (collection) => inner.list(collection),
    get: (path) => {
      if (path.endsWith('.dshsess')) bundleGets += 1
      return inner.get(path)
    },
    put: (path, bytes) => inner.put(path, bytes),
    delete: (path) => inner.delete(path),
    ensure: (collection) => inner.ensure(collection),
    probe: (collection) => inner.probe(collection),
  }
  const a = makeMachine('relate-cache-a')
  const b = makeMachine('relate-cache-b')
  try {
    // 远端那一份是 A 写的；B 这边同一条 id、同样的代次、**内容不同**——代次与哈希都筛不动，只能读内容。
    writeSession(a, 's1', 1000, {
      eventLines: [JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'A 写的那一条' } })],
    })
    const [source] = await scanAllAsync(a.sessionsRoot, decodeAll)
    assert.ok(source !== undefined)
    const log = source.files[0]
    assert.ok(log !== undefined)
    await putRemoteSession(inner, 'robot-a', {
      id: 's1',
      createdAt: 1000,
      logPath: log.path,
      logName: log.name,
      logVersion: log.version,
      cwd: a.cwd,
    })
    writeSession(b, 's1', 1000, {
      eventLines: [JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'B 写的那一条' } })],
    })

    const config = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
    /** 每一轮给一份新的缓存，才看得出"同一个进程里第二轮"有没有省下来。 */
    const cache = new Map<string, ContentRelation>()
    const deps = { ...syncDepsOf(b, dav, config, { pushOnly: true }), relationCache: cache }
    const first = await prepareSync(deps, { pushOnly: true })
    assert.deepEqual(first.plan.needsContent, ['s1'], '前提：这一对确实要读内容')
    assert.equal(bundleGets, 1, '第一轮取一份包')
    assert.equal(cache.size, 1, '判出来的关系记进缓存')

    const second = await prepareSync(deps, { pushOnly: true })
    assert.equal(bundleGets, 1, '第二轮两边都没动，不该再取包')
    assert.deepEqual(second.plan.push, first.plan.push, '省掉的是重复劳动，不是判据')
    assert.deepEqual(second.plan.needsContent, first.plan.needsContent)

    // 本机那一边动了一个字节：键换了，得重新判（缓存不会把旧的结论套上去）。
    writeSession(b, 's1', 1000, {
      eventLines: [JSON.stringify({ type: 'assistant/message', seq: 1, data: { text: 'B 又改了一版' } })],
    })
    const third = await prepareSync(deps, { pushOnly: true })
    assert.equal(bundleGets, 2, '本机内容变了就得重新取、重新判')
    assert.deepEqual(third.plan.needsContent, ['s1'])
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

// ── 整理远端（只动自己那一格）─────────────────────────────────────────────

test('sync：整理远端——同代次一致时只留格子名最靠前的一格，被取代的那份也挑出来', () => {
  const fp = (bytes: number, sha: string): FileFingerprint => ({ version: 4, bytes, sha256: sha })
  /** 索引里的条目没有 `machine`（那是由目录名补上的）。 */
  const entry = (id: string, files: FileFingerprint[]): Omit<RemoteSessionEntry, 'machine'> => ({ id, createdAt: 1, files })
  const remote: RemoteLibrary = {
    machines: ['robot-a', 'robot-b'],
    entries: new Map(),
    indexes: new Map([
      ['robot-a', { machineId: 'robot-a', entries: [entry('s1', [fp(100, 'a')]), entry('s2', [fp(100, 'old')]), entry('s3', [fp(100, 'x')]), entry('s4', [fp(100, 'p')])] }],
      ['robot-b', { machineId: 'robot-b', entries: [entry('s1', [fp(100, 'a')]), entry('s2', [fp(220, 'new')]), entry('s4', [fp(100, 'q')])] }],
    ]),
    problems: [],
  }

  // a 这一格里：s2 被 b 那份取代（同代次更长的就是续写过的），s1 与 b 一模一样时由 b 来删（b 的名字靠后）。
  const a = planTidy(remote, 'robot-a')
  assert.deepEqual(
    a.entries.map((item) => [item.id, item.reason, item.machine]),
    [['s2', 'superseded', 'robot-b']],
  )
  assert.equal(a.bytes, 100, '字节数按索引里记的代次数算')

  // b 这一格里：s1 与 a 一模一样 → 留 a 那一份，b 删自己那格。
  const b = planTidy(remote, 'robot-b')
  assert.deepEqual(
    b.entries.map((item) => [item.id, item.reason, item.machine]),
    [['s1', 'duplicate', 'robot-a']],
  )

  // 只有一边有的（s3）、两边各自写过又不是续写的（s4）都不动：前者没有重复，后者等用户裁决。
  assert.equal(a.entries.some((item) => item.id === 's3' || item.id === 's4'), false)
  assert.equal(b.entries.some((item) => item.id === 's4'), false)
  // 自己那一格还没建索引时什么都不删。
  assert.deepEqual(planTidy(remote, 'robot-c'), { entries: [], bytes: 0 })
})

test('sync：整理远端只手自己那一格——被取代的旧包删掉，别人的格子一个字节都不动', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tidy') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('tidy-a')
  const b = makeMachine('tidy-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  const configA = settings(a, { machineId: 'robot-a' })
  const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  try {
    // A 推一条；B 拉下来、续写一条、再推上去——B 那一格的那份更长。
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, configA, { apply: true, git: gitNone })
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B 又写了一条"}}')
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })

    // A 再同步一次，并勾上整理：本机这份被远端顶掉，自己那一格里的旧包删掉。
    const events: Array<{ phase: string; done: number; total: number; id?: string }> = []
    const outcome = await syncMachine(a, dav, configA, {
      apply: true,
      git: gitNone,
      tidy: true,
      onProgress: (event) => events.push({ phase: event.phase, done: event.done, total: event.total, id: event.id }),
    })
    assert.deepEqual(outcome.problems, [])
    assert.deepEqual(outcome.pulled, ['s1'], '本机那份落后，先拉回更新的')
    assert.equal(outcome.tidy?.removed, 1, 'A 那一格的旧包被删掉')
    assert.equal(outcome.tidy?.orphans, 0)
    // 整理那一段也有进度：一个包一条，分母是"要删几个"（界面那一条进度条就是靠它走完的）。
    const tidyEvents = events.filter((event) => event.phase === 'tidy')
    assert.deepEqual(tidyEvents.map((event) => [event.done, event.total]), [[0, 1]])

    const remote = await readRemoteLibrary(dav, configB)
    const cells = new Map<string, string[]>()
    for (const [machine, index] of remote.indexes) cells.set(machine, index.entries.map((entry) => entry.id))
    assert.deepEqual(cells.get('robot-a'), [], 'A 那一格里不再有这一条')
    assert.deepEqual(cells.get('robot-b'), ['s1'], 'B 那一格原样留着')
    assert.equal(existsSync(join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-a'), `${'s1'}.dshsess`)), false)
    assert.equal(existsSync(join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-b'), `${'s1'}.dshsess`)), true, '别人的包不动')
    // 合并视图仍然取得到这一条（B 那一格）。
    assert.equal(remote.entries.get('s1')?.machine, 'robot-b')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：整理远端顺手清掉没有索引条目的包（上次推送中断留下的）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tidy-orphan') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('orphan-a')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  const configA = settings(a, { machineId: 'robot-a' })
  try {
    writeSession(a, 's1', 1000)
    // 先推一次把格子和索引建出来。
    await syncMachine(a, dav, configA, { apply: true, git: gitNone })
    const cell = join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-a'))
    // 一个没有索引条目的包：索引里没有它，别的机器永远拉不到，删了不会让谁撞 404。
    const orphan = join(cell, 'session-orphan.dshsess')
    writeFileSync(orphan, Buffer.from('stray'))

    const outcome = await syncMachine(a, dav, configA, { apply: true, git: gitNone, tidy: true })
    assert.equal(outcome.tidy?.orphans, 1)
    assert.equal(existsSync(orphan), false)
    // 真的那条包不动。
    assert.equal(existsSync(join(cell, 's1.dshsess')), true)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('sync：只整理远端——预览只算账、应用才删，索引重写后别的格子原样', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tidy-only') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('tidyonly-a')
  const b = makeMachine('tidyonly-b')
  const gitNone: GitRunner = async () => {
    throw new Error('没有身份可用')
  }
  const configA = settings(a, { machineId: 'robot-a' })
  const configB = settings(b, { machineId: 'robot-b', mapping: { [a.cwd]: b.cwd } })
  const depsA = syncDepsOf(a, dav, configA, { git: gitNone })
  const cellA = join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-a'))
  const cellB = join(fixture.root, SYNC_NAMESPACE_DIR, machineDirName('robot-b'))
  try {
    // A 推一条；B 拉下来、续写、再推——B 那份更长，A 那格里的这一条就成了被取代的旧副本。
    writeSession(a, 's1', 1000)
    await syncMachine(a, dav, configA, { apply: true, git: gitNone })
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })
    await appendToLatest(b, 's1', '{"type":"user/message","seq":1,"data":{"text":"B 又写了一条"}}')
    await syncMachine(b, dav, configB, { apply: true, git: gitNone })

    // 预览：报一条，但一个字节都不动（连 DELETE 都不该发出去）。
    fixture.requests.length = 0
    const plan = await runTidy(depsA, { apply: false })
    assert.deepEqual(plan.problems, [])
    assert.equal(plan.applied, false)
    assert.equal(plan.tidy.removed, 1)
    assert.equal(plan.tidy.orphans, 0)
    assert.equal(
      fixture.requests.some((line) => line.startsWith('DELETE')),
      false,
      '预览不删任何东西',
    )
    assert.equal(
      fixture.requests.some((line) => line.startsWith('PUT')),
      false,
      '预览也不写索引',
    )
    assert.equal(existsSync(join(cellA, 's1.dshsess')), true)

    // 应用：删掉 A 那格的旧包、重写它的索引；B 那格一个字节都不动。
    const events: Array<{ phase: string; done: number; total: number }> = []
    const done = await runTidy(depsA, { apply: true, onProgress: (event) => events.push({ phase: event.phase, done: event.done, total: event.total }) })
    assert.deepEqual(done.problems, [])
    assert.equal(done.applied, true)
    assert.equal(done.tidy.removed, 1)
    assert.deepEqual(events, [{ phase: 'tidy', done: 0, total: 1 }])
    assert.equal(existsSync(join(cellA, 's1.dshsess')), false, '旧包删掉了')
    assert.equal(existsSync(join(cellB, 's1.dshsess')), true, '别人的包不动')
    const indexA = JSON.parse(readFileSync(join(cellA, 'index.json'), 'utf8')) as { entries: Array<{ id: string }> }
    assert.deepEqual(indexA.entries, [], '索引里也不再有这一条')
    const remote = await readRemoteLibrary(dav, configB)
    assert.equal(remote.entries.get('s1')?.machine, 'robot-b', '合并视图仍取得到（从 B 那格）')

    // 再跑一次：已经没有可整理的了（幂等）。
    const again = await runTidy(depsA, { apply: true })
    assert.equal(again.tidy.removed + again.tidy.orphans, 0)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

/*
 * 「没做到的条目」：页头那枚黄点只报得出"有 1 条没做到"，同步弹窗里那张清单要说清是哪一条。
 *
 * 三件事各自有判据：哪些行算没做到（`identical` 与 `no-mapping` 不算——前者本来就没事，后者是
 * 这台机器没有那个项目）、句子怎么点名（有标题就标题 + id，没有就用 id）、以及不属于任何一条会话的
 * 那些问题（映射、远端索引）原样排在后面。
 */
test('sync：没做到的条目点名到会话，「本来就没事」的那些不算', () => {
  const outcome = {
    plan: {
      pull: [
        { id: 'session-a', title: '甲', action: 'skip', code: 'missing-target', reason: '目标目录不存在：/nope' },
        { id: 'session-b', action: 'skip', code: 'no-mapping', reason: '没有 /x → 本机的同步映射' },
        { id: 'session-c', title: '丙', action: 'create', code: 'missing' },
      ],
      push: [
        { id: 'session-d', title: '丁', action: 'skip', code: 'identical', reason: '远端已经有这一份' },
        { id: 'session-e', title: '戊', action: 'skip', code: 'diverged', blockedBy: 'newer-unknown', reason: '两边各自写过，这次不动' },
        { id: 'session-f', title: '己', action: 'upload', code: 'missing' },
      ],
      problems: ['同步映射里有一条空的来源路径（远端 cwd）'],
    },
    problems: ['读远端 machine-x/index.json 失败：404'],
  }
  const leftovers = collectLeftovers(outcome as never)
  assert.deepEqual(leftovers, [
    {
      message: '甲（session-a）：目标目录不存在：/nope',
      sessionId: 'session-a',
      title: '甲',
      kind: 'path',
      detail: '目标目录不存在：/nope',
    },
    {
      message: '戊（session-e）：两边各自写过，这次不动',
      sessionId: 'session-e',
      title: '戊',
      kind: 'fork',
      detail: '两边各自写过，这次不动',
    },
    { message: '同步映射里有一条空的来源路径（远端 cwd）', kind: 'other' },
    { message: '读远端 machine-x/index.json 失败：404', kind: 'other' },
  ])
})

test('sync：附件对象两边都没有时，按会话点名（带 id 就能「只看这一条」），数留在那句汇总里', () => {
  const outcome = {
    plan: { pull: [], push: [], problems: [] },
    absentAttachments: [
      { sessionId: 'session-a', title: '甲', count: 3 },
      { sessionId: 'session-b', count: 1 },
    ],
    problems: ['本机有 4 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 2 条会话'],
  }
  assert.deepEqual(collectLeftovers(outcome as never), [
    {
      message: '甲（session-a）：这条会话引用的 3 个附件对象本机没有、远端共享库里也没有（持有这些对象的机器还没推送它们）',
      sessionId: 'session-a',
      title: '甲',
      kind: 'attachment',
      detail: '这条会话引用的 3 个附件对象本机没有、远端共享库里也没有（持有这些对象的机器还没推送它们）',
    },
    {
      message:
        'session-b：这条会话引用的 1 个附件对象本机没有、远端共享库里也没有（持有这些对象的机器还没推送它们）',
      sessionId: 'session-b',
      kind: 'attachment',
      detail: '这条会话引用的 1 个附件对象本机没有、远端共享库里也没有（持有这些对象的机器还没推送它们）',
    },
    {
      message: '本机有 4 个附件对象在远端共享库里也没有，这次补不上（持有这些对象的机器还没推送它们）：涉及 2 条会话',
      kind: 'other',
    },
  ])
})

test('sync：缺映射的跳过不算没做到——那是这台机器没有那个项目，不是这一趟失败', () => {
  const outcome = {
    plan: {
      pull: [
        { id: 'session-a', title: '甲', action: 'skip', code: 'no-mapping', reason: '没有 C:\\Users\\a\\Temp → 本机的同步映射，先补映射再同步' },
        { id: 'session-b', title: '乙', action: 'skip', code: 'no-mapping', reason: '没有 C:\\Users\\a\\Works → 本机的同步映射，先补映射再同步；也没在本机找到仓库 git.example/a/works' },
      ],
      push: [],
      problems: [],
    },
    problems: [],
  }
  assert.deepEqual(collectLeftovers(outcome as never), [])
})

test('sync：完全一样的两句只留一条（计划与应用两段可能算出同一句）', () => {
  const same = '同步映射把 /a 指到了 /b，但那不是一个存在的目录'
  const outcome = { plan: { pull: [], push: [], problems: [same] }, problems: [same] }
  assert.deepEqual(collectLeftovers(outcome as never), [{ message: same, kind: 'other' }])
})

test('远端位置：每台机器的格子都列全（不是只留"领先的那一份"），按最后活动时间从新到旧', () => {
  const remote: RemoteLibrary = {
    machines: ['robot-a', 'robot-b'],
    // `entries`（每个 id 只留赢的那一份）在这里**故意空着**：这份地图不看它，它回答的是"哪几处有"。
    entries: new Map(),
    indexes: new Map([
      [
        'robot-a',
        {
          machineId: 'robot-a',
          entries: [
            {
              id: 'session-shared',
              createdAt: 1000,
              lastActiveAt: 2000,
              // 两代日志：字节数是各代之和（那条会话在远端占多少）。
              files: [
                { version: 3, bytes: 10, sha256: 'a' },
                { version: 4, bytes: 5, sha256: 'b' },
              ],
            },
            // 老索引没记活动时间：这一项缺席，不是 0。
            { id: 'session-only-a', createdAt: 1000, files: [{ version: 4, bytes: 7, sha256: 'c' }] },
          ],
        },
      ],
      [
        'robot-b',
        {
          machineId: 'robot-b',
          entries: [
            { id: 'session-shared', createdAt: 1000, lastActiveAt: 3000, files: [{ version: 4, bytes: 9, sha256: 'd' }] },
          ],
        },
      ],
    ]),
    problems: ['读远端 robot-c/index.json 失败：404'],
  }
  const map = remotePlacements(remote, 424242)
  assert.equal(map.at, 424242, '这份是读出来的时刻')
  assert.deepEqual(map.machines, ['robot-a', 'robot-b'])
  assert.deepEqual(map.problems, ['读远端 robot-c/index.json 失败：404'], '读索引时的问题原样带出去')
  assert.deepEqual(Object.keys(map.sessions).sort(), ['session-only-a', 'session-shared'])
  // 同一个 id 两台机器都有：两处都列，最近动过的那份在前（不按格子名排）。
  assert.deepEqual(
    map.sessions['session-shared']!.map((place) => place.machine),
    ['robot-b', 'robot-a'],
  )
  const a = map.sessions['session-shared']!.find((place) => place.machine === 'robot-a')!
  assert.equal(a.path, `${SYNC_NAMESPACE_DIR}/robot-a/session-shared.dshsess`)
  assert.equal(a.bytes, 15, '那份日志的总字节数（各代次之和）')
  assert.equal(a.lastActiveAt, 2000)
  const onlyA = map.sessions['session-only-a']![0]!
  assert.equal(onlyA.machine, 'robot-a')
  assert.equal('lastActiveAt' in onlyA, false, '老索引没记活动时间时这一项缺席，而不是编一个 0')
})

// ── 删除跟着墓碑走：删掉的会话不再被同步拉回来 ─────────────────────────────────
//
// 三条判据各自钉住：远端那份比墓碑旧 → 不拉；本机那份比墓碑旧 → 跟着删（先进备份，再删本机目录与
// 自己那一格里的包）；本机那份更新 → 留着并重新推上去（"谁更新谁赢"）。

/** 往某台机器的索引里塞一条删除记录（墓碑）。索引不存在就先造一份空的。 */
async function addTombstone(
  dav: ReturnType<typeof createDavClient>,
  machineId: string,
  id: string,
  at: number,
): Promise<void> {
  let index: { entries: unknown[]; deleted?: Array<{ id: string; at: number }> } = { entries: [] }
  try {
    index = JSON.parse((await dav.get(remoteIndexPath(machineId))).toString('utf8'))
  } catch {
    // 这台机器还没推送过内容：从空的开始。
  }
  index.deleted = [...(index.deleted ?? []).filter((item) => item.id !== id), { id, at }]
  await dav.put(
    remoteIndexPath(machineId),
    Buffer.from(
      JSON.stringify({
        unit: SYNC_INDEX_UNIT,
        version: SYNC_INDEX_VERSION,
        machineId,
        updatedAt: '2026-10-01T00:00:00.000Z',
        entries: index.entries,
        deleted: index.deleted,
      }),
    ),
  )
}

/** 读某台机器的索引（测试里看墓碑与条目）。 */
async function readIndex(dav: ReturnType<typeof createDavClient>, machineId: string): Promise<Record<string, unknown>> {
  return JSON.parse((await dav.get(remoteIndexPath(machineId))).toString('utf8')) as Record<string, unknown>
}

test('同步：别处删过的那份（比墓碑旧）不再拉回来，计划里说一句"已在某台机器上删除"', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tombstone-pull') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('tombstone-pull-a')
  const b = makeMachine('tombstone-pull-b')
  try {
    writeSession(b, 's1', 1000, { title: '已经被删掉的那条' })
    await syncMachine(b, dav, settings(b, { machineId: 'robot-b' }), { apply: true })
    // b 删了它：索引里留一条墓碑（时间比那份副本新）。
    await addTombstone(dav, 'robot-b', 's1', 4_000_000_000_000)

    const outcome = await syncMachine(
      a,
      dav,
      settings(a, { machineId: 'robot-a', mapping: { [b.cwd]: a.cwd } }),
      { apply: false },
    )
    assert.deepEqual(outcome.plan.pullIds, [], '不再拉回来')
    assert.deepEqual(outcome.plan.deletedIds, [], '本机没有这条，谈不上跟着删')
    const row = outcome.plan.pull.find((entry) => entry.id === 's1')
    assert.equal(row?.action, 'skip')
    assert.equal(row?.code, 'deleted')
    assert.match(row?.reason ?? '', /已在 robot-b 上删除/)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步：本机这份比删除旧 → 跟着删（进备份、删目录、删自己那格的包，远端也不再留它）', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tombstone-follow') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('tombstone-follow-a')
  try {
    writeSession(a, 's1', 1000, { title: '本机这条也要删' })
    const config = settings(a, { machineId: 'robot-a' })
    await syncMachine(a, dav, config, { apply: true })
    // 别处（robot-b）删过同一条：墓碑时间比本机这份的活动时间新。
    await addTombstone(dav, 'robot-b', 's1', 4_000_000_000_000)

    const outcome = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual(outcome.plan.deletedIds, ['s1'])
    assert.deepEqual(outcome.deleted?.ids, ['s1'], '结果里报出跟着删了哪条')
    assert.equal(existsSync(sessionDir(a.sessionsRoot, a.cwd, 's1')), false, '本机目录没了')
    // 备份里有一份（与删除那条路同一个备份根）。
    const backups = readdirSync(join(a.base, 'backups'))
    assert.equal(backups.length, 1, '删之前先备份')
    // 自己那一格里的包也删了，索引里不再有这条。
    await assert.rejects(async () => dav.get(remoteBundlePath('robot-a', 's1')))
    const index = await readIndex(dav, 'robot-a')
    assert.deepEqual(index['entries'], [], '自己那一格的索引条目没了')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

test('同步：本机这份比删除新 → 留着并重新推上去，自己那份墓碑同时作废', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-tombstone-newer') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('tombstone-newer-a')
  try {
    writeSession(a, 's1', 1000, { title: '删了之后又写过' })
    const config = settings(a, { machineId: 'robot-a' })
    await syncMachine(a, dav, config, { apply: true })
    // 本机这条最后动在 4_000_000_000_000 之后，删除发生在很久以前。
    await addTombstone(dav, 'robot-b', 's1', 1000)
    await addTombstone(dav, 'robot-a', 's1', 1000)

    const outcome = await syncMachine(a, dav, config, {
      apply: true,
      sessionMeta: () => ({ lastMessageAt: 5_000_000_000_000 }),
    })
    assert.deepEqual(outcome.plan.deletedIds, [], '本机这份更新，不该删')
    assert.deepEqual(
      outcome.plan.push.map((entry) => entry.code),
      ['identical'],
      '本机这份照常参与比对（远端那份与它一模一样，所以这次不用重传）',
    )
    assert.equal(existsSync(sessionDir(a.sessionsRoot, a.cwd, 's1')), true)
    const index = await readIndex(dav, 'robot-a')
    assert.deepEqual(index['deleted'] ?? [], [], '自己那份墓碑在这台机器上作废')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})

/** 一台机器 + 一个空远端，跑完收拾干净（下面几条「整族跟着删」共用）。 */
async function withFamily(
  name: string,
  run: (machine: Machine, dav: ReturnType<typeof createDavClient>, config: SyncSettings) => Promise<void>,
): Promise<void> {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, `dav-${name}`) })
  try {
    const machine = makeMachine(name)
    writeSession(machine, 'parent', 1000, { title: '父会话' })
    writeSession(machine, 'child', 1100, { title: '子智能体', parentSession: 'parent', origin: 'subagent' })
    writeSession(machine, 'side', 1200, { title: '侧边对话', parentSession: 'parent', origin: 'side' })
    const dav = createDavClient({ baseUrl: fixture.url })
    const config = settings(machine, { machineId: 'robot-a' })
    await syncMachine(machine, dav, config, { apply: true })
    await run(machine, dav, config)
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
}

/** 这几条会话还在不在本机。 */
function present(machine: Machine, ...ids: string[]): boolean[] {
  return ids.map((id) => existsSync(sessionDir(machine.sessionsRoot, machine.cwd, id)))
}

test('同步：跟着删以族为单位——没有删除记录的后代列进计划、一起备份，并补上删除记录', async () => {
  await withFamily('tombstone-family', async (a, dav, config) => {
    await addTombstone(dav, 'robot-b', 'parent', 4_000_000_000_000)
    // robot-b 的格子里还留着侧边对话那一份：没有删除记录的话，下次同步就会把它拉回来。
    const bundle = await dav.get(remoteBundlePath('robot-a', 'side'))
    const own = (await readIndex(dav, 'robot-a'))['entries'] as Array<{ id: string }>
    await dav.put(remoteBundlePath('robot-b', 'side'), bundle)
    const other = await readIndex(dav, 'robot-b')
    other['entries'] = own.filter((entry) => entry.id === 'side')
    await dav.put(remoteIndexPath('robot-b'), Buffer.from(JSON.stringify(other)))

    const outcome = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual([...outcome.plan.deletedIds].sort(), ['child', 'parent', 'side'], '预览里三条都看得到')
    assert.deepEqual(present(a, 'parent', 'child', 'side'), [false, false, false])
    const [backup] = readdirSync(join(a.base, 'backups'))
    const { manifest } = readManifest(join(a.base, 'backups', backup!))
    assert.deepEqual(manifest.sessions.map((session) => session.id).sort(), ['child', 'parent', 'side'])
    const graves = (await readIndex(dav, 'robot-a'))['deleted'] as Array<{ id: string; at: number }>
    assert.deepEqual(
      graves.map((grave) => [grave.id, grave.at]).sort(),
      [['child', 4_000_000_000_000], ['side', 4_000_000_000_000]],
    )
    const again = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual(again.plan.pullIds, [])
    assert.deepEqual(present(a, 'side'), [false], '别的机器格子里那份没有把它带回来')
  })
})

test('同步：后代在删除之后更新过 → 整族都留着，说明原因，也不算没做到', async () => {
  await withFamily('tombstone-family-kept', async (a, dav, config) => {
    await addTombstone(dav, 'robot-b', 'parent', 2000)
    await addTombstone(dav, 'robot-b', 'child', 2000)
    const outcome = await syncMachine(a, dav, config, {
      apply: true,
      titles: { side: '侧边对话' },
      sessionMeta: ({ id }) => ({ lastMessageAt: id === 'side' ? 3000 : 1000 }),
    })
    assert.deepEqual(outcome.plan.deletedIds, [])
    assert.deepEqual(present(a, 'parent', 'child', 'side'), [true, true, true])
    const kept = outcome.plan.push.filter((entry) => entry.code === 'family-kept')
    assert.deepEqual(kept.map((entry) => entry.id).sort(), ['child', 'parent'])
    assert.match(kept.find((entry) => entry.id === 'parent')!.reason!, /侧边对话 在本机更新过/)
    assert.match(kept.find((entry) => entry.id === 'child')!.reason!, /父会话还留在本机/)
    assert.deepEqual(collectLeftovers(outcome), [], '特意留着不是没做到')
  })
})

test('同步：该跟着删却没删成 → 会话留着、说明原因，删除记录不丢，下次能接着删', async () => {
  await withFamily('tombstone-not-deleted', async (a, dav, config) => {
    await addTombstone(dav, 'robot-a', 'parent', 4_000_000_000_000)
    const failed = await syncMachine(a, dav, config, { apply: true, sessionDeletion: () => undefined })
    assert.equal(failed.deleted, undefined)
    assert.match(failed.problems.join('\n'), /跟着别处删除时：这个宿主删不了会话/)
    assert.deepEqual(present(a, 'parent', 'child', 'side'), [true, true, true])
    const index = await readIndex(dav, 'robot-a')
    assert.deepEqual((index['deleted'] as Array<{ id: string }>).map((grave) => grave.id), ['parent'])

    const retried = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual([...(retried.deleted?.ids ?? [])].sort(), ['child', 'parent', 'side'])
    assert.deepEqual(present(a, 'parent', 'child', 'side'), [false, false, false])
  })
})

test('删除时同时删远端：删掉自己那格的包、留下墓碑，下一次同步不会再把它拉回来', async () => {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  const fixture = await startDavFixture({ root: join(SANDBOX, 'dav-delete-remote') })
  const dav = createDavClient({ baseUrl: fixture.url })
  const a = makeMachine('delete-remote-a')
  try {
    writeSession(a, 's1', 1000, { title: '删完不该回来' })
    const config = settings(a, { machineId: 'robot-a' })
    await syncMachine(a, dav, config, { apply: true })

    const removal = await removeRemoteCopies({ dav, settings: config }, ['s1'])
    assert.equal(removal.removed, 1, '自己那格的包删掉了')
    assert.ok(removal.bytes > 0)
    assert.deepEqual(removal.problems, [])
    await assert.rejects(async () => dav.get(remoteBundlePath('robot-a', 's1')))
    const index = await readIndex(dav, 'robot-a')
    const tombstones = index['deleted'] as Array<{ id: string; at: number }>
    assert.deepEqual(tombstones.map((item) => item.id), ['s1'], '墓碑记下了这条')
    assert.equal(typeof tombstones[0]!.at, 'number', '墓碑带删除时刻')

    // 本机也删掉（删除编排里是这一步之前发生的），再同步：不该被拉回来。
    rmSync(sessionDir(a.sessionsRoot, a.cwd, 's1'), { recursive: true, force: true })
    const after = await syncMachine(a, dav, config, { apply: true })
    assert.deepEqual(after.plan.pullIds, [], '远端那份不在了，也没有可拉的东西')
    assert.equal(existsSync(sessionDir(a.sessionsRoot, a.cwd, 's1')), false, '删掉的会话没有被同步带回来')
  } finally {
    await fixture.close()
    rmSync(SANDBOX, { recursive: true, force: true })
  }
})
