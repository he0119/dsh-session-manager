import * as React from 'react'

import type { SessionSummary } from '../../api.ts'
import { SessionListBox, SessionListEmpty } from '../../shared/ui/sessionList.tsx'
import type { ExpandedSessionRow } from './manageRows.ts'
import { INITIAL_SESSION_WINDOW, mountedSessionIndices, sessionWindowOf } from './sessionWindow.ts'

type TableRow = ExpandedSessionRow<SessionSummary>
type RenderRow = (row: TableRow) => React.ReactElement

const VisibleSessionRow = React.memo(function VisibleSessionRow({
  row, index, count, renderRow,
}: {
  row: TableRow
  index: number
  count: number
  renderRow: RenderRow
}): React.ReactElement {
  return (
    <div role="listitem" aria-posinset={index + 1} aria-setsize={count} data-dsm-session-row={row.session.id}>
      {renderRow(row)}
    </div>
  )
})

function gapBetween(start: number, end: number): React.ReactElement {
  return <div key={`gap:${start}`} aria-hidden="true" style={{ blockSize: `calc(var(--dsm-session-row-height) * ${end - start})` }} />
}

/** 吸顶表头下只画屏幕附近的行，空白占住其余行的高度。滚动状态留在这里。 */
export function SessionTable({
  rows, renderRow, emptyText, children,
}: {
  rows: readonly TableRow[]
  renderRow: RenderRow
  emptyText: string | undefined
  children: React.ReactNode
}): React.ReactElement {
  const viewportRef = React.useRef<HTMLDivElement>(null)
  const headerRef = React.useRef<HTMLDivElement>(null)
  const [windowRows, setWindowRows] = React.useState(INITIAL_SESSION_WINDOW)
  const lastWindow = React.useRef(INITIAL_SESSION_WINDOW)
  const [focusedId, setFocusedId] = React.useState<string | undefined>(undefined)
  const count = rows.length

  React.useLayoutEffect(() => {
    const viewport = viewportRef.current
    const header = headerRef.current
    if (viewport === null || header === null) return
    let rowHeight = 0
    let viewportHeight = 0
    let lastTop = viewport.scrollTop

    const update = (): void => {
      lastTop = viewport.scrollTop
      if (rowHeight <= 0 || viewportHeight <= 0) return
      const next = sessionWindowOf(count, lastTop, viewportHeight, rowHeight)
      const previous = lastWindow.current
      if (previous.start === next.start && previous.end === next.end) return
      lastWindow.current = next
      setWindowRows(next)
    }
    const measure = (): void => {
      const height = Number.parseFloat(getComputedStyle(viewport).getPropertyValue('--dsm-session-row-height'))
      if (!(height > 0)) return
      const headerHeight = header.offsetHeight
      viewportHeight = viewport.clientHeight - headerHeight
      viewport.style.setProperty('--dsm-session-header-height', `${headerHeight}px`)
      // 跨到另一档行高时按行号换算位置，避免转屏后跳到另一批会话。
      if (rowHeight > 0 && rowHeight !== height) viewport.scrollTop = lastTop * height / rowHeight
      rowHeight = height
      update()
    }
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(header)
    // 拖动滚动条可以一次跨过整段缓冲，收到位置就取行。
    viewport.addEventListener('scroll', update, { passive: true })
    measure()
    return () => {
      viewport.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [count])

  const focusedIndex = React.useMemo(
    () => focusedId === undefined ? -1 : rows.findIndex(({ session }) => session.id === focusedId),
    [rows, focusedId],
  )
  const visibleRows: React.ReactElement[] = []
  let cursor = 0
  for (const index of mountedSessionIndices(count, windowRows, focusedIndex)) {
    const row = rows[index]
    if (row === undefined) continue
    if (index > cursor) visibleRows.push(gapBetween(cursor, index))
    visibleRows.push(<VisibleSessionRow key={`row:${row.session.id}`} row={row} index={index} count={count} renderRow={renderRow} />)
    cursor = index + 1
  }

  return (
    <SessionListBox fill ref={viewportRef}>
      <div ref={headerRef} className="dsm-tableHead">{children}</div>
      {emptyText === undefined ? (
        <div
          className="dsm-sessionRows"
          role="list"
          onFocus={(event) => setFocusedId(event.target.closest<HTMLElement>('[data-dsm-session-row]')?.dataset.dsmSessionRow)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(undefined)
          }}
        >
          {visibleRows}
        </div>
      ) : <SessionListEmpty text={emptyText} />}
    </SessionListBox>
  )
}
