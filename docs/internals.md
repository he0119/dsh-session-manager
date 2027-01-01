# 内部设计

用法看 [README](../README.md)，界面与样式的完整规格看 [design.md](design.md)，目录结构与逐文件职责看
[development.md](development.md)，发布看 [releasing.md](releasing.md)。

每条决策的依据、被否决的备选方案与代价都在 [.agents/notes/](../.agents/notes/AGENTS.md) 下，下面按主题
指过去。这份文件只做这件事：它是入口，不是第二份笔记。

## 迁移是怎么成立的

- [迁移会话是三件事同时改](../.agents/notes/implemented/architecture/2026-09-27-migration-rewrites-three-things.md)：
  宿主没有「移动一条会话」的 API，改 header 的 `cwd`、移动日志目录、改注册表缺一不可。
- [启动不变式违反就报错，不降级](../.agents/notes/implemented/architecture/2026-09-27-startup-invariants-fail-fast.md)：
  宿主启动时校验的那几条，本插件在写前与写后各验一次。
- [有损的 projectKey 会撞名，动手前先查](../.agents/notes/implemented/architecture/2026-09-27-lossy-project-key-collision.md)：
  `C:\x\y` 与 `C:\x-y` 编码结果相同，宿主的 `realpath` 检查抓不到。
- [目标目录要写成宿主存的那个拼写](../.agents/notes/implemented/bug-fix/2026-10-04-landing-directory-is-the-hosts-spelling.md)：
  宿主按 `fs.realpath` 归一后的字符串找「这个目录的工作区」，另一种拼写（git 给的正斜杠、手输的
  结尾分隔符）会给同一个目录多建一个工作区；归一在计划那一层，`planSync` / `planImport` /
  `buildRelocationPlan` 三个入口共用 `canonicalDir()`。
- [只重写第一个 frame](../.agents/notes/implemented/architecture/2026-09-27-only-the-first-frame-is-rewritten.md)
  与[写侧不依赖压缩器](../.agents/notes/implemented/architecture/2026-09-27-write-side-has-no-compressor.md)：
  改写只动首帧，而首帧由本包手写一个 raw block 帧；只读的内容指纹另走一条只解首帧前缀的浅路，产出
  与严格路逐字节相同。
- [生效模式如实探测，不假装即时生效](../.agents/notes/implemented/architecture/2026-09-27-effect-mode-tells-the-truth.md)
  与[改完注册表把活儿交给宿主自己做](../.agents/notes/implemented/architecture/2026-10-05-hand-the-change-to-the-host.md)：
  `src/shared/host/take-effect.ts` 拿到宿主那套动作（`hostRegistryPort()`：先按磁盘刷 header 缓存，再复用 / 新建
  工作区、逐条先摘后挂、删空工作区）就把改动交给它自己做，拿不到就如实说这次改动需要重启 DSH。被
  回退的那条路（重挂加载条目）留在[否决记录](../.agents/notes/rejected/architecture/2026-10-05-reload-the-workspace-entry.md)里。
- [宿主持着的会话不搬，但要说出来](../.agents/notes/implemented/bug-fix/2026-10-08-live-sessions-cannot-move.md)：
  `ctx.sessions.list()` 里那条（活的）会话还带着写句柄和旧 `cwd` 的内存 header，日志不能搬；计划层
  因此按 `MigrateDeps.liveSessionIds()` 把它们摘出去，`liveSkipped` 一路报到工具返回值与界面，点名点到
  它们、或整个来源都活着时按 problem 拒绝。宿主没接住那一步时，这次算好的注册表整份写回文件
  （`restoreRegistry()`），"重启后一致"才成立。
- [宿主不认的登记不算成员，搬完剩下的要说出来](../.agents/notes/implemented/bug-fix/2026-10-08-stale-registrations-do-not-hold-a-workspace.md)：
  `reHome()` 判"源工作区被搬空了吗"按**认领**算（悬空登记不算数，并在同一次里顺手摘掉），只剩侧边栏
  不显示的会话时那块工作区留着——`strandedSources` 是结构，给模型的那段文字由 `report.ts` 渲染
  （`strandedLines()`），界面按同一份结构自己拼；两边都不靠对方那份措辞。
- [生效提示先说在事前，且只在需要重启时说话](../.agents/notes/implemented/architecture/2026-10-06-restart-notice-up-front-and-only-on-bad-news.md)：
  `/sync` 与 `sync_sessions` 的预览一律按探测回答"执行时会不会需要重启"（迁移那条路本来就是），界面在
  确认弹窗里先说、应用后只在需要重启时留一条 warn 横幅；长解释只在说明弹窗的 FAQ。

## 文件格式与搬运

路径、字段与应用前的校验写在 [formats.md](formats.md)；这一节只列决策。

- [多帧 zstd 变成启动期硬失败](../.agents/notes/implemented/bug-fix/2026-09-27-multiframe-zstd-is-a-hard-failure.md)：
  只解首帧会静默丢掉整个会话，所以解码器由调用方注入、装配时先验守卫。
- [.dshsess 是一条 gzip 流，不是 tar](../.agents/notes/implemented/architecture/2026-09-27-dshsess-is-one-gzip-stream.md)：
  容器的形状与应用前的四道校验。
- [会话包要把附件对象一起带走](../.agents/notes/implemented/feature/2026-10-13-bundles-carry-attachment-objects.md)：
  日志里只有引用、字节在宿主附件库里，所以包得自己带上那几个对象（v2 起），接口缺席时按"只带日志"降级。
- [同步的附件对象走远端一个共享目录](../.agents/notes/implemented/feature/2026-10-16-sync-carries-attachment-objects.md)：
  同步的包只带日志，对象走远端 `attachments/` 那份内容寻址的共享目录；手动同步还补对象（本机缺的取回、
  远端缺的传上），接口缺席时整块不参与。
- [动作之后先改那几行，不等整库快照](../.agents/notes/implemented/architecture/2026-11-11-actions-patch-the-list-first.md)：
  归档 / 删除 / 迁移 / 重算名称的成功响应里就写着改了哪几条，先按它改（`statePatch.ts`），整库快照随后
  在后台覆盖；订阅处只认换了对象的快照，免得旧快照把补丁盖回去——「取消归档」一条的标签 1.97 s → 0.87 s。
- [进度块四行归位：计数在条上面，条目退出主色](../.agents/notes/implemented/bug-fix/2026-11-10-progress-block-rhythm.md)：
  四行由容器的 `gap: 6px` 定节奏（`<p>` 外边距归零，否则间距由浏览器默认 1em 决定、忽松忽紧）；进度
  横幅头部补状态点 + 一句标题，描边与留白照卡片那一档。
- [正文那一层自己要留块间距](../.agents/notes/implemented/bug-fix/2026-10-16-inner-blocks-need-their-own-gap.md)：
  `.dsm-root` 那份 16px 只作用于直接子元素；宽弹窗换成了 `.dsm-workBody`、自己带同一档 `gap`——不写
  这一条相邻两张卡片实测间距 0px。
- [动作行里的动作带边框](../.agents/notes/implemented/bug-fix/2026-10-16-actions-carry-their-frame.md)：
  变体按角色分：会动数据的动作走 `outline`（卡片动作行）/ `primary`（这一页的主动作），不动数据的工具
  保持缺省的 `ghost`——原来按"写不写磁盘"分，一条动作行看着就是一段灰字。
- [文件对象要带上它的名字](../.agents/notes/implemented/bug-fix/2026-10-16-file-objects-need-their-name.md)：
  文件在本机是 `files/<sha 前两位>/<sha>/<名字>`（图片没有名字），所以引用与包清单都要带着它，缺了算不出
  路径、整包按坏包拒掉。
- [导入只跳过，不覆盖](../.agents/notes/implemented/architecture/2026-09-27-import-skips-never-overwrites.md)：
  冲突只报告，应用先写 `.part` 再 rename。
- [产物证据分层，并做两道收窄](../.agents/notes/implemented/architecture/2026-09-27-artifact-evidence-layers.md)：
  权威证据与启发式候选、存在性求交、嵌套剪枝。
- [迁移只有一份编排，两个入口](../.agents/notes/implemented/architecture/2026-09-27-one-orchestration-two-entrances.md)：
  工具与设置页调的是同一个 `runMigration()`。
- [删掉离线 CLI](../.agents/notes/implemented/simplification/2026-09-28-retire-the-offline-cli.md)：
  少一份对外契约，离线能力该另起一个不依赖宿主进程的入口。

## 跨机器同步

- [WebDAV 同步是运输层，只增不覆盖](../.agents/notes/implemented/feature/2026-10-01-webdav-sync-is-a-transport.md)：
  远端只放包与索引（一机一格），应用复用导入那条编排；密码只放引用，值进 DSH 的凭据。
- [两边都有同一个 id 时择新，空白会话不搬](../.agents/notes/implemented/feature/2026-10-04-sync-picks-the-newer-copy.md)：
  按内容与宿主的最后活动时间（提问与消息两枚钟里晚的那枚）择新，远端那份赢时先备份（`kind: replace`）再换；空白会话不上传，并从
  自己那格的索引里撤下。
- [两边各自写过时先看差异，这一页只读](../.agents/notes/implemented/feature/2026-10-16-both-wrote-gets-a-diff-view.md)：
  `diverged` 与那几个"一份会顶掉另一份"的结论各带一枚「看差异」：`GET /sync-diff` 取回远端那一个包、
  逐行比原始日志，header 单独比，结论分成 same / 续写 / 真分叉三类；一个字节都不写。
- [两边各自写过时挑一份当正本，另一份落成新会话](../.agents/notes/implemented/feature/2026-10-16-adjudication-keeps-one-branches-the-other.md)：
  落成新会话怎么落：新 id、最新一条标题带「原标题 · 来自 <机器> <时刻>」的来源标记（改最后一条标题，
  不插事件）；走的是导入那条编排。现在只有「两份都保留」那一档会走它，三档见下一条。
- [裁决分三种：选单边只留一份，两份都留才落新会话](../.agents/notes/implemented/feature/2026-11-14-single-side-drops-the-other.md)：
  差异页改成三枚（只保留本机 / 只保留远端 / 两份都保留）；`keepLoser` 只在第三档置位，原 id 归最后
  活动时间更晚的那份，判不出或远端写不进去地时归本机。
- [落成新会话的标记标题不能打乱事件 seq](../.agents/notes/implemented/bug-fix/2026-10-18-branch-title-keeps-seq-dense.md)：
  标记不能插在最后一条标题之后（后面的 `seq` 会错位，宿主读成 torn JSONL）；改最后一条标题的
  `data.title`，没有标题时才追加到末尾，并校验事件 `seq` 与位置一一对应、标题事件满足 v4 形状。
- [远端第一层是插件自己的命名空间](../.agents/notes/implemented/architecture/2026-10-02-remote-namespace-is-the-plugins.md)：
  `url` 之下固定一层 `dsh-session-manager/`，机器格直接放在里面（逐层 MKCOL 自建），于是 `url` 可以是
  服务器根。
- [远端建目录在同一次同步里只发一轮](../.agents/notes/implemented/simplification/2026-10-07-mkcol-once-per-client.md)：
  客户端实例里记下已确认存在的层级，一次推送的 MKCOL 从「每个文件两行」降到最多两行。
- [同步配置在页面里就地可改，只有 sync 是活字段](../.agents/notes/implemented/architecture/2026-10-01-sync-config-is-live-in-the-page.md)：
  表单读写 profile 那份配置文档，路径映射按行增删（远端 cwd 那一栏带上次预览见过的候选），三个路径
  字段刻意不做成活的。
- [应用时把「当前工作目录」里的旧机器路径一起改写](../.agents/notes/implemented/bug-fix/2026-11-13-imported-working-directory-paths.md)：
  宿主拿 `working-directory/change` 的最后一个值当会话的当前工作目录，并要求它在本机是绝对路径——
  别的机器（别的系统）的写法会让投影失败、整条会话读不出来。导入应用与 `repair_session_paths` 只改
  那几行「本机不认」的值，比对时两边归一成占位符，于是"只差这条路径"的两份仍算同一份。
- [同步没做到的那几条要点得出名字](../.agents/notes/implemented/bug-fix/2026-11-13-sync-leftovers-are-pointed.md)：
  `problems` 只是几句汇总，界面从来没渲染过它们——状态变黄之后用户拿不到"哪条、为什么"。现在宿主由
  计划里的 `skip` 行（`identical` 与"缺映射"除外）衍生一份点名版（带会话 id）落进那条同步记录，
  弹窗里那张「上次同步」列全，带 id 的能一键把列表筛到它；页头那枚只报条数（见
  [提示缩成一句那篇](../.agents/notes/implemented/simplification/2026-11-14-sync-chip-tooltip-one-line.md)）。
  附件对象那一头（本机与远端共享库里都没有的那些）走同一条路：数留在汇总那句里（`: 涉及 N 条会话`），
  逐条会话各占清单一行。从别处导入的会话（`deepseek-chat-export`）除外：它们引用的非图片文件是导入器
  算出来的合成引用，没有字节可等，不报也不点名（见
  [导入会话的合成附件引用不算「缺附件」](../.agents/notes/implemented/bug-fix/2026-11-17-imported-sessions-skip-their-missing-attachments.md)）。
- [同步时可以按工作区排除](../.agents/notes/implemented/feature/2026-12-22-exclude-workspaces-from-sync.md)：
  `sync.excludeWorkspaces` 里的目录（含子目录）下的会话不推、不拉、不整理、不补附件，别的机器删掉
  它们也不会连带删本机这份；判定看的是**落地目录**（拉取一侧比映射之后的本机目录），路径按段比、
  大小写按平台折叠。被排掉的会话单独记 `excluded`，既不算空白会话，也不算这一趟"没做到"。排除不撤
  已经交出去的那份：自己索引里的条目与包留着，别的机器照旧拉得到上次同步的版本。
- [删除跟着墓碑走](../.agents/notes/implemented/feature/2026-11-15-deletion-travels-with-the-tombstone.md)：
  删除原来只删本机，远端各机器格子里那份还在，下一次同步就把它当「远端有、本机没有」重新拉回来。
  现在删除可以连远端一起删（删自己那一格的包），并在自己那份索引里留一条删除记录（`deleted`）；
  同步据此不拉比它旧的副本，让别的机器把自己那份（比它旧的）跟着删掉，而比它更新的那份保留并重推
  （谁更新谁赢，同时把那条墓碑摘掉）。
- [会话在远端哪几处，界面一次刷新读一次](../.agents/notes/implemented/architecture/2026-11-15-remote-placement-read-once-per-refresh.md)：
  右栏多一格「远端」：`GET /remote` 一遍读齐每台机器 `index.json` 里的位置（机器、包路径、字节、最后
  活动时间），界面一次刷新读一次、整份留在页面这一层，右栏只是查表；某台机器没读到时不说"远端没有"。
- [补附件对象不再整库解压日志](../.agents/notes/implemented/bug-fix/2026-11-14-sync-attachment-scan-blocks-the-host.md)：
  补对象那一步原来每次手动同步都把本机日志整库解开扫一遍（1.2 GB 实测 144 秒、主线程不让出，DSH
  整个卡住）。现在索引条目里带着附件清单（`attachments`），只有缺席的老条目才扫一遍并补写；扫描分块
  解压、块间让出，逐条报 `attachScan`；同一份文件的结果按 `size + mtime` 缓存。
- [同步跑着时点状态栏那格，看到的是进度](../.agents/notes/implemented/bug-fix/2026-11-14-sync-panel-opens-at-progress.md)：
  那格点开的弹窗原来停在面板段（只有「上次同步」和一枚按不动的「同步」），看不出这一趟在做什么。
  现在按"这一页走到哪 + 宿主那边跑没跑"决定段落（`operations/sync/syncStage.ts`）：跑着时直接是应用段（进度块），
  跑完回到面板段；认领来的那一趟没有逐条事件，改说那句"这一页看不到逐条进度"。
- [迁移、差异与导出不再整份解压 / 压缩日志](../.agents/notes/implemented/bug-fix/2026-11-14-long-ops-stop-blocking-the-host.md)：
  迁移改写与复核原来为一个 header 付四次整份解码（单条 16.8 MB 的日志 9.9 秒），差异页两边各整份解一次
  （3.1 秒），导出在主线程序列 gzip（52 MB 1.1 秒）。现在改写只解首帧、复核只读 header、差异走分块解压、
  导出把读与压缩放进线程池；扫库按 size+mtime 记住首帧，文件在记录那一秒之前就安静下来才复用（见
  [判据](../.agents/notes/implemented/bug-fix/2026-11-30-scan-caches-judge-freshness-by-file-time.md)）。
- [异步化的边界是阻塞预算](../.agents/notes/implemented/architecture/2026-11-17-blocking-budget.md)：
  不追求“所有 I/O 都异步”：10 毫秒内的小 JSON / 单次 stat / 短小的原子写继续同步；超过 50 毫秒
  的整份读写、解压、扫库要异步或分块让出，超过 200 毫秒必须处理。worker 只用于“纯 CPU、超过
  200 毫秒、结果很小/能零拷贝或直接写文件、不依赖宿主对象”四道门全过的场景；它不保证 UI 不卡。
- [模型工具各自能在插件配置里关掉](../.agents/notes/implemented/feature/2026-10-24-tool-switches-in-plugin-config.md)：
  `tools` 那一节一个键对一个工具，只有显式 `false` 算关；关掉是**不注册**，所以模型那份清单里看不到
  它。不是活字段，改完要重启宿主。
- [跨机器的项目身份是 git remote](../.agents/notes/implemented/feature/2026-10-01-project-identity-is-the-git-remote.md)：
  索引记身份与仓库内相对路径，落 `本机仓库根 + 相对路径`；显式映射优先，认不出来就跳过并点名仓库。
- [工作区组头只摆名字与一枚主机标签，项目身份与本机路径进悬浮提示](../.agents/notes/implemented/feature/2026-10-04-workspace-shows-project-identity.md)：
  列表与同步弹窗的组头、目录字段的候选面板（迁移的目标与导入的目标目录，见
  [目录字段那篇](../.agents/notes/implemented/architecture/2026-10-07-directory-field-picks-from-a-panel.md)）
  共用 `planRows` 的称呼规则（组头与面板只摆名字 + 一枚主机名标签，路径与条数退到第二行与悬浮提示；
  只有一行可用的值控件里身份与路径都在文本里），身份由 `/state` 的 `repos` 报来（注入的入口带进程内缓存）。
- [同步预览按项目分组](../.agents/notes/implemented/feature/2026-10-04-sync-plan-groups-by-project.md)：
  三张表各自按项目目录分组，路径在组头说一次，行里只剩动作、会话名与大小。
- [确认之后照着预览那份数据应用](../.agents/notes/implemented/architecture/2026-10-11-sync-confirm-reuses-the-preview.md)：
  预览算出来的计划连输入一起留下（`SyncPrepared`），响应带回 `planId`，确认那次照它应用；输入那套设置、
  本机的代次文件、投影缓存那两件事、要覆盖的那几条是否还活着、远端索引有一处对不上就从零重算。
- [同步关掉窗口之后接着跑，回来还看得见](../.agents/notes/implemented/feature/2026-10-21-sync-keeps-running-when-the-window-closes.md)：
  应用那一趟的状态搬到模块级（`src/client/operations/sync/syncJob.ts`）：忙碌时弹窗那枚「取消」换成「转到后台」，
  进度与结论改在状态栏那一格报、点它回到同一扇窗（开别的弹窗、关掉窗口再回来都还在）；刷新之后从面板那条唯一的长连接
  （`GET /panel/events`）上认领还在跑的那一趟。宿主那边同一时间只允许一趟应用（第二趟 409）。自动推送
  那一轮同理：调度器记下"正跑着的那一轮"（`AutoPushTimer.status()`）并把之后的每条进度推给订阅者
  （`subscribe()`），面板连接把每一条都转给页面——后台那一轮不管是自己跑的还是手点发起的，横幅与
  「正在自动推送…」都能一帧不应用接上，不必点一下才吃一句"上一轮还在跑"。

  这一页现在只有**一条**长连接（[一条连接看完这一页](../.agents/notes/implemented/architecture/2026-10-21-one-stream-for-the-whole-panel.md)）：
  宿主事实、扫库进度、整库清单、应用那一趟、自动推送那一轮、以及"库变了"的重读通知都从它来，原来
  那几条一次性状态端点与"在跑才开"的小流都不在了。
- [自动推送只往远端推](../.agents/notes/implemented/feature/2026-10-14-auto-push-is-push-only.md)：
  后台跑一轮，计划里摘掉拉取与"覆盖本机"那几类，所以它不覆盖、不备份、不写注册表、也不请宿主折
  检查点；开关是活字段，每次事件来时现读一遍当前配置。
- [自动推送只在写完一轮之后推](../.agents/notes/implemented/simplification/2026-10-21-auto-push-only-after-a-turn.md)
  （原先那两个触发源的分工见[上一篇](../.agents/notes/implemented/architecture/2026-10-14-auto-push-follows-turn-end.md)）：
  兜底的定时器与"隔多久跑一次"那个旋钮一起删了——什么时候推完全由宿主报的会话事件决定；`AutoPushSkip`
  因此只剩 `disabled` / `busy` / `idle`。代价是事件层够不到的三类（别的机器推到远端的、DSH 没开着时
  写下的、事件层漏了）要等用户手点一次「立即推送一次」才带上去。空闲窗口见下一条。
- [自动推送等安静 5 分钟再跑](../.agents/notes/implemented/bug-fix/2026-10-22-auto-push-waits-for-quiet.md)：
  窗口从"最后一个 `turn/end` 之后 10 秒"改成"最后一个会话事件之后 5 分钟"，且**每个**会话事件都重置
  它（不只是 `turn/end`）：一轮整库推送在千条量级的库上实测 20～90 秒、上行几十 MB，每一轮都跑就等于把
  这段重活儿插在用户下一次说话中间。冲盘仍只在 `turn/end` 那一次。
- [内容判据不占主线程，同一对不重算](../.agents/notes/implemented/bug-fix/2026-10-21-content-relations-off-the-main-thread.md)：
  「两边各自写过」那些对要读整份日志判谁是谁的前缀，原来是一整份同步解压 + 同步读文件，一对大日志
  就能把宿主主线程按住一两秒；现在包走线程池的 `readBundleAsync()`、日志走分块让出的
  `decodeLogTextChunked()`，判出来的关系再按两边全部代次的哈希记进 `contentRelationCache`，两边都没
  再动的那一对第二轮不再从远端重取。
- [设置页用官方表单组件](../.agents/notes/implemented/bug-fix/2026-12-26-settings-page-uses-the-official-form.md)：
  外框与单值字段用官方 `SettingsForm` 那一套，不给输入框写固定宽度，手机上标签才不会被挤成一字一行。
- [配置在插件页，侧栏那一页做事](../.agents/notes/implemented/architecture/2026-11-12-config-on-plugin-page.md)：
  「会话管理」两个落点：侧栏那页（`main` + `sidebar.panellist`，同 id 配对）做事，标题右边一枚
  「设置」跳到插件页，配置挂 `plugins.bundle.config`（按包名作键），其中有「同步」一节。
  分法照官方 `dsh-context`。
- [整理远端只清自己那一格](../.agents/notes/implemented/feature/2026-11-12-sync-tidy-own-cell.md)：
  同一条会话常在两格里各有一份（本机实测 1417 条里 1066 条如此）。应用时勾「顺手整理远端」只删**自己
  那一格**里多余的包：另一格更全的、或一模一样的（一样时留格子名最靠前的那格，两台机器算出来同一份，
  不会互相删）；两边各自写过的不动。写索引之后再删包，孤儿包顺手清。
- [远端两格副本同代次时更长的赢](../.agents/notes/implemented/bug-fix/2026-11-12-sync-merge-prefers-longer-cell.md)：
  同一 id 在多台机器的格子里都有副本时，`readRemoteLibrary()` 原来在"同代次、内容不同、活动时间也读
  不到"时按格子名排序取第一个——格子名与谁更新无关，于是续写过的那份永远被旧副本盖住，每轮预览都
  叫「重推刷新」。现在先比最高代次的字节数（日志只追加，更长就是续写过的）。
- [同步预览不再每轮重问 git、重算全库指纹](../.agents/notes/implemented/architecture/2026-11-10-sync-preview-reuses-git-and-fingerprints.md)：
  目录 → 项目身份与文件内容指纹都按进程缓存（后者按 `size + mtimeMs` 失效），入口造一份交给 `/state`、
  手动同步与自动推送共用：同一份库上预览 8.7 s → 1.5～2 s。
- [改一次裁决只重算计划](../.agents/notes/implemented/architecture/2026-11-12-replan-on-decision.md)：
  弹窗里每点一次「以本机为准 / 以远端为准」，原来重走一遍 `prepareSync()`（预览 2.1 s）；现在带着
  `planId` 回来，宿主用预览留下的输入（本机清单、远端索引、项目身份、内容指纹、那几对的内容关系）只
  跑一遍纯计划计算（`replanPrepared()`），几十毫秒。
- [WebDAV 报错带上服务器原话](../.agents/notes/implemented/bug-fix/2026-12-21-dav-errors-quote-the-server.md)：
  失败时只有状态码分不清"远端少了目录"与"请求落到了别的机器"，`dav.ts` 的 `failureMessage()` 在
  状态后面接上 `replySnippet()` 从正文取的至多 160 个字（只读前 4 KB）。
- `src/operations/sync/dav.ts` 是那四种方法与 Basic 鉴权（含宽容的多状态响应解析），`src/operations/sync/index.ts` 是索引与远端布局，`sync.ts` 是计划与应用：
  界面那条路是 `prepareSync()` 算计划并把输入留下、确认时 `syncPrepared()` 照它应用（`planId` 指认
  宿主手里那份），`src/operations/sync/tool.ts` 的 `sync_sessions` 走单次调用那条（`runSync()`）。自动推送是同一个
  计划层上的第三条路：`runAutoPush()` 用 `pushOnly` 算一份只推的计划（`narrowToPushOnly()` 把
  `skip` 里那些"本机会被远端顶掉"的行摘出去，拉取整表清空），没有预览与确认那一步，没得推时也落一次
  空计划把本机那格索引收窄；`createAutoPushTimer()` 手里只有安静窗口一个计时器、没有周期唤醒，开关是
  活字段（关掉不必重启），`src/operations/sync/runtime.ts` 的 `resolveAutoPushRuntime()` 是它唯一的接线（宿主造一个挂在
  插件生命周期上，`GET /auto-push` 端点用同一个，用户手点那一次就是直接 `tick()`）。
- **自动推送唯一的触发源是"本机安静下来"**：`src/operations/sync/runtime.ts` 的 `attachAutoPushToSessions()` 订阅
  `session/event`，**每个**事件都把 `AutoPushTimer.touched()` 叫一下（只重置计时、不读盘）；只有
  `turn/end` 那一次先 `await ctx.sessions.flush(session)` 再叫——推送读的是磁盘字节，别的种类冲盘是白费。
  `touched()` 起/续的是 `AUTO_PUSH_QUIET_MS`（5 分钟）那个安静窗口，所以用户连着写、或者后台还有活儿
  在跑的时候一次都不推，停手满 5 分钟才推一轮。没有兜底的定时器：删掉的理由与代价见[那篇笔记](../.agents/notes/implemented/simplification/2026-10-21-auto-push-only-after-a-turn.md)；
  窗口为什么是 5 分钟见[这篇](../.agents/notes/implemented/bug-fix/2026-10-22-auto-push-waits-for-quiet.md)。
  **为什么 `turn/end` 之后必须显式冲盘**：宿主的 checkpoint 策略只在模型请求、工具派发、agent
  步进三处 flush，`turn/end` 不在其中（它的注释明说读存储的消费者自己冲），而推送读的是磁盘字节——少
  这一步推送出去的会是一份缺最后几步的半截会话。正解就是契约点名的那个入口 `ctx.sessions.flush(session)`
  （不要自己 `ctx.parallel('session/flush', …)`）；它失败只当"这次读得更旧"，照旧推，别把异常抛进宿主
  的事件派发。

## 什么算一族

- [族的那条边只有子智能体，分叉不算](../.agents/notes/implemented/architecture/2026-09-30-only-subagent-edges-are-family.md)：
  判据是 `parentSession` 加 `origin === "subagent"`；只有删除另外带上侧边对话，与宿主的删除范围一致。
- [点名父会话时子智能体跟着走](../.agents/notes/implemented/architecture/2026-09-28-naming-a-parent-takes-the-family-along.md)：
  迁移、删除、归档、导出四条路按族展开。
- [子智能体不能被单独操作](../.agents/notes/implemented/architecture/2026-09-30-subagents-cannot-be-operated-alone.md)：
  单独点名一律拒并指名父会话，孤儿除外。
- [子智能体缩进到父会话的下一级](../.agents/notes/implemented/architecture/2026-09-30-subagents-indent-under-their-parent.md)：
  旧版按组缩进（「会话」页平铺之后不再适用），今天只在删除 / 迁移的预览清单里还这么画。
- [子智能体折在父会话下面](../.agents/notes/implemented/feature/2026-11-14-subagents-fold-under-their-parent.md)：
  默认收起、父行挂折叠标记，条数只数顶层会话。

## 列表、筛选与分组

- [列整库的分页按目录分组](../.agents/notes/implemented/architecture/2026-09-27-group-by-directory-not-workspace.md)：
  分组键是 `cwd`，工作区名称只是路径的标签。今天还分组的是「传输」页与同步预览；「会话」页改成平铺
  表格（项目是一列）+ 左侧项目树（项目与筛选、整组勾选），见
  [全宽工作台那篇](../.agents/notes/implemented/architecture/2026-11-12-session-page-is-a-full-width-workbench.md)。
- [「未分组」就是外壳那一组](../.agents/notes/implemented/bug-fix/2026-09-28-ungrouped-means-the-sidebar-group.md)：
  一个名字一个定义，三处读同一个结论。
- [「认领」是宿主那份成员表](../.agents/notes/implemented/bug-fix/2026-10-04-accounted-means-the-hosts-membership.md)：
  注册表里登记过、库里也真有这条会话才算，会话的 `cwd` 不参与——判据只在 `src/shared/accounting.ts`
  写一遍。
- [搬走的会话改为跟随目标工作区的环境](../.agents/notes/implemented/architecture/2026-12-24-moved-sessions-follow-the-target-environment.md)：
  迁移与导入在日志末尾补一条 `environment/change`，同步不补。
- [回滚 0.3 的备份时先换成版本 3](../.agents/notes/implemented/bug-fix/2026-12-24-old-registry-backups-are-converted.md)：
  认不得的版本在搬任何文件之前拒绝。
- [迁移的源就是你勾的那些会话](../.agents/notes/implemented/architecture/2026-10-13-source-is-what-you-tick.md)：
  勾选就是源（可以跨目录），目标目录在弹窗里选一次，**没有独立的迁移页**（那枚「迁移」挂在列表的
  动作行上）；`from` 参数与 `includeUnowned` 开关一并删掉。
  它取代的两条留在否决记录里：[源永远是一个目录](../.agents/notes/rejected/simplification/2026-10-13-ungrouped-is-only-a-label.md)、
  [「未分组」当独立来源](../.agents/notes/rejected/architecture/2026-09-27-unowned-is-a-migration-source.md)。
- [迁移排除侧边栏不显示的会话](../.agents/notes/implemented/architecture/2026-09-28-migration-excludes-what-the-sidebar-hides.md)：
  三条隐藏理由的输入来源、界面上"能勾"与"搬得走"分开管，与「读不到就按会显示处理」。
- [列整库的分页共用一份列表实现](../.agents/notes/implemented/simplification/2026-09-28-one-list-for-the-whole-library.md)：
  共用边界划在一行的解剖结构与列表的框上；今天接这条线的是页面上的列表与导出清单。
- [筛选按「它是什么」判](../.agents/notes/implemented/architecture/2026-09-28-filters-read-facts-not-labels.md)：
  读原始事实，不读 `hidden`；「未分组」是唯一例外。
- [折叠只改「画不画」](../.agents/notes/implemented/architecture/2026-09-28-collapsing-changes-only-the-drawing.md)：
  收起来的是显示，不是「算不算」。这条现在作用于「传输」页：会话页平铺之后没有组头与折叠。
- [两级在一眼之内分得开](../.agents/notes/implemented/architecture/2026-09-27-two-levels-in-one-glance.md)：
  底色 / 缩进 / 字号 / 图形四层。
- [标题来自日志事件，id 退到悬浮提示](../.agents/notes/implemented/architecture/2026-09-27-session-title-comes-from-an-event.md)：
  投影缓存优先，解日志只读开头 256 KB。
- [扫描时每样东西只读一次](../.agents/notes/implemented/architecture/2026-10-19-scan-reads-each-thing-once.md)：
  日志只读开头 64 KB（解不出合法 header 才退回整份）；每条会话的投影记录在扫描时读一次，标题、空白判据
  与同步的两枚活动时间都从这一份取。
- [库没变时复用上一次的扫描结果](../.agents/notes/implemented/architecture/2026-10-19-reuse-scan-results-between-refreshes.md)：
  指纹是目录清单加每个日志与投影缓存文件的 `size`/`mtimeMs`；粗粒度时间戳下的漏判由 racy 窗口兜住，
  基准取"上一次取指纹的时刻"。页面打开（`GET /state`）与导出 / 归档 / 重算名称的发现阶段用它；
  迁移与同步应用前仍重扫，不参与写入磁盘判断。
- [投影记录解析一次就记住](../.agents/notes/implemented/architecture/2026-11-10-projection-record-parsed-once.md)：
  按 `size + mtimeMs + 身份` 记住解析过的那四个字段，重扫时只有刚被改写的那些重新解析：同一份库再扫一遍
  1159～1203 ms → 395～421 ms。
- [打开一条会话的内容不再扫整库](../.agents/notes/implemented/architecture/2026-11-10-locate-one-session-without-scanning.md)：
  按 id 直接找会话目录（目录名就是 `encodeSegment(id)`），同一份日志连着翻页只解压一次
  （`src/shared/log/log-text-cache.ts`）：中位会话一页 1.6 s → 0.13 s，大日志的后续页 1.5～4 s → 十几毫秒。
- [应用之后请宿主补投影检查点](../.agents/notes/implemented/bug-fix/2026-10-07-landing-warms-the-projection-checkpoint.md)：
  侧边栏的标题 / 空白 / 最后活动时间都只认宿主那份记录，而那份记录只在**活着的**会话上被写；导入、同步
  拉取、迁移应用之后，以及恢复删除备份之后（宿主删会话时会清掉它），借宿主自己的两个服务冷读一遍补上
  （`src/shared/host/checkpoint-warm.ts`）。
- [重新生成名称：临时把会话挂回宿主](../.agents/notes/implemented/feature/2026-10-12-retitle-attaches-the-session-to-ask-the-title-service.md)：
  名称服务的显式重算入口只认**活会话**，而这里要处理的是整库里早已不在内存里的那些——端口把一条会话
  临时读出来、挂上、重算、自己开写句柄把新事件写下去、再摘掉（`src/shared/host/ports.ts` 的 `titleRefreshPort()`
  + `src/operations/retitle/retitle.ts`）。写入磁盘不走 `sessions.flush()`：还原出来的副本比磁盘多一条 `session/end-seed`，
  路由出去的事件序号对不上写句柄的游标。
- [会话内容视图：在插件里把日志解析出来](../.agents/notes/implemented/feature/2026-10-12-transcript-view-parses-the-log-itself.md)：
  一条事件一条条目、工具调用只算一次、上限与分页都在解析层（`src/operations/transcript/transcript.ts` + `GET /transcript` +
  会话页右栏那枚「打开完整内容」）；不走宿主，所以侧边栏看不见的会话也能读。

## 删除与归档

- [删除会话交给宿主，插件负责备份和恢复](../.agents/notes/implemented/architecture/2027-01-01-deletion-goes-through-the-host.md)：
  备份放在宿主停下会话之后、真正删除之前；删除带上子智能体与侧边对话；恢复只补这几条会话缺的归属、归档与
  置顶。早先自己删目录的做法与「先备份整个目录」的理由见
  [删除先备份，且不碰注册表](../.agents/notes/implemented/architecture/2026-09-28-delete-backs-up-and-spares-the-registry.md)。
- [备份根落在插件自己的目录下](../.agents/notes/implemented/architecture/2026-10-06-backup-root-lives-under-the-plugin-directory.md)：
  默认根是 `<DSH_HOME>/dsh-session-manager/backups`，`~/.dsh` 根下不再多一层平铺的插件名；插件启动时
  把旧默认根整体搬过去（`src/shared/plugin-paths.ts` 的 `adoptLegacyBackupRoot()`），老备份照旧列得出、滚得回。

## 浏览器半侧

界面与样式的完整标准在 [design.md](design.md)；下面索引的是每条规格背后的决策与代价。

- [产物是经典脚本，只 require 基线模块](../.agents/notes/implemented/architecture/2026-09-27-client-artifact-is-a-classic-script.md)
  与 [peer 范围就是宿主的装配门](../.agents/notes/implemented/architecture/2026-09-28-peer-range-is-the-hosts-assembly-gate.md)：
  客户端模块系统的契约，以及收不下就整条 bundle 不装的那道门。
- [这一页只连一条长连接](../.agents/notes/implemented/architecture/2026-10-21-one-stream-for-the-whole-panel.md)：
  整库清单、扫库进度、应用那一趟、自动推送那一轮、以及"库被改过了"都走 `GET /panel/events` 这一条
  SSE；页面不再轮询，也不再有"在跑才开一条流"的那种小流。动作（用户点下去的那一次）的进度仍在它自己
  那条请求上。
- [颜色只走检查面的 token](../.agents/notes/implemented/bug-fix/2026-09-27-token-only-colors.md)：
  写死颜色只会在一种主题下错，附带量出来的对比度。
- [控制件用官方原语，本页只挂布局挂钩](../.agents/notes/implemented/architecture/2026-10-15-controls-come-from-the-official-primitives.md)：
  `Button` / `Input` / `Checkbox` / `Tag` / `SegmentedControl` 的观感归官方那几份 CSS module，本页
  CSS 只留"这一页怎么摆它"的布局挂钩；官方 `Tag` 不转发 `title`，悬浮提示挂包着它的那层 `span`，
  `dsm-tag` 这个挂钩挂在两层中的一层，漏挂只会让布局规格静默失效。
- [会话管理页从设置区块变成全宽工作台](../.agents/notes/implemented/architecture/2026-11-12-session-page-is-a-full-width-workbench.md)：
  从侧栏进来之后内容列占满主栏、页面本身不滚；页头是一条工具条，库路径与版本收进底部状态栏；列表
  平铺、表头吸顶、动作行钉底。它取代了下面那条在设置弹窗里成立的两行页头。它自己的"页头里放页签"
  那一半已被 [去掉页签那篇](../.agents/notes/implemented/architecture/2026-11-12-no-page-tabs.md) 取代。
- [项目列表可手动显示或隐藏](../.agents/notes/implemented/feature/2026-12-01-toggle-project-sidebar.md)：
  显示开关保留当前项目筛选。
- [手机上的项目侧栏与会话列表](../.agents/notes/implemented/bug-fix/2026-12-01-mobile-session-layout.md)。
- [会话列表随滚动创建行](../.agents/notes/implemented/bug-fix/2026-12-02-window-the-session-list.md)：
  根据可见高度取行，保留键盘焦点及相邻行。
- [去掉页签：四件事各是一处入口 + 一个宽弹窗](../.agents/notes/implemented/architecture/2026-11-12-no-page-tabs.md)：
  导出在列表底部操作栏，导入、恢复与同步各从页头打开。界面规格见 [design.md](design.md)。
- [会话详情优先显示标题与预览](../.agents/notes/implemented/feature/2026-12-01-simplify-session-detail.md)。
- [窄屏浮动面板点外面就收起](../.agents/notes/implemented/bug-fix/2026-11-13-overlay-closes-on-outside-click.md)：
  窄屏的详情遮罩接住列表上的点击，关闭详情。遮罩放在主栏内，项目列表仍然可用。
- [点整行看详情](../.agents/notes/implemented/architecture/2026-11-13-row-click-shows-the-detail.md)：
  一行会话的主诉求是"看这一条"，所以点整行就把右栏交给它（挡掉 `<label>` 转给勾选框的默认动作）；
  勾选框只管勾选，行尾那枚「详情」留给键盘。
- [浮动面板进出用滑动](../.agents/notes/implemented/bug-fix/2026-11-13-overlay-motion-slides-with-visibility.md)：
  display 一步切换既演不出方向、也接不上过渡；改成"一直在版上 + transform 滑 + visibility 延后
  隐藏"，160ms ease-out，少动一点的系统设置下不做过渡。
- [后台那一轮可以跑双向](../.agents/notes/implemented/feature/2026-11-13-auto-sync-runs-both-ways.md)：
  自动那一档从开 / 关变成三档（关 / 只推 / 双向 + 整理）；强的那档赢；双向允许覆盖本机（先备份、开着的
  跳过），自动整理只删重复与被取代的包、孤儿包留着。它给「只推」那篇加了边界。
- [页头那枚同步状态点哪一档颜色](../.agents/notes/implemented/architecture/2026-11-13-sync-chip-dot-colors.md)：
  五档（转圈 / 红 / 黄 / 绿 / 灰），次序即优先级；黄=跑完了但有几条没做到或要重启，绿=自动推送开着。
  记录里新增 `problems` / `takesEffect` 两列，"还要不要重启"不写进记录、按进程启动时刻算。
- [上次同步那条记录搬进官方领域存储](../.agents/notes/implemented/architecture/2026-11-19-sync-run-record-in-domain-storage.md)：
  `<DSH_HOME>/dsh-session-manager/state.json` 换成 `ctx.storageDomain` 的 `session_manager` 领域（`single`
  布局、表 `sync_runs`、键 `last`）。schema 读不懂就当没有——一条坏记录不该让整个领域打不开；拿不到
  存储就退回"不记录"，旧文件首次打开时导入并改名 `.migrated`。备份目录不进去（几百 MB 的目录树，不是
  键值）；`writeRegistryAtomic()` 仍绕过 `workspace` 领域，是已知遗留。
- [后台那一轮也写上次同步那条记录](../.agents/notes/implemented/feature/2026-11-25-auto-round-records-last-run.md)：
  只推与双向两档跑完都写（空跑那轮不写、失败照写 'ok: false'），记录多了 `source` 一列说明是哪条路
  写的；页头那枚按钮上的"多久以前"因此跟着后台走，不再停在最后一次手动同步。
- [往宿主 logger 说话保留接收者](../.agents/notes/implemented/bug-fix/2026-11-23-log-calls-keep-their-receiver.md)：
  `(logger?.warn ?? logger?.info)?.(m)` 会把方法取出再调、丢掉接收者，Cordis 4.1.0 的 logger 方法因此
  抛 `TypeError`；迁移那句提示一抛，打开领域整步失败、页头空一整个进程。两个口子改走
  `src/shared/host/log-lines.ts` 的成员调用。
- [同步的计划与应用并进同一个弹窗](../.agents/notes/implemented/architecture/2026-11-13-sync-plan-lives-in-the-same-dialog.md)：
  面板 → 计划 → 应用 → 结果四段同处一枚弹窗（外壳归 `SyncPanel`），标题 / 宽度 / 底栏跟着段换；有表才是 1080，
  一句话的计划仍是 640。它取代了"同步面板上再叠一层确认框"那个形状。
- [同步的进度在状态栏那一格](../.agents/notes/implemented/architecture/2026-11-12-sync-progress-lives-in-the-status-bar.md)：
  列表上方那条 100px 的进度横幅删掉——它压的是列表，而"跑到第几条"跟勾了什么无关。状态栏多一格说一句
  （跑着「同步中 · 3/7 条会话」，这一趟要搬附件对象时再加「· 附件 1/2」；跑完十几秒的结论），细节留在
  同步那一面；页头那枚同步状态仍然是常驻的状态。
- [写入磁盘动作共用一扇执行窗](../.agents/notes/implemented/architecture/2026-11-15-actions-share-one-run-dialog.md)：
  删除、迁移、导入、回滚、整理远端、重算名称、同步都是"确认 → 状态窗（进度 +「转到后台」）→ 同一个
  窗口换成结果页（一句结论 + 没做到的清单 +「撤销」）→「完成」"这一条线；执行中关窗等于转后台，
  进度与结论在状态栏那一格，点它回到同一扇窗。状态只在浏览器内存里，刷新就没了（后台同步例外，
  能从面板那条长连接认领）。
- [结果只回结构](../.agents/notes/implemented/bug-fix/2026-11-18-results-return-structure-not-prose.md)：
  迁移与删除的预览、结果**只回结构化数据**，一段拼好的文字都不带：给模型的那份由工具层渲染
  （`report.ts`：点名会话 id、备份目录、要不要重启），给界面的那份由页面按字段拼成一句一行
  （`migrateResult.ts` / `deleteResult.ts`：结论、收据与复核、没搬的每类一句、远端那一步；类别与条数，
  不列 id）。
- [导出与导入是两处入口](../.agents/notes/implemented/architecture/2026-11-12-export-and-import-are-two-doors.md)：
  导出使用已勾选的会话。导入从页头打开，目标目录默认填左栏选中的项目。
- [页头照内建设置页的规格](../.agents/notes/implemented/architecture/2026-09-28-page-header-matches-the-builtin-settings.md)（已被上一条取代）
  与 [正文与次要文字照内建设置页的两档](../.agents/notes/implemented/architecture/2026-10-07-body-type-matches-the-builtin-settings.md)、
  [版面不跟着滚动条动](../.agents/notes/implemented/architecture/2026-09-28-layout-does-not-move-with-the-scrollbar.md)：
  标题那一档仍是 16px/500/24px；正文与次要文字是内建那两档（14px/20px 与 12px/18px），行高不跟着
  字号放大。那篇里的"页头两行、刷新挂在标题那一行右端"只适用于设置弹窗里的一格。
- [勾选是整页一份、导出栏直接用它](../.agents/notes/implemented/architecture/2026-11-12-one-selection-for-the-whole-page.md)：
  `ManagerPanel` 持有 `useSessionPicking()`，列表与导出共用所选会话。
- [弹窗正文层自己写字号](../.agents/notes/implemented/bug-fix/2026-10-12-dialog-body-declares-its-own-type.md)：
  官方 `Modal` portal 到 `document.body`，落在那套 `.dsm-root` 之外——弹窗正文层不写字号就继承文档根
  的 16px（会话内容视图的计数、事件卡脚注、错误句都掉在那儿）。
- [弹窗正文的块间节奏要挂在真正的正文层](../.agents/notes/implemented/bug-fix/2026-10-18-dialog-body-needs-its-own-gap.md)：
  `contentClassName` 落在外层，官方里面那层 body 自己 flex 但没有 gap；只在外层写 `gap` 时块与块实测
  仍是 0px，得在自己的 `.dsm-diffBody` 上给节奏。
- [卡片级的主动作放卡片底部的动作行](../.agents/notes/implemented/architecture/2026-10-07-card-actions-live-in-a-footer-row.md)：
  动作跟着它的输入走；卡头只留不动数据的工具（刷新、全选 / 清空、收起 / 展开），清单行上的动作不挪位。
- [悬浮提示统一走官方 Tooltip](../.agents/notes/implemented/architecture/2026-11-14-hints-go-through-the-official-tooltip.md)：
  原生 `title` 换成官方 `Tooltip`（本页 `Hint` 包一层、默认 `portal`），`title` 只留给组件的标题属性。
- [危险动作的确认加一道「我明白」](../.agents/notes/implemented/architecture/2026-11-14-risk-confirmation-asks-for-acknowledgement.md)：
  清单之后跟一行警告与一枚勾选，没勾之前主按钮按不动——照官方 `RiskConfirmation` 那套排法，但没用
  那枚原语本身（它只收一句话，放不下清单）。
- [行这一格的主动作落在标题上](../.agents/notes/implemented/architecture/2026-11-13-the-row-title-is-the-action.md)：
  行从 `<label>` 换成 `<div>`（点它不是勾选），标题那一格是 `<button>`（外观跟一段字一样，键盘走它），
  行尾只剩时刻；勾选框自己带一层 label 与一句只念给读屏软件的名字。它取代了
  [行尾只留一枚给键盘的「详情」](../.agents/notes/implemented/simplification/2026-11-13-row-actions-leave-the-hover-slot.md)
  的「留一枚只给键盘」那一半，后者又取代了
  [行上的动作等悬停](../.agents/notes/implemented/architecture/2026-10-12-row-action-waits-for-hover.md)
  的「悬停出场」那一半。
- [选行工具全站只有一对](../.agents/notes/implemented/bug-fix/2026-10-08-one-pair-of-pick-tools.md)：
  两张带勾选的清单共用一对常驻的「全选 / 清空」（同一套作用面与禁用判据），位置是清单之上那一行的
  右端；清单就是整张卡时在卡头，清单是卡片里的一段时在它上方那一行。
- [备份清单是独立分页](../.agents/notes/implemented/architecture/2026-10-07-backups-are-their-own-page.md)记录了早期布局。
  当前从页头「恢复」查看迁移、删除与同步替换的备份。
- [页面分两份加载，清单没到之前先说实话](../.agents/notes/implemented/architecture/2026-10-07-page-loads-in-two-phases.md)：
  当前通过 `GET /panel/events` 先发送 `ready`，再发送会话清单 `snapshot`。清单到位前显示「读取中…」。
- [目录字段是一个值控件，三条改值的路](../.agents/notes/implemented/architecture/2026-09-27-directory-field-is-one-value-control.md)
  与 [「浏览…」按宿主的能力走](../.agents/notes/implemented/bug-fix/2026-09-27-browse-follows-the-picker-capability.md)：
  任意绝对路径要一个值控件，而目录选择器是一只互斥的能力位服务。
- [候选里盘上已经没有的目录挂着标签、点不动](../.agents/notes/implemented/bug-fix/2026-10-14-candidates-mark-missing-directories.md)：
  `/state` 的每条工作区报一次 `exists`，目标候选据此把"只剩一条登记的"标出来并置灰。
- [动作页只留当下要做的决定](../.agents/notes/implemented/architecture/2026-09-28-help-page-owns-the-glossary.md)：
  词条进「说明」页，并钉了一条两行的上限。
- [说明弹窗 FAQ 的答案不被挤成零宽](../.agents/notes/implemented/bug-fix/2026-10-07-faq-answers-collapse-to-zero-width.md)：
  FAQ 是"问题一行、答案一行"，那一栏自己声明单列，不能沿用词条表那套两列网格。
- [预览表的状态列只放短标签，整句挂 title](../.agents/notes/implemented/bug-fix/2026-10-03-status-column-holds-a-short-tag.md)：
  窄列装不下整句时改文案与列宽，不是让标签顶到邻居身上；三段清单同形，状态与会话名分成两列。
- [同步预览的三段清单要有段头](../.agents/notes/implemented/bug-fix/2026-10-07-sync-plan-sections-need-headings.md)：
  三行条数原来是与正文同一档的 `.dsm-hint`，改成 `h3` 段头 + 条数药丸；段头贴住它自己那张表。
- [写入磁盘动作是一个按钮开一个确认弹窗](../.agents/notes/implemented/architecture/2026-10-03-one-click-confirm-dialog.md)：
  计划与"做不做"这个决定同框；只有会写入磁盘的动作问，归档与导出不问。
- [同步的预览与应用都走 SSE 报进度](../.agents/notes/implemented/architecture/2026-10-03-sync-progress-streams-over-sse.md)：
  预览与应用回同一个事件流形状；算计划的四段各有各的分母（没有分母的那段不画条），写入磁盘分拉取与推送
  两段，跳过的那些不进分母，也没有中途取消。
- [每个长动作都报进度，段名共用一套词汇](../.agents/notes/implemented/architecture/2026-10-08-every-long-action-streams-progress.md)：
  同步那套地基（`ProgressEvent` + `streamResult()` + `ProgressBlock`）现在六个动作共用（迁移 / 删除 /
  回滚 / 导入 / 归档 / 扫库）；段名是一份封闭词汇，`total: 0` 的段落只说在做什么、不画条；`/export`
  是唯一一次性响应（响应体就是产物）。其余端点"计划不 ok"从 409 变成 200 + `result.ok: false`。
- [插件列表那一行的标题来自包导出的 locale 元信息](../.agents/notes/implemented/bug-fix/2026-10-05-plugin-title-comes-from-exported-locale.md)：
  外壳读 `<包名>/locale/*.json` 的 `meta.title` / `meta.description`（`en.json` 是发现入口），读不到
  就回退成包名——`en.json`、`zh.json`、`exports` 里的 `./locale/*.json` 三样缺一即静默回退。
- [客户端文案按官方 locale 机制接进类型系统](../.agents/notes/implemented/architecture/2026-10-05-client-copy-follows-the-official-locale-mechanism.md)：
  页面文案走客户端 `locale` 服务（命名空间 + 点分键名 + 宿主 `common` 兜底），`t` 由框架按 `locale`
  作为 props 送进组件；字典与键集只 import 类型，产物里字节不变。与上一条是两条链：`locale/*.json`
  服务插件列表那一行，这份服务页面里的字。
- [右下角那枚徽标报的是哪个构建](../.agents/notes/implemented/feature/2026-10-06-version-badge-reports-the-build.md)：
  版本号与短 commit 由 `tsdown.config.ts` 的 `define` 在**编译期**写进客户端产物（判据在
  `scripts/build-identity.ts`：HEAD 上有标签 = 发布构建只报版本号，直接从 git build 的多一个短 commit，
  构建时工作区脏再挂 `-dirty`），页面渲染时只读常量，运行期不碰 git。

## Host 半侧的约束

- [可选服务只能走 ctx.get 或 ctx.inject](../.agents/notes/implemented/bug-fix/2026-09-27-optional-services-need-inject.md)：
  Proxy 只放行声明过 `inject` 的属性，而假 ctx 与根 fiber 都读得到——所以用例跑在真实 fiber 上。
- [设置导航那一行的图标由外壳决定](../.agents/notes/implemented/architecture/2026-09-27-settings-nav-icon-is-the-shells.md)：
  一条已知边界，判据在 `src/client/index.ts` 的模块头注释里。

## 验证

- [每一层测试证明什么](../.agents/notes/implemented/testing/2026-09-27-verification-layers.md)：
  单元 / 产物契约 / 宿主契约 / 端到端 / 真实数据各证一件不同的事。
