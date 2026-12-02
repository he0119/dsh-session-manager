/** 会话列表的行区间。start 包含在内，end 是下一行。 */
export interface SessionWindow {
  readonly start: number
  readonly end: number
}

/** 没量到列表高度前，先准备首屏的一小段。 */
export const INITIAL_SESSION_WINDOW: SessionWindow = { start: 0, end: 24 }

const ROWS_PER_STEP = 8

/** 屏幕两侧各预留约一屏。按八行更新一次，细小的滑动不用反复换行。 */
export function sessionWindowOf(
  count: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
): SessionWindow {
  const top = Math.max(0, Math.min(scrollTop, count * rowHeight - viewportHeight))
  const stepStart = Math.floor(top / (rowHeight * ROWS_PER_STEP)) * ROWS_PER_STEP
  const visible = Math.ceil(viewportHeight / rowHeight)
  const buffer = Math.max(ROWS_PER_STEP, visible)
  return {
    start: Math.max(0, stepStart - buffer),
    end: Math.min(count, stepStart + ROWS_PER_STEP + visible + buffer),
  }
}

/**
 * 当前需要创建的行号。首尾行接住列表外进来的 Tab。焦点行和它的前后行留在页面中，
 * 同一行的控件可以正常切换，下一次 Tab 或 Shift+Tab 也能按顺序进到相邻行。
 */
export function mountedSessionIndices(count: number, window: SessionWindow, focused: number): number[] {
  const indices = new Set<number>()
  const add = (start: number, end: number): void => {
    for (let index = Math.max(0, start); index < Math.min(count, end); index += 1) indices.add(index)
  }
  // 搜索结果变短时，先夹住旧的区间，下一次测量会按浏览器的新滚动位置取行。
  const start = Math.min(window.start, Math.max(0, count - (window.end - window.start)))
  add(start, window.end)
  add(0, 1)
  if (focused >= 0) add(focused - 1, focused + 2)
  add(count - 1, count)
  return [...indices].sort((left, right) => left - right)
}
