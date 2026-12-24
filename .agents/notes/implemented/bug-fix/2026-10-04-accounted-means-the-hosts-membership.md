# Agent Note: 「认领」是宿主那份成员表

Status: implemented

## Problem

注册表里登记过一条会话，插件就当它"有主"：`/state` 的「未分组」、行上那枚标签、迁移计划都这么判。
宿主不是这么判的——`Workspace.sessionIds` 把每条登记再过滤一遍，没过的那条**不算成员**。两边标准不同，
插件报的成员数就与侧边栏那一组对不上。

宿主的过滤条件换过一次。DSH 0.3 及以前看目录：会话 header 的 `cwd` 归一之后要等于工作区的目录。
0.4 起工作区不再记目录，改为拥有一个环境（可以有好几个目录），过滤条件变成"会话索引里有这条会话"
（`sessionIndexed(id)`），`cwd` 完全不参与。

## Decision

「认领」只有一个定义，算在 `src/shared/accounting.ts` 的 `accountedOwners()` 里，与宿主 0.4 一致：
**登记过** 且 **库里真有这条会话**。

- `/state` 的两处（`sessions[].ungrouped` 与 `workspaces[].sessionIds`）与迁移计划
  （`SessionMove.registered`、悬空登记的判定）都读这一份；
- `isUngrouped()` 那两件事里的"谁都没认领"指不在认领表里（见
  [「未分组」就是外壳那一组](./2026-09-28-ungrouped-means-the-sidebar-group.md)）；
- 目录被改名或删掉、会话目录与工作区主目录不同，都不影响归属；
- 同步拿远端那份**覆盖**本机会话时保留原来的归属（`ImportOptions.keepMembership`）：换的是内容，按目录
  重挂会把它从用户放好的工作区里挪走。

## Alternatives considered

**继续读注册表里的原始 `sessionIds`。** 会话删掉之后登记可以还在，插件会比侧边栏多报成员。

**沿用 0.3 的目录判据。** 在 0.4 上会把目录改过名、或属于多目录工作区的会话报成「未分组」，而侧边栏
明明把它们放在工作区里。

**两套判据都留着，按宿主版本选。** 插件只声明支持 0.4（`engines.dsh`），旧判据没有人用。

**把过期的登记从注册表里删掉。** 那是替宿主改账：宿主在下一次改写这条记录时会自己剪掉。

## Consequences

- 插件的列表按目录分组、侧边栏按工作区分组，同一条会话在两处可能归在不同名字下面（见
  [列整库的两个分页按目录分组](../architecture/2026-09-27-group-by-directory-not-workspace.md)）。
- 工作区的成员数包含侧边栏默认不显示的会话（空白的、归档的），与侧边栏比对时要先去掉它们。
- 用户自己导入时仍按所选目标挂靠：删掉再导入的会话可能还留着旧登记，那时该听用户选的目标。
- `test/shared/accounting.test.ts` 钉住这几种边界：目录对不上、没有 `cwd`、库里没有、主目录相同。
