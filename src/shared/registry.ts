// src/shared/registry.ts — workspace 注册表（$DSH_HOME/storages/workspace.json）的校验与重挂。
//
// 宿主的 WorkspaceRegistry 在启动时会校验已存状态，以下任一情况都让**启动直接报错**
// （不是静默降级，所以插件必须自己先守住）：
//   - 同一个 sessionId 出现在多个 workspace 的注册表里
//   - global.workspaceIds 有重复
//   - global.workspaceIds 的集合 != tables.workspaces 的键集合（顺序漂移）
//   - 工作区指向的环境不存在，或两个工作区指向同一个环境
//
// 两个工作区的主目录相同**不是**错误：宿主允许，「这个目录的工作区」取顺序里的第一个。
// 没有工作区指向的环境也不是错误，宿主下次启动会自己删掉它；但插件自己建 / 删工作区时必须连环境
// 一起建 / 删，不留这种半截记录。
//
// 领域形态（unit=workspace, version=3）：
//   global: { initialized, workspaceIds[], archivedSessionIds[], pinnedSessionIds[], pendingMutation? }
//   tables: {
//     workspaces:   { [id]: { title, defaultEnvironmentId, sessionIds[], createdAt, updatedAt } }
//     environments: { [id]: { resources: [{ kind: 'dir', path }, …], createdAt, updatedAt } }
//   }
//
// 注意：宿主进程内持有该注册表的内存副本，绕过它直接改写文件会被之后的宿主写入覆盖，
// 因此写入磁盘后需要重启生效；能在进程内走 ctx.workspaceRegistry 时不要用本模块写入磁盘。
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

import type { EnvironmentRecord, RegistryChange, WorkspaceRecord, WorkspaceRegistryState } from './types.ts'

/** 本插件读写的注册表版本（宿主 `workspaceDomainSpec.version`）。 */
export const REGISTRY_VERSION = 3
/** 宿主还认、会在启动时改写成版本 3 的上一版：工作区记录直接带 `path`，没有环境表。 */
const DIRECTORY_REGISTRY_VERSION = 2

/**
 * 一个工作区的主目录（它的环境里第一个资源）。
 *
 * @returns 目录；没有这个工作区、环境缺失或环境里没有目录时 `undefined`（那几种情况由
 *   `validateRegistry()` 报）。
 */
export function mainDirectoryOf(reg: WorkspaceRegistryState, workspaceId: string): string | undefined {
  const environmentId = reg.tables.workspaces[workspaceId]?.defaultEnvironmentId
  if (environmentId === undefined) return undefined
  const path = reg.tables.environments?.[environmentId]?.resources?.[0]?.path
  return typeof path === 'string' && path !== '' ? path : undefined
}

/**
 * 主目录是 `path` 的那个工作区；有好几个时取注册表顺序里的**第一个**。
 *
 * 顺序有讲究：宿主的 `create(path)` / `resolveByPath(path)` 也是这么取的，两边取得不一样，
 * 计划里写的目标与宿主实际挂上去的目标就会是两个工作区。
 */
export function workspaceStartingIn(reg: WorkspaceRegistryState, path: string): string | undefined {
  return reg.global.workspaceIds.find((id) => mainDirectoryOf(reg, id) === path)
}

/** 校验结果。 */
export interface ValidationResult {
  ok: boolean
  problems: string[]
}

/**
 * 校验注册表是否满足启动不变式。
 * @param reg 解析后的注册表对象。
 * @returns problems 每项为一句可读诊断。
 */
export function validateRegistry(reg: unknown): ValidationResult {
  const problems: string[] = []
  if (typeof reg !== 'object' || reg === null) return { ok: false, problems: ['registry is not an object'] }

  const r = reg as Partial<WorkspaceRegistryState>
  const global = r.global
  const workspaces = r.tables?.workspaces
  const environments = r.tables?.environments
  if (r.unit !== undefined && r.unit?.version !== REGISTRY_VERSION) {
    problems.push(`unsupported registry version ${String(r.unit?.version)} (expected ${REGISTRY_VERSION})`)
    return { ok: false, problems }
  }
  if (typeof global !== 'object' || global === null) problems.push('missing global state')
  if (typeof workspaces !== 'object' || workspaces === null) problems.push('missing tables.workspaces')
  if (typeof environments !== 'object' || environments === null) problems.push('missing tables.environments')
  if (problems.length) return { ok: false, problems }

  const g = global as WorkspaceRegistryState['global']
  const table = workspaces as Record<string, WorkspaceRecord>

  if (!Array.isArray(g.workspaceIds)) problems.push('global.workspaceIds is not an array')
  if (!Array.isArray(g.archivedSessionIds ?? [])) problems.push('global.archivedSessionIds is not an array')

  const keys = Object.keys(table)
  const ids = Array.isArray(g.workspaceIds) ? g.workspaceIds : []

  // 1) workspaceIds 无重复
  const seenIds = new Set<string>()
  for (const id of ids) {
    if (seenIds.has(id)) problems.push(`global.workspaceIds contains duplicate id ${id}`)
    seenIds.add(id)
  }

  // 2) workspaceIds 集合 == 表键集合
  for (const id of ids) if (!keys.includes(id)) problems.push(`global.workspaceIds references absent record ${id}`)
  for (const key of keys) {
    if (!ids.includes(key)) problems.push(`table record ${key} is absent from global.workspaceIds (order drift)`)
  }

  // 3) 记录结构 + 工作区与环境一一对应（主目录相同是允许的）
  const envTable = environments as Record<string, EnvironmentRecord>
  const byEnvironment = new Map<string, string>()
  for (const [id, rec] of Object.entries(table)) {
    if (typeof rec !== 'object' || rec === null) {
      problems.push(`record ${id} is not an object`)
      continue
    }
    if (!Array.isArray(rec.sessionIds)) problems.push(`record ${id} has no sessionIds array`)
    const environmentId = rec.defaultEnvironmentId
    if (typeof environmentId !== 'string' || environmentId.length === 0) {
      problems.push(`record ${id} has no defaultEnvironmentId`)
      continue
    }
    const owner = byEnvironment.get(environmentId)
    if (owner !== undefined) problems.push(`environment ${environmentId} is named by both ${owner} and ${id}`)
    else byEnvironment.set(environmentId, id)
    if (envTable[environmentId] === undefined) {
      problems.push(`record ${id} names the missing environment ${environmentId}`)
    }
  }
  // 环境记录的形状由宿主的 zod 模式把关，任何一条不合法整个领域都打不开，所以没人指向的也要查。
  for (const [id, environment] of Object.entries(envTable)) {
    const resources: unknown = environment?.resources
    const valid =
      Array.isArray(resources) &&
      resources.length > 0 &&
      resources.every((item) => item?.kind === 'dir' && typeof item.path === 'string' && item.path !== '')
    if (!valid) problems.push(`environment ${id} has no valid directory list`)
  }

  // 4) 一个 sessionId 只能属于一个 workspace
  const bySession = new Map<string, string>()
  for (const [id, rec] of Object.entries(table)) {
    const sessionIds = Array.isArray(rec?.sessionIds) ? rec.sessionIds : []
    for (const sid of sessionIds) {
      const owner = bySession.get(sid)
      if (owner !== undefined) problems.push(`session ${sid} is accounted by both ${owner} and ${id}`)
      else bySession.set(sid, id)
    }
  }

  return { ok: problems.length === 0, problems }
}

/** 版本 2 的工作区记录：目录直接写在记录上。 */
interface DirectoryWorkspaceRecord extends Omit<WorkspaceRecord, 'defaultEnvironmentId'> {
  path: string
}

/**
 * 把一份注册表换成版本 3（已经是版本 3 的原样返回同一个对象）。
 *
 * 做法与宿主启动时的改写一致：每条版本 2 记录配一个只含它那个目录的环境，工作区的 id、标题、会话与
 * 顺序都不变。两种来路会遇到版本 2：0.3 时留下的备份，以及一个工作区都没有、宿主因此还没写过的文件。
 *
 * 环境 id 与宿主不同：宿主每次随机，这里**由工作区 id 推出**——同一份备份回滚两次得到同一个 id，
 * 已经把它记进日志（`environment/change`）的会话不会断线。给了 `current` 时优先沿用现有环境：
 * 同一个工作区、主目录也没变，就连它的 id 与其余目录一起留下，理由相同。
 *
 * @param raw 解析后的注册表。
 * @param current 眼下盘上那份版本 3（回滚旧备份时给）。
 * @returns 版本 3 的注册表。
 * @throws 版本既不是 2 也不是 3，或标着版本 2 却没有工作区表时抛错——不猜。
 */
export function upgradeRegistry(raw: unknown, current?: WorkspaceRegistryState): WorkspaceRegistryState {
  const state = raw as Partial<WorkspaceRegistryState> | null
  const version = state?.unit?.version
  // 没有 unit 的只可能是手工拼的；形状对不对交给 validateRegistry() 报，这里不拦。
  if (version === undefined || version === REGISTRY_VERSION) return raw as WorkspaceRegistryState
  if (version !== DIRECTORY_REGISTRY_VERSION) {
    throw new Error(`不认识的 workspace 注册表版本 ${String(version)}（认得 2 与 3）`)
  }
  const old = structuredClone(raw) as Omit<WorkspaceRegistryState, 'tables'> & {
    tables?: { workspaces?: Record<string, DirectoryWorkspaceRecord> }
  }
  if (typeof old.tables?.workspaces !== 'object' || old.tables.workspaces === null) {
    throw new Error('版本 2 的 workspace 注册表里没有工作区表')
  }
  const workspaces: Record<string, WorkspaceRecord> = {}
  const environments: Record<string, EnvironmentRecord> = {}
  for (const [id, { path, title, sessionIds, createdAt, updatedAt }] of Object.entries(old.tables.workspaces)) {
    const kept = current === undefined || mainDirectoryOf(current, id) !== path
      ? undefined
      : current.tables.workspaces[id]?.defaultEnvironmentId
    const environmentId = kept ?? `environment-${id}`
    environments[environmentId] = kept === undefined
      ? { resources: [{ kind: 'dir', path }], createdAt, updatedAt: createdAt }
      : structuredClone(current!.tables.environments[kept]!)
    workspaces[id] = { title, defaultEnvironmentId: environmentId, sessionIds, createdAt, updatedAt }
  }
  return {
    unit: { name: old.unit?.name ?? 'workspace', version: REGISTRY_VERSION },
    global: old.global,
    tables: { workspaces, environments },
  }
}

/** 读取注册表；版本 2 的在内存里换成版本 3（见 `upgradeRegistry()`），文件不动。 */
export function readRegistry(path: string): WorkspaceRegistryState {
  return upgradeRegistry(JSON.parse(readFileSync(path, 'utf8')))
}

/**
 * 原子写入磁盘（临时文件 + rename），保持宿主的 2 空格缩进与结尾换行。
 *
 * 警告：宿主进程内持有内存副本，绕过它直接写入磁盘需要重启才会被承认，且可能被覆盖。
 */
export function writeRegistryAtomic(path: string, reg: WorkspaceRegistryState): void {
  const tmp = `${path}.dsh-session-manager.tmp`
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n')
  renameSync(tmp, path)
}

/** `reHome()` 的选项。 */
export interface ReHomeOptions {
  /** 要重挂的会话 id（按期望的显示顺序）。 */
  sessionIds: string[]
  /** 目标目录的绝对路径。 */
  toPath: string
  /** 新建工作区时的显示标题（缺省取路径最后一段）。 */
  title?: string
  /** 时间戳（ISO 字符串），便于测试注入。 */
  now?: string
  /** 新建工作区 id（便于测试注入）。 */
  newId?: string
  /** 随新工作区一起建的环境 id（便于测试注入）。 */
  newEnvironmentId?: string
  /** 原注册表变空时是否删除该工作区，默认 true。 */
  removeEmptySources?: boolean
  /**
   * **登记了、宿主却不认**的会话 id（盘上已经没有这条会话；判据见 accounting.ts）。
   *
   * 为什么要有这一项：宿主自己就是按"认领"算成员的（`Workspace.sessionIds` 会把这些过滤掉），侧边栏
   * 因此早就当它们不存在；而本模块判"源被搬空了吗"若只看登记数组，这些悬空登记会把那条工作区记录
   * 永远钉住——真实会话全搬走之后，侧边栏留下一个画出来却一条都不显示的"残留工作区"。
   */
  staleSessionIds?: ReadonlySet<string>
}

/**
 * 把若干会话重新归属到目标目录的工作区（纯函数：返回新对象，不写入磁盘）。
 *
 * 语义：
 *   - 目标目录已有工作区则复用（主目录相同的有好几个时取顺序里的第一个，见 `workspaceStartingIn()`）；
 *     否则新建记录与它的环境，并**前插**到 durable 顺序
 *     （与宿主 WorkspaceRegistry.create() 的"新工作区前插"一致）。
 *   - 会话从原注册表移除；原注册表变空时默认删除该工作区记录、它的环境与顺序项。
 *   - "变空"按**宿主认的成员**算：`staleSessionIds` 里的悬空登记不算成员，并在这一次里从记录上摘掉
 *     （见 `ReHomeOptions.staleSessionIds`）。
 *   - 若会话已在目标注册表中，视为幂等跳过，不重复追加。
 *
 * @throws 传入的注册表已违反启动不变式，或结果会违反时抛错。
 */
export function reHome(
  reg: WorkspaceRegistryState,
  options: ReHomeOptions,
): { registry: WorkspaceRegistryState; change: RegistryChange } {
  const {
    sessionIds,
    toPath,
    title,
    now = new Date().toISOString(),
    newId = randomUUID(),
    newEnvironmentId = randomUUID(),
    removeEmptySources = true,
    staleSessionIds,
  } = options
  const stale = staleSessionIds ?? new Set<string>()

  if (typeof toPath !== 'string' || toPath.length === 0) throw new Error('reHome requires toPath')
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
    throw new Error('reHome requires a non-empty sessionIds array')
  }

  const before = validateRegistry(reg)
  if (!before.ok) throw new Error(`refusing to re-home on an invalid registry: ${before.problems.join('; ')}`)

  const next = structuredClone(reg)
  const { workspaces, environments } = next.tables
  // 上面刚校验过，每个工作区都有主目录。
  const pathOf = (id: string): string => mainDirectoryOf(reg, id) ?? ''

  // 迁移**前**就有归属的会话集合（用于区分"从别处搬来"与"本来无归属、现在被归组"）
  const ownedBefore = new Set<string>()
  for (const rec of Object.values(reg.tables.workspaces)) {
    for (const sid of rec.sessionIds) ownedBefore.add(sid)
  }

  // 目标工作区（复用或新建）
  let targetId = workspaceStartingIn(reg, toPath)
  let targetTitle = targetId === undefined ? '' : (workspaces[targetId]?.title ?? '')
  let createdTarget = false
  if (targetId === undefined) {
    targetId = newId
    targetTitle = title ?? defaultTitle(toPath)
    environments[newEnvironmentId] = {
      resources: [{ kind: 'dir', path: toPath }],
      createdAt: now,
      updatedAt: now,
    }
    workspaces[targetId] = {
      title: targetTitle,
      defaultEnvironmentId: newEnvironmentId,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    }
    next.global.workspaceIds.unshift(targetId) // 与宿主 create() 的前插语义一致
    createdTarget = true
  }

  // 从原注册表摘除
  const movedFrom: RegistryChange['movedFrom'] = []
  const removedSources: RegistryChange['removedSources'] = []
  const droppedStale: RegistryChange['droppedStale'] = []
  for (const [id, rec] of Object.entries(workspaces)) {
    if (id === targetId) continue
    const had = rec.sessionIds.filter((sid) => sessionIds.includes(sid))
    if (had.length === 0) continue
    // 同一块工作区里的悬空登记顺手摘掉：宿主本来就不认它们，留着只会让这块记录永远删不掉。
    const staleHere = rec.sessionIds.filter((sid) => stale.has(sid) && !sessionIds.includes(sid))
    rec.sessionIds = rec.sessionIds.filter((sid) => !sessionIds.includes(sid) && !stale.has(sid))
    rec.updatedAt = now
    movedFrom.push({ workspaceId: id, path: pathOf(id), sessionIds: had })
    if (staleHere.length > 0) droppedStale.push({ workspaceId: id, path: pathOf(id), sessionIds: staleHere })
    if (removeEmptySources && rec.sessionIds.length === 0) {
      delete workspaces[id]
      delete environments[rec.defaultEnvironmentId]
      next.global.workspaceIds = next.global.workspaceIds.filter((x) => x !== id)
      removedSources.push({ workspaceId: id, path: pathOf(id) })
    }
  }

  // 追加到目标（保持传入顺序；已在目标中的视为幂等）
  const target = workspaces[targetId]
  if (!target) throw new Error(`internal error: target workspace ${targetId} vanished`)
  const toAdd = sessionIds.filter((sid) => !target.sessionIds.includes(sid))
  target.sessionIds = [...target.sessionIds, ...toAdd]
  target.updatedAt = now

  const added = toAdd
  const adoptedFromUnowned = toAdd.filter((sid) => !ownedBefore.has(sid))

  const after = validateRegistry(next)
  if (!after.ok) throw new Error(`re-home would produce an invalid registry: ${after.problems.join('; ')}`)

  return {
    registry: next,
    change: {
      targetId,
      targetPath: toPath,
      targetTitle,
      createdTarget,
      added,
      adoptedFromUnowned,
      movedFrom,
      removedSources,
      droppedStale,
      unchanged: added.length === 0 && movedFrom.length === 0,
    },
  }
}

/** 新建工作区时的缺省标题（与宿主 `create()` 的"取路径最后一段"一致）。 */
function defaultTitle(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** 注册表复核结果。 */
export interface RegistryVerification {
  ok: boolean
  problems: string[]
}

/** 一份注册表里出现过的全部会话 id。 */
function sessionIdsOf(reg: WorkspaceRegistryState): Set<string> {
  const out = new Set<string>()
  for (const rec of Object.values(reg.tables.workspaces)) for (const sid of rec.sessionIds) out.add(sid)
  return out
}

/**
 * 复核一次注册表改动：**会话 id 不新增（除计划带来的）、不丢失；已存在的工作区 id 与路径不变**。
 *
 * 这三条是"运行时直接写文件由宿主代劳"之后唯一还需要插件自己盯的东西：宿主分配 id 的地方只有"新建工作区"
 * 一处，其余一律复用。复核失败不改变磁盘（文件已经写好），只把问题报出去。
 */
export function verifyRegistryChange(
  before: WorkspaceRegistryState,
  after: WorkspaceRegistryState,
  change: RegistryChange,
): RegistryVerification {
  const problems: string[] = []
  const valid = validateRegistry(after)
  if (!valid.ok) problems.push(...valid.problems.map((p) => `写入磁盘后的注册表不合法：${p}`))

  // 工作区：已存在的（不在 removedSources 里、也不是目标）必须**同一个 id、同一个主目录**还在。
  // 按 id 比而不是按目录比：好几个工作区可以有同一个主目录，按目录会把它们认成一个。
  const removedIds = new Set(change.removedSources.map((s) => s.workspaceId))
  const targetId = targetIn(before, after, change)
  const appeared = Object.keys(after.tables.workspaces).filter((id) => before.tables.workspaces[id] === undefined)
  for (const id of Object.keys(before.tables.workspaces)) {
    if (id === targetId) continue
    const kept = after.tables.workspaces[id] !== undefined
    if (removedIds.has(id)) {
      if (kept) problems.push(`工作区 ${id} 计划里要删，却还在`)
      continue
    }
    const path = mainDirectoryOf(before, id)
    if (!kept) {
      const renamed = appeared.find((other) => mainDirectoryOf(after, other) === path)
      problems.push(
        renamed === undefined
          ? `工作区 ${path}（${id}）计划里要留，却没了`
          : `工作区 ${path} 的 id 变了：${id} -> ${renamed}`,
      )
    } else if (mainDirectoryOf(after, id) !== path) {
      problems.push(`工作区 ${id} 的主目录变了：${path} -> ${mainDirectoryOf(after, id)}`)
    }
  }

  // 目标：只多不少，且多出来的正是计划里那批
  const target = targetId === undefined ? undefined : after.tables.workspaces[targetId]
  if (targetId === undefined || target === undefined) {
    problems.push(`目标工作区 ${change.targetPath} 不在写入磁盘结果里`)
  } else {
    const had = new Set(before.tables.workspaces[targetId]?.sessionIds ?? [])
    const want = new Set([...had, ...change.added])
    const got = new Set(target.sessionIds)
    for (const sid of want) if (!got.has(sid)) problems.push(`会话 ${sid} 没进目标工作区`)
    for (const sid of got) if (!want.has(sid)) problems.push(`目标工作区里多了计划外的会话 ${sid}`)
  }

  // 工作区集合：只允许多出计划要建的那个目标
  for (const id of appeared) {
    if (id !== targetId) problems.push(`冒出一个计划外的工作区 ${mainDirectoryOf(after, id)}（${id}）`)
  }

  // 会话：id 集合只许"按计划"变大，绝不许变小（改名 / 丢失都会在这里露出来）——除了计划里点名要
  // 摘掉的悬空登记：那些 id 在宿主那边本来就不算会话（盘上已经没有它），复核该放行的正是这一批。
  const beforeSessions = sessionIdsOf(before)
  const afterSessions = sessionIdsOf(after)
  const allowedNew = new Set(change.added)
  const allowedGone = new Set(change.droppedStale.flatMap((entry) => entry.sessionIds))
  for (const sid of beforeSessions) {
    if (!afterSessions.has(sid) && !allowedGone.has(sid)) problems.push(`会话 ${sid} 在写入磁盘结果里没了（id 不该变）`)
  }
  for (const sid of afterSessions) {
    if (!beforeSessions.has(sid) && !allowedNew.has(sid)) problems.push(`写入磁盘结果里多了计划外的会话 ${sid}`)
  }

  return { ok: problems.length === 0, problems }
}

/**
 * 写入磁盘结果里，这次改动的目标是哪个工作区。
 *
 * 复用的目标 id 不变；新建的由宿主分配 id，计划里那个只是预测，所以认"改动前没有、主目录对得上"的那个。
 */
function targetIn(
  before: WorkspaceRegistryState,
  after: WorkspaceRegistryState,
  change: RegistryChange,
): string | undefined {
  if (after.tables.workspaces[change.targetId] !== undefined) return change.targetId
  if (!change.createdTarget) return undefined
  return after.global.workspaceIds.find(
    (id) => before.tables.workspaces[id] === undefined && mainDirectoryOf(after, id) === change.targetPath,
  )
}

/**
 * 这次改动的目标工作区**现在**用的环境 id（从盘上那份读，新建的工作区由宿主分配环境）。
 *
 * @param registryPath `workspace.json` 的路径。
 * @param change 这次改动；`null` = 没碰注册表。
 * @param hostTargetId 宿主实际用的目标工作区 id（`EffectOutcome.targetId`），缺席时按计划里那个找。
 * @returns 环境 id；读不到或目标不在盘上时 `undefined`。
 */
export function targetEnvironmentId(
  registryPath: string,
  change: RegistryChange | null,
  hostTargetId?: string,
): string | undefined {
  if (change === null) return undefined
  try {
    return readRegistry(registryPath).tables.workspaces[hostTargetId ?? change.targetId]?.defaultEnvironmentId
  } catch {
    // 读不到就不给：环境记录只是跟随关系，不该让一次已经落盘的迁移 / 导入报失败。
    return undefined
  }
}

/** 计划里记着、写入磁盘结果里整份都没有的一条归属（见 `missingMemberships()`）。 */
export interface MissingMembership {
  /** 这条会话在计划里属于哪个工作区（那个工作区是新建的时，这个 id 只是预测值）。 */
  workspaceId: string
  /** 那个工作区的主目录。 */
  path: string
  /** 那个工作区在计划里的标题（宿主连记录都没有时靠它新建）。 */
  title: string
  /** 会话 id。 */
  sessionId: string
}

/**
 * 计划里该有、写入磁盘结果里**整份都没有**的归属。
 *
 * 宿主自己那一步是按内存里那份整份写入磁盘的，于是它内存里没有的归属会被一起抹掉——这跟"计划里删掉了
 * 一条"在文件上长得一模一样，所以判据只能是"计划里有、盘上没了"。
 *
 * 只问"这条会话还有没有主"，不拿工作区 id 比：新建的工作区由宿主分配 id，计划里那个只是预测值，
 * 拿 id 比会把一次正常的新建全判成丢归属（见 `EffectOutcome.targetId`）。
 *
 * 只认"整份都没有"：会话被挪到**别的工作区**下不算这一条（那属于复核报出来的问题，不该由这里悄悄
 * 改挂），盘上被宿主清掉的悬空登记也不在这里——它们本来就不该有归属。
 */
export function missingMemberships(
  expected: WorkspaceRegistryState,
  actual: WorkspaceRegistryState,
): MissingMembership[] {
  const owned = new Set<string>()
  for (const record of Object.values(actual.tables.workspaces)) for (const id of record.sessionIds) owned.add(id)
  const missing: MissingMembership[] = []
  for (const [workspaceId, record] of Object.entries(expected.tables.workspaces)) {
    const path = mainDirectoryOf(expected, workspaceId) ?? ''
    for (const sessionId of record.sessionIds) {
      if (!owned.has(sessionId)) missing.push({ workspaceId, path, title: record.title, sessionId })
    }
  }
  return missing
}
