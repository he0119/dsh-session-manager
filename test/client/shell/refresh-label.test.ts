// test/client/shell/refresh-label.test.ts — 页头「刷新」那枚按钮写哪一句。
//
// 为什么值得钉：库没变时这一趟只有几十毫秒，「读取中…」闪一下等于什么都没说，于是有了「已是最新」
// 这一档。三档判错了不会报错，只会让按钮说错话（读着却写「已是最新」，或者刚刷新完又写回「刷新」）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { headerRefreshLabel } from '../../../src/client/shell/refreshLabel.ts'

test('读着的时候写「读取中…」', () => {
  assert.equal(headerRefreshLabel(true, false), 'loading')
  // 正在读的时候「已是最新」还没轮到它——上一轮的确认没收回也不该盖掉进度。
  assert.equal(headerRefreshLabel(true, true), 'loading')
})

test('刚刷新完写「已是最新」，收回之后回到「刷新」', () => {
  assert.equal(headerRefreshLabel(false, true), 'page.refreshed')
  assert.equal(headerRefreshLabel(false, false), 'page.refresh')
})
