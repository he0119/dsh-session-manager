# 会话与同步的文件格式

本文写四处写入磁盘形态：本机会话库（宿主写、本包只读）、远端同步格子（本包写）、会话包 `.dshsess`
（两边之间搬运的那一个），以及插件自己那条同步记录（存在宿主的领域存储里）。字段是什么意思、应用前校验哪些不变式，都在这里；**为什么**这么定在
[.agents/notes](../.agents/notes/AGENTS.md) 里，界面与样式的规格在 [design.md](design.md)。

本机现在这个库：1436 条会话、日志合计 1097 MB。

## 本机会话库

路径按宿主的约定（本包复刻同一套标准，见 [src/shared/paths.ts](../src/shared/paths.ts)）：

```
<会话根>/<projectKey(cwd)>/<encodeSegment(id)>/session.vN.jsonl.zstd
```

- `projectKey(cwd)`：把工作目录折叠成一个目录名（`/home/uy_sun/dev/foo` 变成
  `--home-uy_sun-dev-foo--`）。没有 `cwd` 的会话落在 `_no-cwd`。
- `encodeSegment(id)`：把会话 id 编成单个安全路径段（非法字符写成 `~XXXX`，`~002E` 是 `.`）。
- `vN` 是**代次**：日志被整体重写一次就多一代。v0 没有版本后缀，文件名是明文的 `session.jsonl`。
- 目录里还有一枚空的 `session.lock`：宿主用它防并发写，不参与同步。

文件内容是 zstd 帧序列，解出来是「一行 header + 一行一条事件」的 JSONL。一个 323 字节的最小会话：

```json
{"type":"session","version":4,"id":"session-ca624557-…","createdAt":1794399862678,"cwd":"/home/uy_sun/.dsh","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}
{"type":"permission/preset","seq":0,"time":1794399862698,"data":{"preset":"danger-full-access"}}
{"type":"sandbox/mode","seq":1,"time":1794399862698,"data":{"mode":"danger-full-access"}}
```

- **header**（首行）：`type: "session"`，带 `id`、`createdAt`、`cwd`，子智能体会话还有
  `origin: "subagent"` 与 `parentSession`。宿主加载时核「目录名 ↔ header 里的 id 与 cwd」，对不上
  直接失败，所以搬会话改路径时这一行的 `cwd` 必须跟着改。正文里的旧路径属于历史事实，保持原样——
  **唯一的例外**是 `working-directory/change` 的 `data.cwd`：宿主拿它的最后一个值当这条会话的当前
  工作目录，并要求在本机是绝对路径，别的机器（别的系统）的写法会让整条会话读不出来，所以导入应用与
  「修日志路径」会把**本机不认的**那些值跟着会话根一起改（见
  [决策](../.agents/notes/implemented/bug-fix/2026-11-13-imported-working-directory-paths.md)）。
- **各代次的头部字段不完全一样**：v0/v1 没有 `isSeeded`，用可选的 `seedLength`（继承前缀有多长）表示
  "带种子"，`delegationDepth` 也可能缺席。读日志的一方要按代次补默认值，不能拿最新那一代的必填集去核
  老文件——那样一份 v0 日志会被判成坏文件（做法见 `src/shared/library/discovery.ts` 的
  `parseSessionHeader()`）。
- **事件**（之后每行一条）：`type`、`seq`、`time`、`data`。常见的有 `user/message`、
  `assistant/message`、`turn/…`、`session/end-seed`。
- **附件不在日志里**：只有一条内容寻址的引用（`{"attachmentId":"sha256:…"}`），字节在宿主的附件库
  （`$DSH_HOME/attachments/v1/objects/<前两位>/<sha256>` 是图片，`files/…` 是文件）。
- 日志**只追加**写：同代次里文件更长，就是后来续写过。同步判断「两格副本谁更新」时用它，见下面
  「多格合并」。

## 远端同步格子

远端只是「一格格包 + 每格一份索引」，不是会话库（[src/operations/sync/index.ts](../src/operations/sync/index.ts)）：

```
<url>/dsh-session-manager/<machineId>/index.json                     这台机器贡献了哪些会话
<url>/dsh-session-manager/<machineId>/<encodeSegment(id)>.dshsess    一条会话一个包
<url>/dsh-session-manager/attachments/{objects,file-objects}/<前两位>/<sha256>  共享对象库
```

一张 `index.json` 只记**一台机器**自己推上去的东西：WebDAV 没有锁，多台共写一份就是后写的盖掉先写
的；各写各的格子、读别人的全部，就不需要锁。机器格名是 `encodeSegment(machineId)`，`attachments`
这个名字留给共享对象库（与机器格同级）。

索引的形状（写的时候两格缩进）：

```json
{
  "unit": "dsh-session-manager/sync",
  "version": 3,
  "machineId": "vibe-coding",
  "updatedAt": "2026-11-11T17:52:51.000Z",
  "pluginVersion": "0.6.4",
  "entries": [
    {
      "id": "session-…",
      "cwd": "/home/uy_sun/dev/dsh-session-manager",
      "title": "会话与SSH加载优化",
      "repo": "github.com/he0119/dsh-session-manager",
      "repoPath": ".",
      "createdAt": 1794399862678,
      "lastActiveAt": 1794403462678,
      "files": [{ "version": 4, "bytes": 3962826, "sha256": "…" }],
      "attachments": [{ "kind": "image", "id": "sha256:…", "name": "image.png" }],
      "imported": true
    }
  ],
  "deleted": [{ "id": "session-…", "at": 1794403462678 }]
}
```

| 字段 | 意思 |
| --- | --- |
| `unit` / `version` | 自描述：别的工具写进来的 `index.json` 不该被当成自己人；`version` 是索引格式版本（当前 3）。读的一侧会校验：`unit` 写了就必须是这个值，`version` 写了就必须落在 1..3，否则整份跳过 |
| `machineId` / `updatedAt` / `pluginVersion` | 谁写的、什么时候、哪一版插件；只用于排查，不参与判定 |
| `entries[].files` | 每个代次一条 `{version, bytes, sha256}`：比对只看它，不必先下包 |
| `entries[].cwd` | 那条会话在这台机器上的工作目录；拉取时按它找目标目录 |
| `entries[].repo` / `repoPath` | 跨机器的项目身份（仓库 remote 归一之后）与会话 cwd 在仓库里的相对路径；没有映射时靠它应用 |
| `entries[].lastActiveAt` | 这条会话在这台机器上的最后活动时间（宿主投影里两枚钟取晚的那枚） |
| `entries[].attachments` | 这条会话的日志引用过哪些附件对象（`{kind, id, name?}`，`id` 带 `sha256:` 前缀）。**空数组 = 查过、一个都没有**；缺席 = 还没查过（老版本写的，或写它的机器没有附件服务）。补对象那一步靠它决定"还缺哪些对象"，有它就不必把日志解压一遍 |
| `entries[].imported` | 这条会话是从别处导入的（DeepSeek 官网导出，`assistant` 消息的来源名是 `deepseek-chat-export`）。补对象时据此不给它的合成引用报「缺附件」：那种 id 由导出里的文件 id 算出来，字节从未存在，没有哪台机器能补。**缺席 = 还没判过**（老版本写的），按"不是导入"处理 |
| `deleted[]` | 这台机器删掉、并要求别再拉回来的那些会话（墓碑）：`{id, at}`，`at` 是删除时刻（毫秒）。同步据此不拉取比它旧的副本，并让别的机器把自己那份（比它旧的）跟着删掉。**缺席 = 一条都没删过**；老版本读不认它、写回时丢掉 |

索引格式的版本：1 没有时间字段；2 加 `lastPromptAt`（最后一次提问）；3 换成 `lastActiveAt`。读的一侧
三种都认——老索引里只有 `lastPromptAt` 的，拿它当活动时间。读的时候还会挡两类失控输入：一份索引正文
不超过 32 MB、记录不超过 10 万条；`entries[].attachments[].id` 必须是 `sha256:` 加 64 位十六进制
（它会被拼成远端对象路径，别的形状跳过）。`attachments` 与 `deleted` 都是**可选
字段**，加它们时没有升版本：不认识的老宿主读得进、写回时丢掉——`attachments` 丢掉只会让下一次补扫
重算一遍，`deleted` 丢掉则会让那条会话在别处复活（所以先让每台机器都升到认识这一项的版本，再依赖
"删了就各处都删"这件事，见
[删除跟着墓碑走](../.agents/notes/implemented/feature/2026-11-15-deletion-travels-with-the-tombstone.md)）。

**多格合并**：同一条会话在几格里都有时，`readRemoteLibrary()` 按下面的顺序挑一份：

1. 代次是另一个的超集、且共有代次内容一致 → 领先的那份；
2. 代次相同、内容不同 → 最高代次那个文件更长的那份（日志只追加，更长就是续写过的）；
3. 字节数也一样 → `lastActiveAt` 更新的那份；
4. 都判不出来 → 按格子名排序取第一个（结果确定，但不代表"更新"）。

一个条目约 0.4 KB（带附件的再多 0.1～0.2 KB），1400 多条约 0.5～0.7 MB；每次推送都是**整份重写**
（WebDAV 没有局部更新）。补对象那一步偶尔会再写一次（只为了把老条目缺的 `attachments` 补上）。

## 会话包 `.dshsess`

同步推的是它，界面上的「导出」产出的也是它（[src/operations/transfer/transfer.ts](../src/operations/transfer/transfer.ts)）：

```
gzip( 'DSHSESS1\n' | u32le 清单长度 | 清单 JSON | 各文件原始字节 | 各附件对象原始字节 )
```

- 载荷是**磁盘上的原始日志字节**，不重新编码：日志内部本来就是 zstd 帧，解了再压只会让包里的东西
  与磁盘上的东西不再是同一回事。
- 整包再 gzip 一层：对迁移重写过的未压缩帧是实打实的收益，对已压缩的大多只是几十字节开销。
- 不塞进 tar：这里只需要「清单 + 一段连续载荷」，tar 那套 512 字节头与路径限制没有用。

一个 323 字节会话打出来的包（包 712 字节，清单 488 字节）：

```json
{
  "formatVersion": 1,
  "createdAt": "2026-11-11T18:25:57.755Z",
  "source": { "sessionsRoot": "/home/uy_sun/.dsh/sessions", "pluginVersion": "0.6.4" },
  "sessions": [
    {
      "id": "session-ca624557-…",
      "cwd": "/home/uy_sun/.dsh",
      "createdAt": 1794399862678,
      "dirName": "session-ca624557-…",
      "files": [
        {
          "name": "session.v4.jsonl.zstd",
          "version": 4,
          "compression": "zstd",
          "bytes": 323,
          "offset": 0,
          "sha256": "73202de0…"
        }
      ]
    }
  ]
}
```

- 一个包里可以有多条会话；每条会话的**所有代次**都在，与磁盘一致。`offset` 是相对载荷起点的位置。
- `formatVersion` 只有两种：包里**没有**附件对象时写 1（清单里连 `attachments` 那一节都没有，装旧版
  的宿主也读得了）；真要带对象才写 2，清单多一节 `attachments`（每条记 `id`、`kind`、`name`、
  `bytes`、`offset`）。同步推的包**只有日志**，对象走上面那个共享库；`导出` 才会把对象装进包。
- 读的时候逐条校验，坏包不进导入流程：magic 认得出；版本落在 1..2；解压后的载荷不超过
  2 GiB（`MAX_BUNDLE_RAW_BYTES`）；每个 `[offset, offset + bytes)` 落在载荷内、sha256 对得上；
  附件对象按它 id 里的 sha 核；`dirName` 必须等于 `encodeSegment(id)`（宿主要拿目录名与 header
  对得上）；`files[].name` 必须是 `parseSessionLogName()` 认得的单段规范名（`session.jsonl`、
  `session.vN.jsonl`、可带 `.zstd`），且清单里的 `version` 与文件名里的代次一致——这一段是写入磁盘路径
  的唯一来源，放 `../` 或绝对路径进来就等于让包决定往哪儿写。
- 应用走 `planImport()` / `applyImport()`：把 header 里的 `cwd` 改写成**这台机器**的路径，写入磁盘先写
  `.part` 再 rename；导入只跳过、不覆盖。

## 插件自己的记录（同步结论）

「上一次同步成没成」这一条不是会话数据，也不进插件目录：它存在宿主的**领域存储**
（`ctx.storageDomain`）里，域名叫 `session_manager`，版本 1，`single` 布局——整个领域一份文件：

```
<storages>/session_manager.json
```

```json
{
  "unit": { "name": "session_manager", "version": 1 },
  "global": null,
  "tables": {
    "sync_runs": {
      "last": {
        "at": "2026-11-19T03:00:00.000Z",
        "ok": true,
        "pulled": 0,
        "pushed": 4,
        "problems": ["同步映射把 /a 指到了 /nope，但那不是一个存在的目录"],
        "takesEffect": "restart-required"
      }
    }
  }
}
```

- 表 `sync_runs` 里**只有一条**记录，键固定 `last`；记录字段就是 `SyncRunRecord`：
  `at`（ISO 时间）、`ok`、`pulled`、`pushed`，可选的 `error`（失败那趟的原因）、`problems`（几句汇总）、
  `leftovers`（点名版，带会话 id）、`takesEffect`（`immediate` / `restart-required`）、`source`
  （哪一条路写的：`manual` / `auto-push` / `auto-sync`；旧记录没有这一项，按手动画）。
- 写它的是两处：
  - **手动那一趟**（界面按「确认同步」，或模型工具 `sync_sessions`）：成没成、拉推几条、没做到的条目；
  - **后台自动那一轮**：只推与双向两档都写，记的是同一套字段。**空跑那轮不写**（一条都不用搬时
    什么都不留），失败那轮照写（`ok: false` 加原因）。
  记录里那句"拉取几条"按 `source` 读：只推那一档从来不下行，写成"拉取 0 条"会被读成"拉了、没拉到"。
  `pendingRestart` 不写进来——它要看这台宿主之后有没有重启过，由读的一方拿进程启动时刻算。
- 读是宽容的：表 schema 把"读不懂的记录"规整成"没有上次同步记录"，而不是拒绝。理由是领域层在打开时
  会校验每条已存记录，一条坏记录若直接报错会让整个领域打不开——此后连下一次同步都写不进去，而这一条
  只是页头上的一句话。旧版本写的记录缺 `leftovers` / `takesEffect`，照旧读得回来。
- 上方 `unit` 头与"一份文件装整个领域"是官方 json 后端（`backend: json`，root 是 `<storages>`）的形状；
  宿主把这个领域路由到别的后端时，介质由那个后端决定，字段与键不变。
- 写入走领域层的写链：先落到介质，再改内存，然后发 `domain/changed`。插件不自己写这个文件。

### 旧 `state.json` 的迁移

0.8.1 及更早把同一条记录写在 `<DSH_HOME>/dsh-session-manager/state.json`（`{ "sync": { … } }`）。插件第一次
成功打开领域时：

1. 旧文件在、而领域里**没有** `last` → 把文件里的 `sync` 导入领域，然后把旧文件改名成
   `state.json.migrated`（内容原样留着，能人工对照）；
2. 领域里**已有** `last` → 不导入，旧文件也不动；
3. 旧文件读不懂 → 不导入、也不改名（用户目录里的东西不悄悄搬走）；
4. 写不进去或改名失败 → 只打一行提示，不抛；下次启动再试，幂等。

插件目录下那层 `<DSH_HOME>/dsh-session-manager/` 现在只剩备份根（`backups/`）与这个迁完的旧文件；
备份那棵目录树不进领域存储——它是几百 MB 的回滚凭据，不是键值。

## 读写顺序

一次同步从扫本机、读远端索引到打包推送、整份重写索引的顺序，画在 [flows.md](flows.md) 的「同步」那张
图里；这里只记格式本身。
