// 「请宿主补检查点」这条路的单元面：0.3 起是 sessionData + sessions + sessionProjectionCache.write 的组合。
//
// 这里锁的是**调用顺序**：必须先把恢复标记 flush 落盘，再写检查点，最后关句柄；
// 顺序错了写出来的检查点 seq 会比日志多一条。
import assert from 'node:assert/strict'
import test from 'node:test'

import { hostCheckpointPort, hostRegistryPort } from '../../../src/shared/host/ports.ts'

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

/** 一条日志里有 `events` 的已存会话；记下写进去的事件与每一步的先后。 */
function storedSession(events: Array<{ type: string; data: unknown }>): { ctx: unknown; calls: string[]; log: unknown[] } {
  const calls: string[] = []
  const log: unknown[] = [...events]
  const ctx = fakeCtx({
    sessionProjectionCache: { write: async () => void calls.push('write') },
    sessionData: {
      open: async () => ({
        get seq() {
          return log.length
        },
        readEvents: async () => log,
        append: (added: readonly unknown[]) => {
          calls.push('append')
          log.push(...added)
        },
        flush: async () => void calls.push('flush'),
        close: async () => void calls.push('close'),
      }),
    },
    sessions: {
      get: () => undefined,
      prepare: () => {
        calls.push('prepare')
        return {}
      },
    },
  })
  return { ctx, calls, log }
}

test('记过别的环境：在 prepare 之前补一条指向目标环境的 environment/change', async () => {
  const stored = storedSession([
    { type: 'environment/change', data: { id: 'env-old' } },
    { type: 'turn/end', data: {} },
  ])
  await hostCheckpointPort(stored.ctx)!.warm('s-1', 'env-new')
  assert.deepEqual(stored.calls, ['append', 'prepare', 'flush', 'write', 'close'])
  const added = stored.log.at(-1) as { type: string; seq: number; data: unknown }
  assert.deepEqual([added.type, added.seq, added.data], ['environment/change', 2, { id: 'env-new' }])
})

test('没记过环境、已经是目标环境、或没给目标：日志一条都不加', async () => {
  const none = storedSession([{ type: 'turn/end', data: {} }])
  await hostCheckpointPort(none.ctx)!.warm('s-1', 'env-new')
  assert.equal(none.log.length, 1, '没记过的由宿主下一轮自己记')

  const same = storedSession([
    { type: 'environment/change', data: { id: 'env-old' } },
    { type: 'environment/change', data: { id: 'env-new' } },
  ])
  await hostCheckpointPort(same.ctx)!.warm('s-1', 'env-new')
  assert.equal(same.log.length, 2, '只看最后一条')

  const sync = storedSession([{ type: 'environment/change', data: { id: 'env-other-machine' } }])
  await hostCheckpointPort(sync.ctx)!.warm('s-1')
  assert.equal(sync.log.length, 1, '同步不给目标，日志不能变，否则两台机器会来回推送')
})

test('刷新索引：两步之间不让出，活着但没落盘的会话不会有一刻不在索引里', async () => {
  const index = new Set(['live'])
  const seen: boolean[] = []
  const ctx = fakeCtx({
    sessionPersistence: { list: async () => [{ header: { id: 'stored' } }] },
    workspaceRegistry: {
      create: async () => ({ id: 'ws' }),
      get: () => undefined,
      delete: async () => true,
      replaceHeaderIndex: (headers: Array<{ id: string }>) => {
        index.clear()
        for (const header of headers) index.add(header.id)
        // 排在这一步之后的别的写入：看到的索引必须已经补齐。
        queueMicrotask(() => seen.push(index.has('live')))
      },
      indexLiveSessions: () => void index.add('live'),
    },
  })
  await hostRegistryPort(ctx)!.refreshIndex()
  assert.deepEqual(seen, [true])
})
