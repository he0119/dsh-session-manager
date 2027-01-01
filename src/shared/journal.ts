// src/shared/journal.ts — 字节级备份与回滚。
//
// 备份是**执行前**的快照，也是回滚的唯一依据：manifest 记录每个会话的原目录、
// 目标目录与日志文件，回滚 = 目录搬回 + 文件字节还原 + 注册表还原。
// 因为备份发生在改写之前，所以它同时是"原状"与"回滚源"，无需第二份副本。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { cp, mkdir, rename, rmdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { parseSessionLogName } from './paths.ts'
import { REGISTRY_VERSION, readRegistry, upgradeRegistry, validateRegistry, writeRegistryAtomic } from './registry.ts'
import type { ProgressReporter, SessionMove, WorkspaceRegistryState } from './types.ts'

const MANIFEST = 'manifest.json'

/** 时间戳目录名（Windows 文件名安全）。 */
export function stampName(date: Date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

/** 备份清单里的一条会话记录。 */
export interface BackupSessionEntry {
  id: string
  dirName: string
  sourceDir: string
  targetDir: string
  files: string[]
}

/** 备份清单里的一条产物记录。 */
export interface BackupArtifactEntry {
  sourcePath: string
  targetPath: string
  isDir: boolean
  backupPath: string
}

/**
 * 这份备份是哪一类操作留下的。
 *
 * `migrate`：会话从 A 目录搬到 B 目录（备份里那份是"原状"，回滚 = 搬回去 + 还原字节）。
 * `delete`：会话被删掉（备份里那份是**唯一一份**，回滚 = 把它搬回原位）。
 * `replace`：会话被**另一份内容**顶掉（同步时远端那份更新，见 src/operations/sync/sync.ts）：备份里那份是原状，
 *   回滚 = 把顶进来那份连同它的目录一起撤掉、换回原状。
 *
 * 三者的差别不是文案：`delete` 与 `replace` 的会话记录里 `targetDir` 指向备份目录内的那份副本，
 * 于是回滚的第一步（"把目标搬回源"）恰好就是"把备份里的整个会话目录搬回去"，它同时**顺手清掉**
 * 顶进来的那一份；而字节还原那一步要因此容忍"备份里的文件已经不在了"（它刚被搬走）。`replace`
 * 与 `delete` 的唯一不同在注册表那一步：覆盖走的是导入那条编排，它会把会话重挂到目标工作区，
 * 所以回滚要把注册表快照一起还原；`delete` 不整份还原（会抹掉删除之后的其它改动），只由编排层照快照把
 * 这几条会话的归属、归档与置顶逐条补回去（见 host/restore-placement.ts）。
 * 老备份没有这个字段，按 `migrate` 处理。
 */
export type BackupKind = 'migrate' | 'delete' | 'replace'

/** 备份清单。 */
export interface BackupManifest {
  version: number
  createdAt: string
  registryPath: string
  registryBackup: string
  /**
   * 备份时本机会话库的根。
   *
   * 老备份没有这一项；有了它，回滚才能确认每条 `sourceDir` 真的在这个库下面，而不是只看"是绝对路径、
   * 没有 `..`"。新写的清单都带。
   */
  sessionsRoot?: string
  /** 这次备份是哪一类操作留下的（老备份没有这个字段 = 迁移）。 */
  kind?: BackupKind
  /** 这次迁移的源/目标工作区目录（后加的字段，老备份没有）。 */
  from?: string
  to?: string
  sessions: BackupSessionEntry[]
  artifacts: BackupArtifactEntry[]
}

/** `createBackup()` 的选项。 */
export interface CreateBackupOptions {
  /** 备份根目录（会创建）。 */
  backupRoot: string
  /** 本机会话库根；写进清单，回滚时用来确认 `sourceDir` 没跑出库外。 */
  sessionsRoot: string
  /** workspace.json 路径。 */
  registryPath: string
  /**
   * 计划中的会话（需含 sourceDir / files）。
   *
   * `targetDir` 只有迁移才需要：删除没有"目标目录"，那时它由本函数填成备份目录内那份副本的路径
   * （见 `BackupKind`）。
   */
  sessions: ReadonlyArray<Pick<SessionMove, 'id' | 'sourceDir' | 'files' | 'title'> & { targetDir?: string }>
  /** 计划搬迁的会话产物。 */
  artifacts?: ReadonlyArray<Pick<BackupArtifactEntry, 'sourcePath' | 'targetPath' | 'isDir'>>
  /** 这次备份属于哪一类操作（缺省 `migrate`）。 */
  kind?: BackupKind
  /** 本次迁移的源工作区目录，写进清单便于界面展示。 */
  from?: string
  /** 本次迁移的目标工作区目录，写进清单便于界面展示。 */
  to?: string
  /** 注入时间，便于测试。 */
  now?: Date
  /**
   * 备份进度：**每条会话复制之前**报一次（`phase: 'backup'`，分母是这次要备份的会话数）。
   *
   * 备份是整个动作里最贵的一步之一（整份会话目录按字节复制），所以它值得一条进度；产物那一段
   * 没有逐条报——它的条数通常是个位数。
   */
  onProgress?: ProgressReporter
}

/**
 * 为一次执行建立备份。
 */
export async function createBackup(options: CreateBackupOptions): Promise<{
  dir: string
  manifestPath: string
  manifest: BackupManifest
}> {
  const {
    backupRoot,
    sessionsRoot,
    registryPath,
    sessions,
    artifacts = [],
    kind = 'migrate',
    from,
    to,
    now = new Date(),
  } = options
  const dir = join(backupRoot, stampName(now))
  await mkdir(join(dir, 'sessions'), { recursive: true })

  const registryBackup = join(dir, 'registry.json')
  await cp(registryPath, registryBackup)

  const entries: BackupSessionEntry[] = []
  for (const [index, s] of sessions.entries()) {
    options.onProgress?.({ phase: 'backup', total: sessions.length, done: index, id: s.id, label: s.title ?? s.id })
    const projectDirName = basename(dirname(s.sourceDir))
    const dest = join(dir, 'sessions', projectDirName, basename(s.sourceDir))
    await mkdir(dirname(dest), { recursive: true })
    // 整份会话目录按字节复制：走 `fs.promises.cp`（线程池），1.2 GB 的库不会把主线程按住。
    await cp(s.sourceDir, dest, { recursive: true })
    entries.push({
      id: s.id,
      dirName: basename(s.sourceDir),
      sourceDir: s.sourceDir,
      // 删除与覆盖：备份里那份副本就是"回滚时搬回去的那一份"，所以目标目录记它。
      targetDir: kind === 'migrate' ? (s.targetDir ?? s.sourceDir) : dest,
      files: s.files.map((f) => f.name),
    })
  }

  // 产物备份：逐个复制到 backup/artifacts/<n>/，清单记录原位与目标位
  const artifactEntries: BackupArtifactEntry[] = []
  for (let i = 0; i < artifacts.length; i++) {
    const a = artifacts[i]
    if (!a) continue
    const backupPath = join(dir, 'artifacts', String(i), basename(a.sourcePath))
    await mkdir(dirname(backupPath), { recursive: true })
    if (existsSync(a.sourcePath)) await cp(a.sourcePath, backupPath, { recursive: true })
    artifactEntries.push({ sourcePath: a.sourcePath, targetPath: a.targetPath, isDir: !!a.isDir, backupPath })
  }

  const manifest: BackupManifest = {
    version: 1,
    createdAt: now.toISOString(),
    sessionsRoot,
    registryPath,
    registryBackup,
    kind,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    sessions: entries,
    artifacts: artifactEntries,
  }
  const manifestPath = join(dir, MANIFEST)
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  return { dir, manifestPath, manifest }
}

/** 删除备份里要收的一条会话。 */
export interface DeletionBackupItem {
  id: string
  dir: string
  title?: string
}

/**
 * 边删边写的删除备份。
 *
 * 官方删除一次只删一族：每族都要等宿主停下会话、拿到写锁之后才能备份（更早备份会漏掉停下之前写进去的
 * 内容），所以一次删几族时，备份是一族一族加进来的。清单每加一族就写一次，中途断电时已经进备份的都能恢复。
 */
export interface DeletionBackup {
  readonly dir: string
  /** 已经进备份的会话（清单的现状）。 */
  entries(): readonly BackupSessionEntry[]
  /** 收进一族；中途失败就撤掉这一族已经复制的部分，再抛错。 */
  add(items: readonly DeletionBackupItem[], onEach?: (item: DeletionBackupItem) => void): Promise<void>
  /** 从备份里去掉其实没删成的会话；一条都不剩时连备份目录一起删掉。 */
  discard(ids: readonly string[]): Promise<void>
}

/**
 * 准备一份删除备份。第一次 `add()` 才建目录，所以什么都没删成时不会留下空备份。
 *
 * 里面的注册表快照是恢复归属、归档与置顶的依据：官方删除会把这三样一起清掉。
 */
export function openDeletionBackup(
  options: Pick<CreateBackupOptions, 'backupRoot' | 'sessionsRoot' | 'registryPath' | 'now'>,
): DeletionBackup {
  const { backupRoot, sessionsRoot, registryPath, now = new Date() } = options
  const dir = join(backupRoot, stampName(now))
  const registryBackup = join(dir, 'registry.json')
  let entries: BackupSessionEntry[] = []
  let opened = false

  const save = async (): Promise<void> => {
    const manifest: BackupManifest = {
      version: 1,
      createdAt: now.toISOString(),
      sessionsRoot,
      registryPath,
      registryBackup,
      kind: 'delete',
      sessions: entries,
      artifacts: [],
    }
    const path = join(dir, MANIFEST)
    await writeFile(`${path}.tmp`, JSON.stringify(manifest, null, 2) + '\n')
    await rename(`${path}.tmp`, path)
  }

  /** 一条都没有的备份没有用处，留着只会在「恢复」里多出一行空的。 */
  const settle = async (): Promise<void> => {
    if (entries.length > 0) return save()
    await rm(dir, { recursive: true, force: true })
    opened = false
  }

  return {
    dir,
    entries: () => entries,
    add: async (items, onEach) => {
      const before = entries
      const copied: string[] = []
      try {
        if (!opened) {
          opened = true
          await mkdir(join(dir, 'sessions'), { recursive: true })
          await cp(registryPath, registryBackup)
        }
        const added: BackupSessionEntry[] = []
        for (const item of items) {
          onEach?.(item)
          const files = readdirSync(item.dir).filter((name) => parseSessionLogName(name) !== undefined)
          if (files.length === 0) throw new Error(`${item.id} 的目录里没有会话日志：${item.dir}`)
          const dest = join(dir, 'sessions', basename(dirname(item.dir)), basename(item.dir))
          copied.push(dest)
          await mkdir(dirname(dest), { recursive: true })
          await cp(item.dir, dest, { recursive: true })
          added.push({ id: item.id, dirName: basename(item.dir), sourceDir: item.dir, targetDir: dest, files })
        }
        entries = [...entries, ...added]
        await save()
      } catch (error) {
        entries = before
        for (const dest of copied) await rm(dest, { recursive: true, force: true })
        await settle()
        throw error
      }
    },
    discard: async (ids) => {
      const drop = entries.filter((entry) => ids.includes(entry.id))
      if (drop.length === 0) return
      entries = entries.filter((entry) => !ids.includes(entry.id))
      await settle()
      for (const entry of drop) await rm(entry.targetDir, { recursive: true, force: true })
    },
  }
}

/** 单段路径名：不含分隔符，也不是 `.` / `..`。 */
function isSingleSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\')
  )
}

/** 绝对路径，且原文里不能带 `..` 段。 */
function absolutePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} 缺失或不是字符串`)
  if (!isAbsolute(value)) throw new Error(`${label} 不是绝对路径：${value}`)
  if (value.split(/[\\/]+/).includes('..')) throw new Error(`${label} 里带 ..：${value}`)
  return resolve(value)
}

/** `child` 是否在 `parent` 目录下面（相等也算）。 */
function isUnder(child: string, parent: string): boolean {
  const base = resolve(parent)
  const target = resolve(child)
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
}

/**
 * 校验并归一一份备份清单。
 *
 * 回滚会按清单里的路径 `rm` / `rename`，所以清单不能只是"JSON 能解析"：路径必须是绝对路径、不能带
 * `..`，会话的原目录必须在 `sessionsRoot` 下面，删除 / 覆盖两类备份里的 `targetDir` 必须是备份目录
 * 里的那份副本。老备份没有 `sessionsRoot`，那一条只能退到"绝对路径 + 不带 `..`"。
 */
function parseManifest(raw: unknown, dir: string): BackupManifest {
  if (typeof raw !== 'object' || raw === null) throw new Error('备份清单不是一个对象')
  const value = raw as Partial<BackupManifest>
  if (value.version !== 1) throw new Error(`备份清单版本 ${String(value.version)} 不受支持`)
  if (typeof value.createdAt !== 'string' || value.createdAt === '') throw new Error('备份清单缺 createdAt')
  const kind = value.kind ?? 'migrate'
  if (kind !== 'migrate' && kind !== 'delete' && kind !== 'replace') {
    throw new Error(`备份清单的 kind 不认识：${String(kind)}`)
  }
  const sessionsRoot =
    value.sessionsRoot === undefined ? undefined : absolutePath(value.sessionsRoot, 'sessionsRoot')
  const registryPath = absolutePath(value.registryPath, 'registryPath')
  const registryBackup = absolutePath(value.registryBackup, 'registryBackup')
  if (!isUnder(registryBackup, dir)) throw new Error(`registryBackup 不在备份目录里：${registryBackup}`)

  if (!Array.isArray(value.sessions)) throw new Error('备份清单缺 sessions 数组')
  const sessions: BackupSessionEntry[] = value.sessions.map((rawSession, index) => {
    const session = rawSession as Partial<BackupSessionEntry>
    const label = `sessions[${index}]`
    if (typeof session.id !== 'string' || session.id === '') throw new Error(`${label}.id 缺失`)
    if (!isSingleSegment(session.dirName)) throw new Error(`${label}.dirName 不是单段名`)
    const sourceDir = absolutePath(session.sourceDir, `${label}.sourceDir`)
    const targetDir = absolutePath(session.targetDir, `${label}.targetDir`)
    if (sessionsRoot !== undefined && !isUnder(sourceDir, sessionsRoot)) {
      throw new Error(`${label}.sourceDir 不在会话库里：${sourceDir}`)
    }
    if (kind !== 'migrate' && !isUnder(targetDir, dir)) {
      throw new Error(`${label}.targetDir 不在备份目录里：${targetDir}`)
    }
    if (!Array.isArray(session.files) || session.files.length === 0) {
      throw new Error(`${label}.files 缺失`)
    }
    for (const name of session.files) {
      if (!isSingleSegment(name) || parseSessionLogName(name) === undefined) {
        throw new Error(`${label}.files 里有不是单段日志名的项：${JSON.stringify(name)}`)
      }
    }
    return {
      id: session.id,
      dirName: session.dirName,
      sourceDir,
      targetDir,
      files: [...session.files],
    }
  })

  const rawArtifacts = value.artifacts
  if (rawArtifacts !== undefined && !Array.isArray(rawArtifacts)) {
    throw new Error('备份清单的 artifacts 不是数组')
  }
  const artifacts: BackupArtifactEntry[] = (rawArtifacts ?? []).map((rawArtifact, index) => {
    const artifact = rawArtifact as Partial<BackupArtifactEntry>
    const label = `artifacts[${index}]`
    const sourcePath = absolutePath(artifact.sourcePath, `${label}.sourcePath`)
    const targetPath = absolutePath(artifact.targetPath, `${label}.targetPath`)
    const backupPath = absolutePath(artifact.backupPath, `${label}.backupPath`)
    if (!isUnder(backupPath, dir)) throw new Error(`${label}.backupPath 不在备份目录里：${backupPath}`)
    if (typeof artifact.isDir !== 'boolean') throw new Error(`${label}.isDir 不是布尔值`)
    return { sourcePath, targetPath, isDir: artifact.isDir, backupPath }
  })

  return {
    version: 1,
    createdAt: value.createdAt,
    ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
    registryPath,
    registryBackup,
    kind,
    ...(value.from === undefined ? {} : { from: value.from }),
    ...(value.to === undefined ? {} : { to: value.to }),
    sessions,
    artifacts,
  }
}

/** 读取一份备份清单。 */
export function readManifest(dir: string): { manifest: BackupManifest; manifestPath: string } {
  const manifestPath = join(dir, MANIFEST)
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  return { manifest: parseManifest(parsed, dir), manifestPath }
}

/** 回滚结果。 */
export interface RollbackResult {
  actions: string[]
  restoredFiles: number
  restoredArtifacts: number
  registryRestored: boolean
  dryRun: boolean
}

/**
 * 备份里的注册表是版本 2（0.3 时做的备份）时，换成版本 3。
 *
 * 不能原样写回去：宿主读到版本 2 会给每个工作区另发一个随机环境 id，已经记过环境的会话就都断了线。
 *
 * @returns 换好的注册表；备份本来就是版本 3（按字节还原即可）或没有这份备份时 `undefined`。
 * @throws 版本不认得、或换完仍不满足宿主的启动条件时抛错。
 */
function convertedRegistryBackup(manifest: BackupManifest): WorkspaceRegistryState | undefined {
  if (!manifest.registryBackup || !existsSync(manifest.registryBackup)) return undefined
  const raw = JSON.parse(readFileSync(manifest.registryBackup, 'utf8')) as WorkspaceRegistryState
  let current: WorkspaceRegistryState | undefined
  try {
    current = readRegistry(manifest.registryPath)
  } catch {
    // 眼下那份读不出来：没有环境可沿用，照样能换。
  }
  const next = upgradeRegistry(raw, current)
  if (next === raw || raw.unit?.version === REGISTRY_VERSION) return undefined
  const { ok, problems } = validateRegistry(next)
  if (!ok) throw new Error(`备份里的 workspace 注册表不能还原：${problems.join('；')}`)
  return next
}

/**
 * 回滚一次执行。
 *
 * 顺序有意为之（宿主可能没在跑，中间态不该长时间停在"注册表指向新位置、日志还在旧位置"）：
 *   1. 目录搬回原位（此时文件内容仍是改写后的）
 *   2. 用备份逐文件字节还原（撤销 cwd 改写）
 *   3. 会话产物搬回
 *   4. 还原注册表
 *
 * 「删除」与「覆盖」备份（`kind !== 'migrate'`）复用同一条路，语义是"把备份里那一份搬回原位"：第 1 步
 * 就是整个会话目录的还原（见 `BackupKind`），它顺手把顶进来的那一份清掉；第 2 步因此可能发现备份里那份
 * 已经不在了（刚被第 1 步搬走）。注册表那一步两者不同：覆盖整份还原；删除跳过，由编排层只补这几条会话
 * 缺的归属、归档与置顶（见 host/restore-placement.ts）。
 */
export async function rollback(
  manifest: BackupManifest,
  options: { backupDir: string; dryRun?: boolean; onProgress?: ProgressReporter },
): Promise<RollbackResult> {
  const { backupDir, dryRun = false } = options
  if (!backupDir) throw new Error('rollback requires backupDir')
  // 先看备份里那份注册表认不认得，再动任何文件：搬到一半才发现写不回去，会话与归属就对不上了。
  const converted = manifest.kind === 'delete' ? undefined : convertedRegistryBackup(manifest)
  const actions: string[] = []
  let restoredFiles = 0

  for (const [index, s] of manifest.sessions.entries()) {
    // 还原进度按**会话**报：一条会话的动作是"整个目录搬回去 + 逐文件复写"，分母用会话数才是
    // 用户认得出的那个数（预览那条路也报：dry-run 照样要逐条走一遍清单，只是不写入磁盘）。
    options.onProgress?.({ phase: 'restore', total: manifest.sessions.length, done: index, id: s.id, label: s.id })
    // 1) 目录搬回
    //
    // 「源目录 == 目标目录」的会话要**跳过这一步**：迁移时它一个字节都没挪（`cwd` 本来就在目标上——
    // 跟着父会话走的后代就可能是这样：它的日志本来就落在目标项目目录里）。照搬回去等于"先删掉
    // 自己、再把自己改名到自己"，`rmSync` 之后 `renameSync` 必然 ENOENT——丢的是**唯一一份**会话目录。
    // 字节还原照做（内容相同，等于一次无害的复写）。
    if (existsSync(s.targetDir) && s.targetDir !== s.sourceDir) {
      const sourceProjectDir = dirname(s.sourceDir)
      if (!dryRun) await mkdir(sourceProjectDir, { recursive: true })
      actions.push(`move back: ${s.targetDir} -> ${s.sourceDir}`)
      if (!dryRun) {
        if (existsSync(s.sourceDir)) await rm(s.sourceDir, { recursive: true, force: true })
        await rename(s.targetDir, s.sourceDir)
      }
    }
    // 2) 字节还原
    for (const name of s.files) {
      // 清单不再存项目目录名（它就是 `sourceDir` 的父目录名），老备份里那个字段直接忽略。
      const from = join(backupDir, 'sessions', basename(dirname(s.sourceDir)), s.dirName, name)
      const to = join(s.sourceDir, name)
      if (!existsSync(from)) {
        // 「删除」/「覆盖」备份的恢复路径：第 1 步已经把备份里那整个会话目录搬回原位（它的 `targetDir`
        // 就是备份内那份副本），于是 `from` 随之不存在——但字节已经在 `to` 上了，这不是"备份坏了"。
        // 只有两边都没有才是真的缺文件，照旧抛错。
        if (existsSync(to)) {
          actions.push(`bytes already in place: ${to}`)
          restoredFiles++
          continue
        }
        throw new Error(`backup file missing: ${from}`)
      }
      actions.push(`restore bytes: ${to}`)
      if (!dryRun) await cp(from, to)
      restoredFiles++
    }
  }

  // 3) 会话产物搬回
  let restoredArtifacts = 0
  for (const a of manifest.artifacts ?? []) {
    if (existsSync(a.targetPath)) {
      actions.push(`move artifact back: ${a.targetPath} -> ${a.sourcePath}`)
      if (!dryRun) {
        await mkdir(dirname(a.sourcePath), { recursive: true })
        if (existsSync(a.sourcePath)) await rm(a.sourcePath, { recursive: true, force: true })
        await rename(a.targetPath, a.sourcePath)
      }
      restoredArtifacts++
    } else if (a.backupPath && existsSync(a.backupPath)) {
      actions.push(`restore artifact from backup: ${a.sourcePath}`)
      if (!dryRun) {
        await mkdir(dirname(a.sourcePath), { recursive: true })
        await cp(a.backupPath, a.sourcePath, { recursive: true })
      }
      restoredArtifacts++
    }
  }

  // 3.5) 空掉的目标项目目录顺手删掉：apply 在源项目目录空了时会删（execute.ts 第 5 步），回滚不对称地做
  // 就会在会话根下留下一个空目录。只删**确认为空**的目录。
  const emptied = new Set(manifest.sessions.map((s) => dirname(s.targetDir)))
  for (const projectDir of emptied) {
    if (!existsSync(projectDir)) continue
    try {
      if (readdirSync(projectDir).length > 0) continue
    } catch {
      continue
    }
    actions.push(`remove empty project directory: ${projectDir}`)
    if (!dryRun) await rmdir(projectDir)
  }

  // 4) 注册表
  //
  // 「删除」备份**不整份还原注册表**：那份快照是删除那一刻的，照搬回去会把"删除之后用户做的其它变更"
  // 一起抹掉。这几条会话自己的归属、归档与置顶由编排层逐条补（见 host/restore-placement.ts）。
  let registryRestored = false
  if (manifest.kind !== 'delete' && manifest.registryBackup && existsSync(manifest.registryBackup)) {
    actions.push(`restore registry${converted === undefined ? '' : ' (converted to version 3)'}: ${manifest.registryPath}`)
    options.onProgress?.({ phase: 'registry', total: 0, done: 0 })
    if (!dryRun) {
      if (converted === undefined) await cp(manifest.registryBackup, manifest.registryPath)
      else writeRegistryAtomic(manifest.registryPath, converted)
    }
    registryRestored = true
  }

  return { actions, restoredFiles, restoredArtifacts, registryRestored, dryRun }
}
