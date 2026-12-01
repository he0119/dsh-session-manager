// test/client/operations/manage/generationText.test.ts — 右栏「日志格式」那一格的话。
//
// 为什么值得钉：这一格原先写"第 4 代（共 2 代）"，只说个数，看不出留的是哪两代、宿主读的是哪一份。
// 判据见 .agents/notes/implemented/bug-fix/2026-12-01-legacy-session-headers-scan-isolation.md。
import assert from 'node:assert/strict'
import test from 'node:test'

import { generationsText } from '../../../../src/client/operations/manage/generationText.ts'

/** 翻译假对象：把键与参数拼成一句可比较的字符串（与界面冒烟同一标准）。 */
const t = (key: string, params?: Record<string, unknown>): string =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`

test('只留一代：写代次本身，不套那句话', () => {
  assert.equal(generationsText({ version: 4, generations: [4] }, t), 'v4')
})

test('留着几代：逐个列出来，并标出读的是哪一份', () => {
  assert.equal(
    generationsText({ version: 4, generations: [3, 4] }, t),
    'manage.detail.formatGenerations:{"generations":"v3、v4","current":"v4"}',
  )
  assert.equal(
    generationsText({ version: 4, generations: [1, 2, 3, 4] }, t),
    'manage.detail.formatGenerations:{"generations":"v1、v2、v3、v4","current":"v4"}',
  )
})

test('老宿主没报 generations：退回只写 version 那一代', () => {
  assert.equal(generationsText({ version: 3 }, t), 'v3')
  assert.equal(generationsText({ version: 3, generations: [] }, t), 'v3')
})
