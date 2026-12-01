// 发现阶段只读文件开头那一段（`src/shared/library/discovery.ts` 的 `readLogHeader()`）。
//
// 为什么值得单独钉：整库 1003 个日志文件合计 619 MB，而 header 那一帧实测只有 168～299 字节——为它读整份
// 是这个库里最贵的一次白读。改成只读前缀之后有两条边界必须守住：
//   1. 报出去的**字节数**仍是整份文件（界面那一列与同步的内容指纹比的是整份日志）；
//   2. 首帧万一比前缀还大，必须退回读整份，而不是把这条会话丢掉。
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { decompress } from 'fzstd'

import { locateSession, readLogHeader, scanAllAsync } from '../../../src/shared/library/discovery.ts'
import { generationLogFilename } from '../../../src/shared/paths.ts'
import type { DecodeAll, SessionHeader } from '../../../src/shared/types.ts'
import { encodeRawFrame } from '../../../src/shared/log/zstd-frame.ts'
import { sandboxDir } from '../../fixtures/sandbox.ts'

const SANDBOX = sandboxDir('discovery')

const decodeAll: DecodeAll = (buf: Uint8Array): string => Buffer.from(decompress(buf)).toString('utf8')

function resetSandbox(): string {
  rmSync(SANDBOX, { recursive: true, force: true })
  mkdirSync(SANDBOX, { recursive: true })
  return SANDBOX
}

function headerOf(id: string, extra: Record<string, unknown> = {}): SessionHeader & Record<string, unknown> {
  return {
    type: 'session',
    version: 4,
    id,
    createdAt: 1000,
    cwd: '/tmp/project',
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  }
}

/** 写一个代次日志：首帧是 header 行，后面按需跟几帧。 */
function writeLog(
  dir: string,
  header: Record<string, unknown>,
  tail: readonly string[] = [],
  version = 4,
): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, generationLogFilename(version, 'zstd'))
  writeFileSync(
    path,
    Buffer.concat([JSON.stringify(header), ...tail].map((line) => encodeRawFrame(`${line}\n`))),
  )
  return path
}

test('readLogHeader：只看开头一段，但报的字节数是整份文件', () => {
  const root = resetSandbox()
  const huge = 'x'.repeat(400 * 1024)
  const path = writeLog(join(root, 'big'), headerOf('session-big'), [JSON.stringify({ type: 'user/message', seq: 0, data: { text: huge } })])

  const { header, bytes } = readLogHeader(path, decodeAll)
  assert.equal(header.id, 'session-big')
  // 整份约 400 KB，读的只是开头 64 KB：报出去的数字必须是整份（否则界面上的大小与同步比的内容对不上）。
  assert.equal(bytes, statSync(path).size)
  assert.ok(bytes > 400 * 1024, `应当报整份大小，实际 ${bytes}`)
})

test('readLogHeader：首帧比前缀还大时退回读整份，不丢这条会话', () => {
  const root = resetSandbox()
  // 把 header 那一行本身撑到 64 KB 以上：前缀里没有完整的那一帧，只能整份读。
  const path = writeLog(join(root, 'fat'), headerOf('session-fat', { padding: 'y'.repeat(80 * 1024) }))

  const { header, bytes } = readLogHeader(path, decodeAll)
  assert.equal(header.id, 'session-fat')
  assert.equal(bytes, statSync(path).size)
})

test('scanAllAsync：整库扫描照旧报每条会话的字节数合计（只读前缀不等于只报前缀）', async () => {
  const root = resetSandbox()
  const tail = [JSON.stringify({ type: 'user/message', seq: 0, data: { text: 'z'.repeat(200 * 1024) } })]
  const a = writeLog(join(root, '--tmp-project--', 'session-a'), headerOf('session-a'), tail)
  const b = writeLog(join(root, '--tmp-project--', 'session-b'), headerOf('session-b'))

  const sessions = await scanAllAsync(root, decodeAll)
  const byId = new Map(sessions.map((session) => [session.id, session]))
  assert.equal(byId.get('session-a')!.files.reduce((sum, file) => sum + file.bytes, 0), statSync(a).size)
  assert.equal(byId.get('session-b')!.files.reduce((sum, file) => sum + file.bytes, 0), statSync(b).size)
  assert.ok(statSync(a).size > 200 * 1024)
})

test('scanAllAsync：日志改写后立刻再扫，读到的必须是新的（缓存的判据是 size + mtime）', async () => {
  const root = resetSandbox()
  const dir = join(root, '--tmp-project--', 'session-a')
  const path = writeLog(dir, headerOf('session-a', { cwd: '/tmp/aaa' }))
  assert.equal((await scanAllAsync(root, decodeAll))[0]?.cwd, '/tmp/aaa')

  // 同一秒里改写（清空再写）：大小可能一样，只有 mtime 变——缓存必须认出来。
  writeLog(dir, headerOf('session-a', { cwd: '/tmp/bbb' }))
  assert.equal((await scanAllAsync(root, decodeAll))[0]?.cwd, '/tmp/bbb')

  // 追加 eventos：header 没变，但报出去的字节数必须跟着文件走。
  writeLog(dir, headerOf('session-a', { cwd: '/tmp/bbb' }), [JSON.stringify({ type: 'user/message', seq: 0 })])
  assert.equal((await scanAllAsync(root, decodeAll))[0]?.files[0]?.bytes, statSync(path).size)
})

test('scanAllAsync：分目录让出不换内容（两次结果一致）', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-a'), headerOf('session-a', { createdAt: 3000 }))
  writeLog(join(root, '--proj-b--', 'session-b'), headerOf('session-b', { createdAt: 2000 }))
  writeLog(join(root, '--proj-b--', 'session-c'), headerOf('session-c', { createdAt: 1000 }))

  const first = await scanAllAsync(root, decodeAll)
  const second = await scanAllAsync(root, decodeAll)
  assert.deepEqual(second, first)
})

test('scanAllAsync：文件没动时紧接着再扫不再解一次 header（信的是文件的时间戳，不是记录的年龄）', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-a'), headerOf('session-a'))
  writeLog(join(root, '--proj-b--', 'session-b'), headerOf('session-b'))
  // 等一秒：让文件的 mtime 落到上一格。真实库里文件早就安静了，这一秒只是在测试里补出来。
  await new Promise((resolve) => setTimeout(resolve, 1100))

  let decodes = 0
  const counting: DecodeAll = (buf) => {
    decodes += 1
    return decodeAll(buf)
  }
  await scanAllAsync(root, counting)
  const firstPass = decodes
  assert.ok(firstPass > 0, '第一遍总得读一次')

  await scanAllAsync(root, counting)
  assert.equal(decodes, firstPass, '第二遍紧接着扫，文件没动就不该再解 header')
})

test('scanAllAsync：一个项目目录里也按会话让出，不是整目录读完才让', async () => {
  const root = resetSandbox()
  for (let index = 0; index < 20; index += 1) {
    const id = `session-${String(index).padStart(2, '0')}`
    writeLog(join(root, '--proj-a--', id), headerOf(id, { createdAt: 1000 + index }))
  }
  let yielded = false
  let sawProgressAfterYield = false
  const sessions = await scanAllAsync(root, decodeAll, {
    onProgress: (done) => {
      if (done === 0) setImmediate(() => { yielded = true })
      if (done >= 16 && yielded) sawProgressAfterYield = true
    },
  })
  assert.equal(sessions.length, 20)
  assert.equal(sawProgressAfterYield, true, '第 16 条之后应当已经让出过一次事件循环')
})

// 按 id 直接定位：内容视图每翻一页都要定位一次，所以它不能是"扫一遍整库再筛"。
// 这组用例同时钉住兜底：目录名不是 id 的编码时仍要能找到，找不到才算真的没有。
test('locateSession：只读这一条，不为其它会话折标题（整库扫一遍会为每条都调一次）', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-a'), headerOf('session-a', { createdAt: 3000 }))
  writeLog(join(root, '--proj-a--', 'session-b'), headerOf('session-b', { createdAt: 2000 }))
  writeLog(join(root, '--proj-b--', 'session-c'), headerOf('session-c', { createdAt: 1000 }))

  const titled: string[] = []
  const record = { title: '投影里的标题' }
  const session = await locateSession(root, 'session-a', decodeAll, {
    projection: (query) => {
      assert.equal(query.id, 'session-a', '只为这一条读投影记录')
      return record
    },
    resolveTitle: (query) => {
      titled.push(query.id)
      return query.id === 'session-a' ? '只该问这一条' : undefined
    },
  })

  assert.equal(session?.id, 'session-a')
  assert.equal(session?.createdAt, 3000)
  assert.equal(session?.meta, record)
  assert.equal(session?.title, '只该问这一条')
  assert.deepEqual(titled, ['session-a'], '整库扫描会给三条都折一遍标题')
})

test('locateSession：库里没有这条时 undefined', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-a'), headerOf('session-a'))

  assert.equal(await locateSession(root, 'session-missing', decodeAll), undefined)
})

test('locateSession：同一个 id 在两个项目目录里时取新建的那一条', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-dup'), headerOf('session-dup', { createdAt: 1000 }))
  writeLog(join(root, '--proj-b--', 'session-dup'), headerOf('session-dup', { createdAt: 5000 }))

  assert.equal((await locateSession(root, 'session-dup', decodeAll))?.createdAt, 5000)
})

test('locateSession：目录名不是 id 的编码时退回整库扫一遍，仍然找得到', async () => {
  const root = resetSandbox()
  // 手改过 / 早期版本留下的库：目录名叫别的，header 里才是真 id。
  writeLog(join(root, '--proj-a--', 'not-the-encoded-id'), headerOf('session-odd'))

  assert.equal((await locateSession(root, 'session-odd', decodeAll))?.id, 'session-odd')
})

test('locateSession：目录名对得上、header 里的 id 对不上时不算这条会话，但那条会话本身还找得到', async () => {
  const root = resetSandbox()
  writeLog(join(root, '--proj-a--', 'session-x'), headerOf('session-y'))

  // 目录名叫 session-x，里面却是 session-y：按 id 找 session-x 不能被同名目录骗过去。
  assert.equal(await locateSession(root, 'session-x', decodeAll), undefined)
  // 而 session-y 确实在库里（整库扫描也列得出它），兜底要把它找出来，不能因为目录名怪就丢。
  assert.equal((await locateSession(root, 'session-y', decodeAll))?.id, 'session-y')
})

// 各代次的会话头：v0/v1 的物理头没有 `isSeeded`，用可选的 `seedLength`（继承前缀多长）表示"带种子"
// （DSH 的 session-format-v0-to-v1 就是这么读的）。以前这里按 v4 的必填集核字段，老日志被当成坏文件，
// 一处读失败还把整个项目目录带下去——本机一份 v0 日志让 ledger 的 15 条会话全不见了。
test('readLogHeader：v0 的头部没有 isSeeded，按"没带种子"补齐，不再当坏日志', () => {
  const root = resetSandbox()
  const path = writeLog(
    join(root, 'legacy'),
    { type: 'session', version: 0, id: 'session-v0', createdAt: 1000, cwd: '/tmp/project', delegationDepth: 0 },
    [],
    0,
  )

  const { header } = readLogHeader(path, decodeAll)
  assert.equal(header.id, 'session-v0')
  assert.equal(header.version, 0)
  assert.equal(header.isSeeded, false)
  assert.equal(header.delegationDepth, 0)
})

test('readLogHeader：v1 用 seedLength 表示带种子，折成 isSeeded', () => {
  const root = resetSandbox()
  const seeded = writeLog(
    join(root, 'seed-a'),
    { type: 'session', version: 1, id: 'session-seeded', createdAt: 1000, cwd: '/tmp/project', seedLength: 12 } as never,
    [],
    1,
  )
  const plain = writeLog(
    join(root, 'seed-b'),
    { type: 'session', version: 1, id: 'session-plain', createdAt: 1000, cwd: '/tmp/project' } as never,
    [],
    1,
  )

  assert.equal(readLogHeader(seeded, decodeAll).header.isSeeded, true)
  assert.equal(readLogHeader(plain, decodeAll).header.isSeeded, false)
})

test('扫描：多代次目录报**最高**那一代，老代次并排躺着也不丢这条会话', async () => {
  const root = resetSandbox()
  const dir = join(root, '--proj-a--', 'session-a')
  // 与真实库同一个形状：v0 是更早写下的那一代，v3 是后来整体重写出来的。
  writeLog(
    dir,
    { type: 'session', version: 0, id: 'session-a', createdAt: 1000, cwd: '/tmp/aaa', delegationDepth: 0 },
    [],
    0,
  )
  writeLog(dir, headerOf('session-a', { version: 3, cwd: '/tmp/aaa' }), [], 3)

  const sessions = await scanAllAsync(root, decodeAll)
  assert.equal(sessions.length, 1, '两代并排仍然是同一条会话')
  assert.equal(sessions[0]?.version, 3, '报的是宿主真正读的那一代')
  assert.deepEqual(
    sessions[0]?.files.map((file) => file.version),
    [0, 3],
    '两代的字节都还在这条会话里（同步与大小统计要用）',
  )
})

test('scanAllAsync：一个会话目录读不动只丢那一条，同项目的其它会话照旧列出', async () => {
  const root = resetSandbox()
  const project = join(root, '--proj-a--')
  writeLog(join(project, 'session-good'), headerOf('session-good', { createdAt: 3000 }))
  writeLog(join(project, 'session-also-good'), headerOf('session-also-good', { createdAt: 2000 }))
  // 坏掉的那一条：文件在，字节不是 zstd 帧，header 读不出来。
  const broken = join(project, 'session-broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, generationLogFilename(4, 'zstd')), Buffer.from('not a zstd frame at all'))

  const sessions = await scanAllAsync(root, decodeAll)
  assert.deepEqual(
    sessions.map((session) => session.id),
    ['session-good', 'session-also-good'],
    '坏掉的那一条自己消失，不带走同一个项目目录里的邻居',
  )
})
