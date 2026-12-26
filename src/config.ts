/**
 * 插件配置的 schema，以及被设置面接管的字段怎么读。
 *
 * 这里决定的不只是"有哪些字段"，还有**哪些字段能在插件管理器里改**：`sync` 整节带 `.volatile()`，
 * 于是它在宿主手里是**活引用**（`config.sync` 是一个用 `.get()` 取值的 Ref），Loader 每次配置变更都是
 * 对同一个引用做就地更新——界面上改完 URL 与映射，下一次预览/同步就用新值，**不必重启 DSH**。
 *
 * `sessionsRoot` / `registryPath` / `backupRoot` 刻意**不标** volatile，两处原因：它们改了会半生效
 * （会话库已经按旧根读进来了），而且设置接入点**只暴露 volatile 字段**——不标就自然不出现在那张表单上，
 * 不会摆出"改了好像生效、其实要重启"的输入框。
 *
 * volatile 还要求字段有**固定对象路径**（不能嵌在数组/字典里），所以 `sync` 是一个具名子对象，
 * 而不是把 `syncUrl`、`syncMapping` 平铺在根上：平铺开也能用，但表单里就分不出这是同一件事的一组配置。
 *
 * 活引用只在宿主交到 `apply` 手里的那一份出现。测试与其它调用方交的是普通对象，`syncSection()`
 * 因此对两种形状都读得出同一份值。
 *
 * @module dsh-session-manager/config
 */
import z from '@deepseek-ai/schemastery'

/**
 * schema 的最小结构面：Loader 真正用到的那几项——可调用（校验并填默认值）、`toJSON()`（生成设置
 * 表单、`--dump-config-schema`）、`meta`（volatile 标记）。
 *
 * 为什么手写而不是让 TS 推导：schemastery 推导出来的类型里带着 cosmokit 内部的 `Volatile` 引用，
 * 而本包的声明是逐文件 unbundle 出来的（tsdown 的 types 目标），那种匿名推导类型没法命名（TS2742）。
 * 于是这两个导出显式标注、并在赋值处转一次型——**只为声明能应用**，运行期就是 schemastery 那份
 * schema 本身（谁在乎这件事，看 `Config` 与 `--dump-config` 的实际输出）。
 */
export interface ConfigSchema {
  (data: unknown): unknown
  toJSON?(): unknown
  meta?: { volatile?: boolean }
}

/** 一次同步的配置（配置里的原始形态；核心层的解析形态见 src/operations/sync/sync.ts 的 `SyncSettings`）。 */
export interface SyncConfig {
  /** 远端资源根（WebDAV 集合地址）；不配这一项就等于没开同步。 */
  url: string
  /** 这台机器的标识；缺省取主机名。两台机器用同一个 id 会互相盖掉对方的格子。 */
  machineId?: string
  username?: string
  /**
   * 密码的**引用**（环境变量名），不是密码本身。
   *
   * 与 DSH 自己的标准一致：配置里只放引用，值由宿主的 credentials 服务解析；没有那个服务时退到
   * `process.env`。于是配置备份、同步、截图都不会把密码带走。
   *
   * 界面上的密码框（[SyncConfigForm](./client/operations/sync/SyncConfigForm.tsx)）把用户直接输入的密码写进
   * 宿主凭据服务、写在这个引用名下——所以这一项缺席时按 {@link DEFAULT_PASSWORD_REF} 解析，
   * 用户不必先给变量起个名字。这一项本身不在那张表单上（卡片只问密码是什么），要换引用名就在插件
   * 配置里改这一项。
   */
  passwordRef?: string
  /** 显式映射：远端 `cwd` → 本机目录（`/home/alice/dev/proj: /opt/work/proj`）。 */
  mapping?: Record<string, string>
  /**
   * **不同步**的工作区目录（本机路径，可写多条；子目录一起算）。
   *
   * 判据落在会话 header 的 `cwd` 上：`cwd` 落在这几个目录里的会话，这一趟既不上传、也不会被拉进来，
   * 也不跟着别的机器那次删除走。典型用处是"这块目录只属于这台机器"——别的机器上的临时产物、
   * 体量太大不想过网的库、或者干脆不想让它出现在别人的清单里。
   *
   * 只描述**这台机器**：同一批会话在别的机器上要不要同步，由那台机器自己的这一项决定（远端索引里没有
   * "谁排除了什么"这件事，排除是本机的过滤，不是远端的状态）。
   *
   * 与 `mapping` 的关系：两件事互不替代。`mapping` 管"远端那条会话落到本机哪儿"，这一项管"本机这块
   * 目录参不参与"。拉取那一侧也看它——目标目录落在排除表里时那条不拉，否则排除只挡住了上传、
   * 一键同步又会把刚排除的那些从远端拉回来（同一条会话在两台机器上来回跑）。
   */
  excludeWorkspaces?: string[]
  /** 单次请求超时（毫秒），缺省 30000。 */
  timeoutMs?: number
  /**
   * 打开**自动推送**：本机写完一轮之后，插件自己在后台跑一轮，**只往远端推**，一个字节都不拉。
   *
   * 为什么是"只推"而不是"照旧两个方向都做"：后台跑等于无人在场，而拉取那一侧会**动本机已有内容**
   * （远端更新时先备份再顶掉本机那份，见 [sync.ts](./operations/sync/sync.ts) 的 `planSync()`）。那种动作要人看着——
   * 界面那条路上它前面还挡着一个确认弹窗。只推的那一半是纯增量的：远端没有的就传上去、本机领先的就
   * 刷新，本机这边一个字节都不改，所以它可以无人值守地反复跑。
   */
  autoPush?: boolean
  /**
   * 打开**自动同步**：本机写完一轮之后，插件自己在后台跑一轮**双向**同步（该拉的拉、该推的推），
   * 收尾时顺手整理自己那一格（只删重复与被取代的包，孤儿包留着）。
   *
   * 与 `autoPush` 的分工：两者是同一件事的强弱两档，`autoSync` 开着时 `autoPush` 被它吸收（它包含
   * 推送那一半）。两个都没开 = 不自动跑。
   *
   * 允许它动本机：远端更新时先备份、再顶掉本机那份（与手动按「确认同步」同一段代码），正在本机开着
   * 的会话仍会被跳过。代价是"后台会改我的库"——后悔面是「恢复」里那几份（`kind: 'replace'`）。
   */
  autoSync?: boolean
}

/**
 * 5 个模型工具各自的开关。
 *
 * 键是工具名去掉后缀之后的短名（完整对照见 {@link TOOL_BY_SWITCH}）。判据只有一条：`false` 才关，
 * 缺席与 `true` 都是开——不写这一节就等于全开，升级上来的老配置因此行为不变。
 */
export interface ToolsConfig {
  /** `plan_session_migration`：只读预览迁移。 */
  plan?: boolean
  /** `migrate_sessions`：真搬（要 `apply: true` 才写入磁盘）。 */
  migrate?: boolean
  /** `rollback_session_migration`：按备份逐字节回滚。 */
  rollback?: boolean
  /** `verify_workspace_sessions`：只读复核日志与 header。 */
  verify?: boolean
  /** `sync_sessions`：与 WebDAV 远端同步（要 `apply: true` 才写入磁盘）。 */
  sync?: boolean
  /** `repair_session_paths`：修日志里别的机器留下的路径（要 `apply: true` 才写入磁盘）。 */
  repair?: boolean
}

/**
 * 配置里的开关名 → 实际注册的工具名。
 *
 * 全仓库只有这一份对照表：工具层按它挑要注册哪几个，启动日志按它说关掉了哪一个。
 */
export const TOOL_BY_SWITCH = {
  plan: 'plan_session_migration',
  migrate: 'migrate_sessions',
  rollback: 'rollback_session_migration',
  verify: 'verify_workspace_sessions',
  repair: 'repair_session_paths',
  sync: 'sync_sessions',
} as const

/** 开关名（{@link TOOL_BY_SWITCH} 的键）。 */
export type ToolSwitch = keyof typeof TOOL_BY_SWITCH

/** 拍平后的开关表：每一项都已经是确定的布尔值（缺席按开算）。 */
export type ToolSwitches = Record<ToolSwitch, boolean>

/** 插件配置。 */
export interface PluginConfig {
  sessionsRoot?: string
  registryPath?: string
  backupRoot?: string
  sync?: SyncConfig
  tools?: ToolsConfig
}

/**
 * `passwordRef` 缺席时用的凭据引用名。
 *
 * 界面把用户直接输入的密码写进宿主凭据服务时得有一个引用名，而"先让用户给变量起个名字"是多余的
 * 一步；这一份名字同时也是往环境变量里放密码那条路要走的名字（与 DSH 的其他凭据引用同一套语法：
 * POSIX 环境变量名）。
 *
 * 浏览器半侧在 `src/client/operations/sync/syncForm.ts` 里有一份同值副本（那一侧不 import 核心层，见那里的说明），
 * `test/sync-form.test.ts` 钉住两份相等。
 */
export const DEFAULT_PASSWORD_REF = 'DSH_DAV_PASSWORD'

/**
 * 同步那一节的 schema。
 *
 * 整节 volatile：这是设置面里唯一"改了立即生效"的一节。字段都不带默认值——缺席要好过拿一个空串
 * 冒充"用户填了空"，`url` 为空与没配这一节在行为上是同一件事（工具与界面都按"没配置"处理）。
 * `passwordRef` 是唯一的例外读法：它缺席时由代码按 {@link DEFAULT_PASSWORD_REF} 取值（是"用哪个
 * 引用名"而不是"密码填了什么"，schema 默认值会让它进那份表单，反而多出一个要用户确认的覆盖）。
 */
export const SyncConfigSchema = z
  .object({
    url: z.string(),
    machineId: z.string(),
    username: z.string(),
    passwordRef: z.string().role('credential-ref'),
    mapping: z.dict(z.string()),
    excludeWorkspaces: z.array(z.string()),
    timeoutMs: z.number().step(1).min(1),
    autoPush: z.boolean(),
    autoSync: z.boolean(),
  })
  .volatile() as unknown as ConfigSchema

/**
 * 工具开关那一节的 schema。
 *
 * 刻意**不标** volatile：注册发生在插件装配那一刻（`registerTools()` 只跑一次），标成活字段等于承诺
 * "改完立即生效"，而实际上要重启宿主才会按新开关重新装配。不标就不会出现在设置页那张表单上，用户
 * 只在配置文件里改，改完重启——与三个路径字段同一类标准（见上面的模块注释）。
 */
export const ToolsConfigSchema = z.object({
  plan: z.boolean(),
  migrate: z.boolean(),
  rollback: z.boolean(),
  verify: z.boolean(),
  sync: z.boolean(),
}) as unknown as ConfigSchema

/**
 * 插件配置的 schema。
 *
 * Loader 用它校验 profile 里那一节（非法值在装配时当场抛），设置接入点用它生成那张表单。根节点
 * 刻意**不**标 volatile：标了会把上面三个路径字段也一起变成活字段、暴露进表单。
 */
export const Config = z.object({
  sessionsRoot: z.string(),
  registryPath: z.string(),
  backupRoot: z.string(),
  sync: SyncConfigSchema,
  tools: ToolsConfigSchema,
}) as unknown as ConfigSchema

/**
 * 宿主交到 `apply` 手里的活引用形态：`sync` 那一节是活引用（`.get()` 取值），其余是快照值。
 *
 * 这一份是**手写**的而不是从 schema 推导的：推导出来的类型会在声明里带进 cosmokit（见 `AnySchema`），
 * 而这里要表达的是"宿主会交来什么形状"，手写反而更准。
 */
export interface PluginConfigRef {
  sessionsRoot?: string
  registryPath?: string
  backupRoot?: string
  sync?: { get(): SyncConfig | undefined }
  /** 不是活字段：宿主交来的是快照值（理由见 `ToolsConfigSchema` 的注释）。 */
  tools?: ToolsConfig
}

/**
 * 配置的两种来路：设置面管着的活引用，或普通对象（测试、以及没有走设置面的调用方）。
 *
 * 两种都要收，因为同一份代码同时供两条路用：宿主交的是前者，测试与核心层构造的是后者。
 */
export type PluginConfigInput = PluginConfig | PluginConfigRef

/**
 * 读同步那一节。
 *
 * 活引用每次调用都重新读（这就是"改完不用重启"的全部机制：不是插件重新挂载，而是它每次都从同一个
 * 引用里取当前值）；普通对象直接当值用。
 *
 * @param config 插件配置（活引用或普通对象，也可以是 undefined）。
 * @returns 当前那份同步配置；没配这一节就是 undefined。
 */
export function syncSection(config: PluginConfigInput | undefined): SyncConfig | undefined {
  const raw = config?.sync
  if (raw === undefined || raw === null) return undefined
  const read = (raw as { get?: () => SyncConfig | undefined }).get
  if (typeof read === 'function') return read.call(raw) ?? undefined
  return raw as SyncConfig
}

/** 自动那一档：关 / 只推 / 双向（双向含推送，并顺手整理自己那一格）。 */
export type AutoMode = 'off' | 'push' | 'sync'

/** 把自动那两栏拍平之后的设置。 */
export interface AutoConfig {
  /** 开着没有（`mode !== 'off'`）。调度器只看这一条。 */
  enabled: boolean
  /** 哪一档：`push` 只推不动本机，`sync` 双向并整理。 */
  mode: AutoMode
}

/**
 * 把自动那两栏拍平成一档。
 *
 * 判据：`autoSync === true` 是双向；否则 `autoPush === true` 是只推；否则关。**强的那一档赢**——两个都
 * 写着时按双向走，不会因为留着旧的 `autoPush: true` 就把双向降级成只推（升级上来的配置里那一栏还
 * 在，而降级是用户最不会预期的行为）。
 *
 * 名字里的 push 是历史：它是这条后台通道的名字（配置键、路由 `/auto-push`、事件 `auto-push`），双向
 * 打开之后它跑的是完整的一轮，见 [那篇决策](../.agents/notes/implemented/feature/2026-11-13-auto-sync-runs-both-ways.md)。
 *
 * 原来这里还要算"隔多久跑一次"（缺省 5 分钟、低于下限抬上来）。兜底定时器删掉之后那个数没有消费者
 * 了，于是整项一起去掉：现在什么时候跑由"本机写完一轮"这件事决定，不按时间走。
 *
 * @param sync 同步那一节（`syncSection()` 的返回值）。
 * @returns 拍平后的设置；连同步都没配时是缺席。
 */
export function autoPushSection(sync: SyncConfig | undefined): AutoConfig | undefined {
  if (sync === undefined) return undefined
  const mode: AutoMode = sync.autoSync === true ? 'sync' : sync.autoPush === true ? 'push' : 'off'
  return { enabled: mode !== 'off', mode }
}

/**
 * 把工具开关那一节拍平：5 个键，每一项都给出确定的布尔值。
 *
 * 判据只有一条：显式写了 `false` 才关。缺席、写了 `true`、整节都不写，三种情况一律当开——手写的一份
 * 老配置里的 `tools` 块只管它点名的几个键，没点名的照旧注册。
 *
 * 这一节不是活字段（见 `ToolsConfigSchema`），宿主交来的就是普通值，所以这里不做 `.get()` 那一套
 *
 * @param config 插件配置（活引用或普通对象，也可以是 undefined）。
 * @returns 6 个开关的当前值；没配这一节就是全开。
 */
export function toolsSection(config: PluginConfigInput | undefined): ToolSwitches {
  const raw = config?.tools
  const value = (raw ?? {}) as ToolsConfig
  return {
    plan: value.plan !== false,
    migrate: value.migrate !== false,
    rollback: value.rollback !== false,
    verify: value.verify !== false,
    sync: value.sync !== false,
    repair: value.repair !== false,
  }
}
