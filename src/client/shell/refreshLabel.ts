/**
 * 页头「刷新」那枚按钮此刻该写哪一句。
 *
 * 三档：读着 → `loading`（「读取中…」）；刚读完 → `page.refreshed`（「已是最新」）；其余 → `page.refresh`。
 *
 * 中间那一档是为**库没变**准备的：宿主那边指纹对得上就直接交上一次的扫描结果（实测日常库 1678 条
 * 59 ms），没有这一档时点下去只闪一下「读取中…」，屏幕上看与"按钮没接上"是同一件事。
 *
 * 单独成模块是因为它要能不起 JSX 地测：`ManagerPanel.tsx` 是 tsx，node 的类型剥离跑不了它。
 *
 * @module dsh-session-manager/client/shell/refreshLabel
 */

/** 这三个键都在 `src/client/shared/i18n/locales.ts` 的 `page.*` 里。 */
export type RefreshLabelKey = 'loading' | 'page.refreshed' | 'page.refresh'

/**
 * @param busy 这一次读库还在跑。
 * @param refreshed 刚按过刷新、确认那句还没收回。
 * @returns 按钮上要翻的那一枚键。
 */
export function headerRefreshLabel(busy: boolean, refreshed: boolean): RefreshLabelKey {
  if (busy) return 'loading'
  return refreshed ? 'page.refreshed' : 'page.refresh'
}
