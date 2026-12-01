/**
 * 左栏（工作区树）那份清单：折叠时一个工作区占一行，展开时它下面接着列会话。
 *
 * 为什么单成一份而不是写在组件里：这一层要定的三件事都是判据，不是画法——**哪些行出现**（展开没展开）、
 * **什么顺序**（工作区按 `groupSessions()` 给的顺序，会话按组内那个「新的在前」）、**点三角是加还是减**。
 * 判据写在渲染里就只能靠界面冒烟去猜，而界面冒烟跑的是打包产物、点不动（见 `test/plugin/client.test.mjs`）。
 *
 * @module dsh-session-manager/client/operations/manage/workspaceRail
 */

/** 展开时列在某个工作区下面的一条会话（称呼、时间都已由调用方翻好）。 */
export interface RailSession {
  readonly id: string
  /** 行上显示的那一个称呼：有标题用标题，没有才用 id（`planRows.sessionLabel()`）。 */
  readonly title: string
  /** 悬浮提示：完整标题 + id。窄栏里那一行放不下整句，提示里给全。 */
  readonly tip: string
  /** 「12 分钟前」这类相对时间：窄栏里放不下 `YYYY-MM-DD HH:mm`。 */
  readonly time: string
  /** 子智能体（父在别的目录里，于是自己当一条顶层）：行上标一枚小标记。 */
  readonly subagent: boolean
}

/** 一个工作区带进左栏的东西：称呼、条数、展开时要列的那些会话。 */
export interface RailGroup {
  /** 工作区路径；空串是没有工作目录那一组。 */
  readonly path: string
  readonly name: string
  readonly tip: string
  /** 右端那个数：**顶层**会话的条数（子智能体折在父会话下面，不进去）。 */
  readonly count: number
  readonly sessions: readonly RailSession[]
}

/** 左栏里要画的一行：工作区那一行，或者它展开之后的某一条会话。 */
export type RailRow =
  | {
      readonly kind: 'group'
      readonly path: string
      readonly name: string
      readonly tip: string
      readonly count: number
      readonly open: boolean
    }
  | {
      readonly kind: 'session'
      /** 这条会话属于哪个工作区：点它时要顺手把这个组摆成展开着。 */
      readonly path: string
      readonly id: string
      readonly title: string
      readonly tip: string
      readonly time: string
      readonly subagent: boolean
    }

/**
 * 把工作区与展开状态摊成一行行。
 *
 * @param groups 工作区，顺序即左栏从上到下的顺序。
 * @param expanded 现在展开着的那几个（按路径记）。
 * @returns 工作区行；展开着的那个紧接着吐它的会话行，折叠的只吐自己那一行。
 */
export function railRows(groups: readonly RailGroup[], expanded: ReadonlySet<string>): RailRow[] {
  const rows: RailRow[] = []
  for (const group of groups) {
    const open = expanded.has(group.path)
    rows.push({
      kind: 'group',
      path: group.path,
      name: group.name,
      tip: group.tip,
      count: group.count,
      open,
    })
    if (!open) continue
    for (const session of group.sessions) {
      rows.push({
        kind: 'session',
        path: group.path,
        id: session.id,
        title: session.title,
        tip: session.tip,
        time: session.time,
        subagent: session.subagent,
      })
    }
  }
  return rows
}

/**
 * 三角点一下：展开着的收起来，收起着的展开。
 *
 * 返回新的那一份而不改原来的：调用方是 `setState`，改同一份引用不会触发重画。
 *
 * @param expanded 现在展开着的那几个。
 * @param path 点的是哪个工作区。
 * @returns 换过这一个之后的新集合。
 */
export function toggleExpanded(expanded: ReadonlySet<string>, path: string): ReadonlySet<string> {
  const next = new Set(expanded)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  return next
}

/**
 * 把某个工作区摆成展开（已经展开就原样返回）。
 *
 * 用在「点了工作区名只看它」与「点开右栏那条会话」这两处：那两下都不是在问要不要收起，所以不能用
 * `toggleExpanded()`——否则点第二次就把刚展开的收起来了。
 *
 * @param expanded 现在展开着的那几个。
 * @param path 要展开的工作区。
 * @returns 新集合；本来就展开着时返回同一个引用（调用方据此跳过重画）。
 */
export function expandTo(expanded: ReadonlySet<string>, path: string): ReadonlySet<string> {
  if (expanded.has(path)) return expanded
  const next = new Set(expanded)
  next.add(path)
  return next
}
