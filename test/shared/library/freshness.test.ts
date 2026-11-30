// 缓存新鲜判据只有这一份（见 `src/shared/library/freshness.ts`）：扫库的 header 缓存与标题记忆都按它
// 决定"上次读到的内容现在还算不算数"。这里钉的是那条 git 式 racy 规则：同一秒里动过的文件不可信。
import assert from 'node:assert/strict'
import test from 'node:test'

import { trustable } from '../../../src/shared/library/freshness.ts'

test('trustable：文件在记录那一秒之前就安静了才算数', () => {
  assert.equal(trustable(1000, 2500), true, '两秒之前写好的文件，现在仍然可信')
  assert.equal(trustable(999, 1000), true, '跨过一秒刻度就算安静了')
  assert.equal(trustable(2000, 2400), false, '与记录时刻落在同一秒：那一秒里可能又写了一次，看不出来')
  assert.equal(trustable(2500, 2400), false, 'mtime 比记录还晚（时钟回拨、未来文件）：不信')
})