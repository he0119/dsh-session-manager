/**
 * 列表按工作区分组：把**列出来的那些**（已经筛过、排过）按工作区聚成几组，组的先后按「这一组第一条
 * 出现在清单里的位置」。
 *
 * 为什么按「第一次出现」排而不是重新按工作区名排：清单的次序是用户点表头点出来的（标题 / 大小 / 时间）。
 * 换个键排一遍等于把他刚选的次序丢掉；而组内保持清单里的先后，正好让那次排序在每一组里继续成立。
 *
 * 折叠只改「画不画」，不改「算不算」：收起来的是组内的行，卡头那句「显示 N / M 条」、「全选」以及
 * 批量动作仍然按整份清单算——否则点一下箭头就等于悄悄改了要归档 / 迁移 / 删掉的东西。
 *
 * @module dsh-session-manager/client/operations/manage/listGroups
 */

import { groupKey } from '../../shared/logic/groups.ts'

/** 一组：一个工作区与它眼下列出来的那些行。 */
export interface ListedGroup<T> {
  /** 这一组的稳定键（`groupKey()`：没有 cwd 的那一组路径是空串，换成不可能撞上路径的哨兵）。 */
  readonly key: string
  readonly path: string
  readonly rows: readonly T[]
}

/**
 * 按 `cwd` 分组，组与组内都保持传进来的先后。
 *
 * @param rows 眼下列出来的那些（筛过、排过）。
 * @returns 每组一行；顺序是这一组第一条在 `rows` 里出现的位置。
 */
export function groupInOrder<T extends { readonly cwd?: string }>(rows: readonly T[]): ListedGroup<T>[] {
  const order: string[] = []
  const byPath = new Map<string, T[]>()
  for (const row of rows) {
    const path = row.cwd ?? ''
    const bucket = byPath.get(path)
    if (bucket === undefined) {
      byPath.set(path, [row])
      order.push(path)
    } else {
      bucket.push(row)
    }
  }
  return order.map((path) => ({ key: groupKey(path), path, rows: byPath.get(path) ?? [] }))
}

/**
 * 组头点一下：收起着的展开，展开着的收起。
 *
 * 返回新的一份而不改原来的：调用方是 `setState`，改同一份引用不会触发重画。
 *
 * @param collapsed 现在收起着的那几个（按 `groupKey()` 记）。
 * @param key 点的是哪一组。
 * @returns 换过这一个之后的新集合。
 */
export function toggleCollapsed(collapsed: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(collapsed)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}
