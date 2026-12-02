import assert from 'node:assert/strict'
import test from 'node:test'

import { expandedSessionRows, foldSubagents } from '../../../../src/client/operations/manage/manageRows.ts'
import { mountedSessionIndices, sessionWindowOf } from '../../../../src/client/operations/manage/sessionWindow.ts'

test('快速滚到中间或末尾时，可见的行全部在有限范围内', () => {
  const count = 1200
  for (const rowHeight of [33, 59]) {
    const height = 575
    const maxTop = count * rowHeight - height
    for (const top of [0, 1, 375.5, Math.floor(maxTop / 2), maxTop, maxTop + 10_000]) {
      const range = sessionWindowOf(count, top, height, rowHeight)
      const mounted = mountedSessionIndices(count, range, -1)
      const first = Math.floor(Math.min(top, maxTop) / rowHeight)
      const last = Math.ceil((Math.min(top, maxTop) + height) / rowHeight) - 1
      assert.ok(range.start <= first && range.end > last, `可见行 ${first}–${last} 应在范围内`)
      assert.ok(mounted.length < 80, `只创建屏幕、缓冲及首尾行，实取 ${mounted.length} 行`)
      assert.ok(mounted.includes(first) && mounted.includes(last))
    }
  }
})

test('在同一小段内滑动时复用行区间', () => {
  const at = (top: number) => sessionWindowOf(1200, top, 600, 33)
  assert.deepEqual(at(335), at(400))
  assert.notDeepEqual(at(350), at(1000))
})

test('滚离焦点后键盘仍能到达前后行，短结果夹住旧区间', () => {
  assert.deepEqual(mountedSessionIndices(100, { start: 41, end: 44 }, 11), [0, 10, 11, 12, 41, 42, 43, 99])
  assert.deepEqual(mountedSessionIndices(6, { start: 41, end: 44 }, -1), [0, 3, 4, 5])
  assert.deepEqual(mountedSessionIndices(0, { start: 41, end: 44 }, -1), [])
})

test('展开两层子智能体后按父子顺序取行，收起时不占行', () => {
  const sessions = [
    { id: 'parent' },
    { id: 'other' },
    { id: 'child', origin: 'subagent', parentSession: 'parent' },
    { id: 'grandchild', origin: 'subagent', parentSession: 'child' },
  ]
  const folded = foldSubagents(sessions)
  const expandedRows = (ids: string[]) => expandedSessionRows(folded, ids)
    .map(({ session, depth, childCount, expanded }) => [session.id, depth, childCount, expanded])
  assert.deepEqual(expandedRows(['child']), [['parent', 0, 1, false], ['other', 0, 0, false]])
  assert.deepEqual(expandedRows(['parent', 'child']), [
    ['parent', 0, 1, true], ['child', 1, 1, true], ['grandchild', 2, 0, false], ['other', 0, 0, false],
  ])
})
