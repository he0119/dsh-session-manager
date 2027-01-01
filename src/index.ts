// src/index.ts — 插件入口（薄组合层；package.json 的 main 指向构建产物 lib/index.js）。
//
// 硬依赖只有 tools。webServer 与 workspaceRegistry 都是**可选**服务：没有 webServer 的
// profile（纯工具/其它前端）照旧只有工具，没有 workspaceRegistry 也不影响工具本身。
// 这两个服务都只能用 `ctx.get(...)` 或 `ctx.inject(...)` 拿，不能写 `ctx.webServer`——
// 见 optionalService() 的注释（Cordis 会为此同步抛错，本插件曾因此在真实 profile 里起不来）。
//
// 本包的核心（project-key | paths | zstd-frame | session-log | discovery | registry |
// plan | journal | execute | artifacts | transfer）保持**零 DSH 依赖**，可独立测试，也能被工具层与界面共用；
// 只有本文件、tools.ts 与 web.ts 依赖宿主（web.ts 只依赖一个 `{ register() }` 形状，不 import 宿主包）。
import { readFileSync } from 'node:fs'

import type { Context } from '@deepseek-ai/cordis'

import { Config, TOOL_BY_SWITCH, toolsSection, type PluginConfigInput, type ToolSwitch } from './config.ts'
import { createGitRunner, createRepoLocationCache, createRepoLookup } from './shared/repo.ts'
import { attachAutoPushToSessions, describeSyncConfig, resolveAutoPushRuntime, syncRuntime } from './operations/sync/runtime.ts'
import {
  archiveOps,
  attachmentPort,
  directoryPickerKind,
  hostCheckpointPort,
  hostRegistryPort,
  liveSessionIds,
  sessionDeletionPort,
  titleRefreshPort,
} from './shared/host/ports.ts'
import { logLines, type HostLoggerLike } from './shared/host/log-lines.ts'
import { decodeAll } from './shared/log/log-decode.ts'
import { adoptLegacyBackupRoot, dshHome, resolvePaths } from './shared/plugin-paths.ts'
import { registerTools } from './tools.ts'
import type { AutoPushTimer } from './operations/sync/sync.ts'
import { NO_SYNC_RUN_STORE, type SyncRunStore } from './operations/sync/sync-state.ts'
import { openSyncRunStore, type SyncDomainFacility } from './operations/sync/sync-domain.ts'
import { createRemoteWriteGate } from './operations/sync/remote-write.ts'
import { API_PREFIX, registerWebRoutes, type WebServerLike } from './web.ts'

// 配置 schema 必须从入口导出：Loader 拿它校验 profile 里那一节，设置接入点拿它在插件管理器里生成
// 那张表单（没有 schema 的插件根本不出现在那一页上）。**只有 `sync` 那一节是 volatile**，所以表单
// 里只有它可改、且改完立即生效；三个路径字段留在配置文件里（理由见 src/config.ts）。
export { Config } from './config.ts'

/** 插件 id（与 cordis.patch.yml 里的 id 对应）。 */
export const name = 'session-manager'

// workspaceRegistry 不在 inject 里：它只是"能否即时生效"的探测对象，
// 硬依赖会让没有该服务的 profile 整个插件起不来。webServer 同理，它走下面的 ctx.inject。
export const inject = ['tools']

/**
 * 读本包版本号写进导出包的来源信息。
 *
 * 构建产物在 `lib/index.js`，`../package.json` 即包根，因此源码与产物两种形态都成立；
 * 读不到就返回 undefined——来源信息只是排查用的注释，不该让插件起不来。
 */
function pluginVersion(): string | undefined {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    return (JSON.parse(raw) as { version?: string }).version
  } catch {
    return undefined
  }
}

/**
 * Cordis 插件入口。
 * @returns 卸载函数：宿主热卸载时逐个注销已注册的工具与路由。
 */
export function apply(ctx: Context, config: PluginConfigInput = {}): () => void {
  // 两个口子走 logLines()：宿主的 logger 方法要靠调用时的接收者，取出来再调会抛（见那个模块的头注释）。
  const { info, warn } = logLines((ctx as { logger?: HostLoggerLike }).logger)

  // 旧默认备份根搬进插件目录，一次就够（见 src/tools.ts 的 adoptLegacyBackupRoot()）。放在
  // resolvePaths() 之前：此后工具与界面拿到的 backupRoot 已经是新位置，旧备份照旧列得出、滚得回。
  const adopted = adoptLegacyBackupRoot(config)
  if (adopted !== undefined) {
    info(
      adopted.ok
        ? `dsh-session-manager：备份根已搬到 ${adopted.to}（原 ${adopted.from}）`
        : `dsh-session-manager：备份根未能搬到 ${adopted.to}，仍留在 ${adopted.from}：${adopted.error ?? ''}`,
    )
  }

  const paths = resolvePaths(config)
  const home = dshHome()
  /*
   * 写远端格子的互斥锁：手动同步、整理远端、删除远端、自动推送、模型工具 sync_sessions 共用这一把。
   * 它们各自在开始前读一次远端、应用时整份重写索引；两件一起跑时后写的会用旧快照盖掉前一个的条目。
   * 锁是进程内的；跨进程（桌面版与 Web 版同时跑）挡不住，那要 WebDAV 的条件写，见 remote-write.ts。
   */
  const remoteWrite = createRemoteWriteGate()
  const disposers = registerTools(ctx, config, { remoteWrite })

  // 项目身份（git remote）只在这里造一份：它有进程内缓存（一个目录只问一次 git），而 /state 是页面的
  // 热路径——每次请求都新建一份等于把缓存扔掉。见 src/shared/repo.ts 的 createRepoLookup()。
  //
  // 同一份缓存也交给同步（手动那条与后台自动推送那条）：一次同步计划要为每个候选目录起三个 git 进程，
  // 而项目身份几乎不变——不共用的话，每开一次同步弹窗就是几十个进程。
  const repoLocations = createRepoLocationCache(createGitRunner())
  const repos = createRepoLookup({ locations: repoLocations })

  info(
    `dsh-session-manager 已就绪：sessions=${paths.sessionsRoot} registry=${paths.registryPath} backups=${paths.backupRoot}`,
  )

  // 关掉的工具在启动日志里点一次名：配置文件里那一节最容易写完就忘，工具清单里少了哪个得有个去处可查。
  const switches = toolsSection(config)
  const off = (Object.keys(TOOL_BY_SWITCH) as ToolSwitch[]).filter((key) => !switches[key])
  if (off.length > 0) {
    info(`dsh-session-manager：按配置没有注册 ${off.map((key) => TOOL_BY_SWITCH[key]).join('、')}（改完要重启才生效）`)
  }

  /*
   * 「上一次同步」那条记录：存在官方的领域存储里（规格与打开流程见
   * src/operations/sync/sync-domain.ts），不再是插件自己拼路径写 state.json。
   *
   * 两条写入口：界面那四条端点（手动按「确认同步」跑的那一趟，见 src/web.ts 的 `syncRun`）与后台
   * 自动那一轮（这个文件下面把它交给 `resolveAutoPushRuntime()`）。读的人一个：`/meta` 里那一栏。
   *
   * storageDomain 是**可选**服务：没有存储的宿主上，同步、备份、迁移这些核心功能照旧，只是页头那枚
   * 状态答不了"上次成没成"。所以它既不进顶层 inject，也不让 apply 等它——先摆一个空手柄，服务到位后
   * 再换成领域那个；交给别处的是转发器，读写时才看当前是哪个手柄。
   */
  let syncRunStore: SyncRunStore = NO_SYNC_RUN_STORE

  /*
   * 自动推送的调度器：**每个宿主只造一个**，挂在插件生命周期上。
   *
   * 为什么不在每个请求里现造：调度器手里有跨轮的状态（"正跑着的是哪一轮"与"连续失败几次"），现造的话
   * 每一轮都从零开始——上一轮还在跑时新的那一轮不会被挡下，界面上也接不上正在跑的进度。造它要解析
   * 配置与凭据，所以是异步的；`apply()` 必须保持同步（宿主会卸载 async apply 里 await 之后注册的
   * 东西），于是这里起一个自持的 promise，端点按需 await 它——`undefined` 表示这个 profile 没配同步，
   * 界面据此说明而不是点一个没反应的按钮。
   *
   * 配置改了不必重启：每次事件来时现读一遍配置（见 `createAutoPushTimer()`）。
   */
  const autoPushPromise: Promise<AutoPushTimer | undefined> = resolveAutoPushRuntime(ctx, config, paths, {
    repoLocations,
    remoteWrite,
    // 后台那一轮跑完也写「上次同步」：页头那枚点的文字不该停在最后一次手动同步。
    recordRun: (run) => syncRunStore.write(run),
  }).then(
    (resolved) => {
      if (resolved === undefined) return undefined
      info(
        `dsh-session-manager 自动推送已就绪：${resolved.timer.enabled() ? '安静 5 分钟后才推' : '当前关闭'}（只推不拉）`,
      )
      return resolved.timer
    },
    (error: unknown) => {
      // 造不起来（凭据服务抛了等）不该拖住整个插件：工具与界面照旧，只是没有后台节拍。
      info(`dsh-session-manager 自动推送未能启动：${error instanceof Error ? error.message : String(error)}`)
      return undefined
    },
  )
  /*
   * 会话事件那一层：本机安静下来才推（`attachAutoPushToSessions()`）。这是自动推送**唯一**的触发源。
   *
   * 两者都挂在同一个 `autoPushPromise` 上：调度器要等配置与凭据解析完才存在，而事件可能在那之前就到
   * （用户刚打开页面就发了一轮）。所以这里同样"先拿着 promise"，到位之后再把监听接上——接晚了不会丢
   * 这一轮，用户接着写的下一轮马上就会触发。
   *
   * 卸载顺序是先摘监听、再停调度器：摘晚了会有事件在 `stop()` 之后进来（`touched()` 那时已被 `stopped`
   * 挡住，不会有事，但先摘更干净）。
   */
  const detachSessions: Promise<(() => void) | undefined> = autoPushPromise.then(
    (timer) => (timer === undefined ? undefined : attachAutoPushToSessions(ctx, timer, info)),
    () => undefined,
  )
  ctx.effect(() => () => {
    void detachSessions.then((detach) => detach?.())
    void autoPushPromise.then((timer) => timer?.stop())
  }, 'dsh-session-manager: auto-push timer')

  // 与 webServer 同一种写法（见下面那段）：子 fiber 等 storageDomain，服务晚于本插件到位也补得上，
  // 而且这里不会因为属性读取没声明 inject 而抛。
  ctx.inject(['storageDomain'], (storageCtx: Context) => {
    const storageDomain = (storageCtx as { storageDomain?: SyncDomainFacility }).storageDomain
    if (storageDomain === undefined) return
    void openSyncRunStore({ storageDomain, ctx: storageCtx, home, warn }).then(
      (store) => {
        if (store !== undefined) syncRunStore = store
      },
      // openSyncRunStore() 自己吞掉所有失败；这里只是别让这个 promise 悬着。
      () => {},
    )
  })

  // Web 端点用 `ctx.inject` 开一个子 fiber 去等 webServer，而不是在 apply 里直接读 `ctx.webServer`：
  // 一是属性读取要求本 fiber 声明过 inject（那会把插件变成硬依赖），二是子 fiber 顺带解决顺序问题
  // ——webServer 由另一个 bundle 提供，晚于本插件到位时路由会在它到位后补挂，而不是永远缺席。
  ctx.inject(['webServer'], (webCtx: Context) => {
    const webServer = (webCtx as { webServer?: WebServerLike }).webServer
    if (webServer === undefined || typeof webServer.register !== 'function') {
      info('dsh-session-manager：webServer 形状不认，界面端点未挂')
      return
    }
    // 上一次同步的结论存在官方领域存储里（见 src/operations/sync/sync-domain.ts）：进程重启之后，
    // 页头那枚同步状态还答得出"多久以前、成没成"。存储服务缺席时 syncRunStore 是空手柄，页面退回
    // "配没配"那一句。读写都在这里注入，web.ts 既不认识 Cordis，也不认识领域。
    const dispose = registerWebRoutes(webServer, {
      paths,
      decodeAll,
      pluginVersion: pluginVersion(),
      remoteWrite,
      syncRun: {
        read: () => syncRunStore.read(),
        write: (run) => syncRunStore.write(run),
      },
      // 与 `/state` 共用一份"目录 → 项目身份"的 git 缓存（见上面 `repoLocations`）。
      repoLocations,
      // "迁移何时生效"要读宿主服务（workspaceRegistry、sessionPersistence），那件事只在这里做得了。
      // 交出的是**探测**而不是结论：执行过的那些由编排层按实际结果报（见 src/shared/host/take-effect.ts）。
      hostRegistry: () => hostRegistryPort(ctx),
      // 应用（迁移 / 导入 / 拉取）之后要请宿主把那些会话的列表元数据折出来：侧边栏的名字不来自日志，
      // 宿主只在"活的会话"时写那份检查点（见 src/shared/host/checkpoint-warm.ts）。同样是**探测**不是结论。
      hostCheckpoints: () => hostCheckpointPort(ctx),
      // 同理：目录选择器是"桌面对话框"还是"页面内浏览"，只有宿主自己知道。
      pickerKind: () => directoryPickerKind(ctx),
      // 附件库（`ctx.attachments` 的两个 host-path 方法）：导出把对象收进包、导入与同步拉取把它落进
      // 本机附件库。同样是**探测**：没有这个服务就是"只带日志"，与升级前一致。
      attachments: () => attachmentPort(ctx),
      // 归档与取消归档是宿主的能力（`workspaceRegistry`，Web profile 才有）：这里把两个方法收成
      // 端口交出去，`src/web.ts` 因此仍然只认一个形状、不认识 Cordis。服务缺席返回 undefined，
      // 界面据此禁用那两个按钮并说明原因。
      registryOps: () => archiveOps(ctx),
      // 重新生成名称要读宿主那套名称服务（`sessionTitle` + `sessions` + `sessionQuery` +
      // `sessionPersistence`），只有这里能探测；缺任何一件就返回 undefined，界面据此禁用按钮。
      titleRefresh: () => titleRefreshPort(ctx),
      // 删除交给宿主的官方接口；缺席时预览直接说明这个宿主删不了。
      sessionDeletion: () => sessionDeletionPort(ctx),
      // 宿主内存里还开着的会话：迁移跳过，删除预览里提醒会先停下。
      liveSessionIds: () => liveSessionIds(ctx),
      // WebDAV 同步：运行时按需造（每次请求重新解析密码引用），/state 只看非敏感的那几个字段。
      sync: () => syncRuntime(ctx, config),
      syncInfo: () => describeSyncConfig(config),
      // 自动推送的调度器（见上面那段）：界面靠它当场跑一轮、也靠它报"后台在跑吗"。
      autoPush: () => autoPushPromise,
      // 界面把"本机路径"那一格换成项目身份（git remote）时读它；找不到身份就退回路径。
      repos,
    })
    info(`dsh-session-manager 界面端点已挂：${API_PREFIX}`)
    return dispose
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载期忽略单个注销失败
      }
    }
  }
}
