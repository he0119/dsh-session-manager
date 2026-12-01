// test/client/operations/manage/list-groups.test.ts — 列表按工作区分组时，组与组内的先后。
//
// 为什么值得钉：分组把清单的次序重新切了一遍，切错了不报错——只会让「我刚按大小排过」这件事在组之间
// 悄悄失效，或者让同一组的行散成两堆。判据见
// .agents/notes/implemented/feature/2026-09-28-*.md 那套「折叠只改画不画」的规矩。
import assert from 'node:assert/strict'
import test from 'node:test'

import { groupInOrder, toggleCollapsed } from '../../../../src/client/operations/manage/listGroups.ts'

const row = (id: string, cwd: string) => ({ id, cwd })

test('按 cwd 聚组，组的先后按这一组第一条出现的位置', () => {
  const rows = [
    row('a1', '/a'),
    row('b1', '/b'),
    row('a2', '/a'),
    row('c1', ''),
  ]
  assert.deepEqual(
    groupInOrder(rows).map((group) => [group.path, group.rows.map((item) => item.id)]),
    [
      ['/a', ['a1', 'a2']],
      ['/b', ['b1']],
      ['', ['c1']],
    ],
    '同一组的行聚到一起，组内保持原次序（排序在每一组里继续成立）',
  )
})

test('没有 cwd 的那一组用哨兵当键，不会与真实路径撞上', () => {
  const groups = groupInOrder([row('x', '')])
  assert.equal(groups[0].path, '')
  assert.notEqual(groups[0].key, '')
})

test('一行都没有时一组也没有（不画空组头）', () => {
  assert.deepEqual(groupInOrder([]), [])
})

test('组头点一下：收起着的展开、展开着的收起，原集合不动', () => {
  const before = new Set<string>()
  const closed = toggleCollapsed(before, '/a')
  assert.deepEqual([...closed], ['/a'])
  assert.deepEqual([...before], [], '原集合不该被就地改掉')
  assert.deepEqual([...toggleCollapsed(closed, '/a')], [], '再点一下就展开')
})
