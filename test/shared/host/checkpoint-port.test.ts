// 「请宿主补检查点」这条路的单元面：0.3 起是 sessionData + sessions + sessionProjectionCache.write 的组合。
//
// 这里锁的是**调用顺序**：必须先把恢复标记 flush 落盘，再写检查点，最后关句柄；
// 顺序错了写出来的检查点 seq 会比日志多一条。
import assert from 'node:assert/strict'
import test from 'node:test'

import { hostCheckpointPort } from '../../../src/shared/host/ports.ts'

/** 只提供 `ctx.get(name)` 的最小假上下文，与 optionalService 的探测方式对上。 */
function fakeCtx(services: Record<string, unknown>): unknown {
  return { get: (name: string) => services[name] }
}

test('open → prepare → flush → write → close', async () => {
  const calls: string[] = []
  const ctx = fakeCtx({
    sessionProjectionCache: {
      write: async () => {
        calls.push('write')
      },
    },
    sessionData: {
      open: async () => {
        calls.push('open')
        return {
          flush: async () => {
            calls.push('flush')
          },
          close: async () => {
            calls.push('close')
          },
        }
      },
    },
    sessions: {
      get: () => undefined,
      prepare: () => {
        calls.push('prepare')
        return { id: 's-1' }
      },
    },
  })

  const port = hostCheckpointPort(ctx)
  assert.ok(port, '三件都在时要有端口')
  await port.warm('s-1')
  assert.deepEqual(calls, ['open', 'prepare', 'flush', 'write', 'close'], 'flush 必须在 write 之前、close 在最后')
})

test('会话已经活着时直接写，不再打开同一份数据', async () => {
  const calls: string[] = []
  const live = { id: 's-1' }
  const ctx = fakeCtx({
    sessionProjectionCache: {
      write: async (session: unknown) => {
        calls.push(session === live ? 'write-live' : 'write-other')
      },
    },
    sessionData: {
      open: async () => {
        throw new Error('活会话不该再打开数据')
      },
    },
    sessions: { get: () => live, prepare: () => assert.fail('活会话不该重新构造') },
  })

  const port = hostCheckpointPort(ctx)
  assert.ok(port)
  await port.warm('s-1')
  assert.deepEqual(calls, ['write-live'])
})

test('缺 sessionData：当作这个宿主没有这套动作', () => {
  const ctx = fakeCtx({
    sessionProjectionCache: { write: async () => {} },
    sessions: { get: () => undefined, prepare: () => ({}) },
  })
  assert.equal(hostCheckpointPort(ctx), undefined)
})

test('缺 cache.write：同样当作没有这套动作', () => {
  const ctx = fakeCtx({
    sessionData: { open: async () => ({ flush: async () => {}, close: async () => {} }) },
    sessions: { get: () => undefined, prepare: () => ({}) },
  })
  assert.equal(hostCheckpointPort(ctx), undefined)
})
