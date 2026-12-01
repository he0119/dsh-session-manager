// test/client/operations/manage/workspace-rail.test.ts — 左栏那几行由谁决定。
//
// 为什么值得钉：左栏是可折叠的树，错了不报错、只是「展开之后少一条」或「折叠了还挂着子行」。
// 三件事都是判据：哪些行出现、什么顺序、三角点一下是加还是减。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  expandTo,
  railRows,
  toggleExpanded,
  type RailGroup,
} from '../../../../src/client/operations/manage/workspaceRail.ts'

/** 一个工作区；会话只写 id，别的字段这一层不读。 */
const group = (path: string, ids: readonly string[]): RailGroup => ({
  path,
  name: path === '' ? '没有工作目录的会话' : path,
  tip: path,
  count: ids.length,
  sessions: ids.map((id) => ({ id, title: id, tip: id, time: '刚刚', subagent: false })),
})

const groups = [group('/a', ['a1', 'a2']), group('/b', ['b1']), group('', ['n1'])]

test('全折叠：一个工作区一行，不吐会话行', () => {
  const rows = railRows(groups, new Set())
  assert.deepEqual(
    rows.map((row) => (row.kind === 'group' ? `组:${row.path}` : `会话:${row.id}`)),
    ['组:/a', '组:/b', '组:'],
  )
  assert.ok(rows.every((row) => row.kind !== 'group' || row.open === false), '折叠着的组自己那行是 open=false')
})

test('展开某个工作区：它那行变成 open=true，紧跟它自己的会话，顺序照组内给的顺序', () => {
  const rows = railRows(groups, new Set(['/a']))
  assert.deepEqual(
    rows.map((row) => (row.kind === 'group' ? `组:${row.path}:${row.open}` : `会话:${row.id}`)),
    ['组:/a:true', '会话:a1', '会话:a2', '组:/b:false', '组::false'],
  )
})

test('没有工作目录那一组也能展开：路径是空串，照样当键用', () => {
  const rows = railRows(groups, new Set(['']))
  assert.deepEqual(
    rows.map((row) => (row.kind === 'group' ? `组:${row.path}` : `会话:${row.id}`)),
    ['组:/a', '组:/b', '组:', '会话:n1'],
  )
})

test('三角：收起着的加上、展开着的去掉，原集合不动', () => {
  const before = new Set<string>()
  const opened = toggleExpanded(before, '/a')
  assert.deepEqual([...opened], ['/a'])
  assert.deepEqual([...before], [], '原集合不该被就地改掉')
  assert.deepEqual([...toggleExpanded(opened, '/a')], [], '再点一下就收起来')
  assert.deepEqual([...toggleExpanded(before, '')], [''], '空串那一组也点得动')
})

test('expandTo：只在没展开时换一份，展开了就返回同一个引用（省一次重画）', () => {
  const before = new Set<string>()
  const opened = expandTo(before, '/a')
  assert.deepEqual([...opened], ['/a'])
  assert.equal(expandTo(opened, '/a'), opened, '已经展开着就原样返回')
  assert.deepEqual([...opened], ['/a'], '点第二次不该把它收起来')
})
