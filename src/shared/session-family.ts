/**
 * 让宿主扫描结果和浏览器清单按同一规则展开子智能体。
 *
 * @param follows 哪些来历跟着父会话走；缺省只有子智能体（删除另外带上侧边对话，见 family.ts）。
 */
export function collectSessionFamily<T extends { id: string }>(
  sessions: readonly T[],
  roots: readonly T[],
  lineageOf: (session: T) => { readonly origin?: string; readonly parentSession?: string },
  follows: (origin: string | undefined) => boolean = (origin) => origin === 'subagent',
): Array<{ session: T; root: T }> {
  // 父 id → 它的直接子们（子会话 header 里的 `parentSession` 是这条边唯一的来源）。
  const childrenOf = new Map<string, T[]>()
  for (const session of sessions) {
    const lineage = lineageOf(session)
    // 分叉（有父指针、不是子智能体）不在这张表里：它是独立会话，父走了它不走（见文件头）。
    if (!follows(lineage.origin)) continue
    const parent = lineage.parentSession
    if (parent === undefined || parent === '' || parent === session.id) continue
    const siblings = childrenOf.get(parent)
    if (siblings === undefined) childrenOf.set(parent, [session])
    else siblings.push(session)
  }

  const family: Array<{ session: T; root: T }> = []
  const seen = new Set<string>()
  for (const root of roots) {
    if (seen.has(root.id)) continue
    seen.add(root.id)
    family.push({ session: root, root })
    // 一层一层往下展开：`queue` 里是"已经收进来、还没找过孩子"的那些。
    const queue = [root]
    for (let index = 0; index < queue.length; index++) {
      const parent = queue[index]
      if (parent === undefined) break
      for (const child of childrenOf.get(parent.id) ?? []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        queue.push(child)
        family.push({ session: child, root })
      }
    }
  }
  return family
}
