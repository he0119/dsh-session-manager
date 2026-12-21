// WebDAV 客户端：四种方法打真服务，多状态响应的宽容解析单独测。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { createDavClient, DavError, parseMultiStatus, replySnippet } from '../../../src/operations/sync/dav.ts'
import { startDavFixture, type DavFixture } from '../../fixtures/dav-fixture.ts'
import { sandboxDir } from '../../fixtures/sandbox.ts'

const SANDBOX = sandboxDir('dav')

function freshRoot(name: string): string {
  const dir = join(SANDBOX, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 起假服务、跑用例、收服务与临时目录（用完立刻删干净）。 */
async function withFixture(
  name: string,
  run: (fixture: DavFixture, client: ReturnType<typeof createDavClient>) => Promise<void>,
  options: {
    /** 假服务要求的凭据。 */
    auth?: { username: string; password: string }
    /** 给客户端用的凭据；缺省与假服务一致（测"凭据错"时给一组不一样的）。 */
    clientAuth?: { username: string; password: string }
  } = {},
): Promise<void> {
  const root = freshRoot(name)
  const fixture = await startDavFixture({ root, ...(options.auth === undefined ? {} : { auth: options.auth }) })
  const credentials = options.clientAuth ?? options.auth
  try {
    await run(fixture, createDavClient({ baseUrl: fixture.url, ...credentials }))
  } finally {
    await fixture.close()
    rmSync(root, { recursive: true, force: true })
  }
}

test('dav：put 自动建父集合，get 原样读回', async () => {
  await withFixture('roundtrip', async (fixture, client) => {
    const payload = Buffer.from('hello 会话\n二进制\x00\x01', 'utf8')
    await client.put('machines/robot-a/sess~0041.dshsess', payload)
    assert.deepEqual(await client.get('machines/robot-a/sess~0041.dshsess'), payload)
    // 父集合是客户端自己建的（宿主 PUT 的上一级不存在时服务器回 409）
    assert.ok(
      fixture.requests.some((line) => line === 'MKCOL /dav/machines'),
      `没建中间集合：${fixture.requests.join(', ')}`,
    )
    assert.deepEqual(readFileSync(join(fixture.root, 'machines', 'robot-a', 'sess~0041.dshsess')), payload)
  })
})

test('dav：get 超过 maxBytes 时拒绝，并说清上限', async () => {
  await withFixture('get-limit', async (_fixture, client) => {
    await client.put('machines/robot-a/big', Buffer.alloc(1024))
    const error = await client.get('machines/robot-a/big', { maxBytes: 16 }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    assert.ok(error instanceof DavError)
    assert.equal(error.status, 413)
    assert.match(error.message, /超过上限 16/)
  })
})

test('dav：list 给出子项的种类与字节数，且不含自己', async () => {
  await withFixture('list', async (_fixture, client) => {
    await client.put('machines/robot-a/index.json', Buffer.from('{"a":1}', 'utf8'))
    await client.ensure('machines/robot-b')
    const entries = await client.list('machines')
    assert.deepEqual(
      entries.map((entry) => `${entry.name}:${entry.kind}`).sort(),
      ['robot-a:collection', 'robot-b:collection'],
    )
    const files = await client.list('machines/robot-a')
    assert.deepEqual(files, [{ name: 'index.json', kind: 'file', bytes: 7 }])
  })
})

test('dav：list 一个不存在的集合返回空数组，而不是抛错', async () => {
  await withFixture('missing', async (_fixture, client) => {
    assert.deepEqual(await client.list('machines'), [])
  })
})

test('dav：get 一个不存在的文件抛出带状态码的 DavError', async () => {
  await withFixture('get404', async (_fixture, client) => {
    const error = await client.get('machines/robot-a/index.json').then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    assert.ok(error instanceof DavError)
    assert.equal(error.status, 404)
    assert.equal(error.method, 'GET')
  })
})

test('dav：ensure 同一个客户端里只发一次 MKCOL', async () => {
  await withFixture('ensure', async (fixture, client) => {
    await client.ensure('machines/robot-a')
    await client.ensure('machines/robot-a')
    assert.equal(fixture.requests.filter((line) => line === 'MKCOL /dav/machines/robot-a').length, 1)
  })
})

test('dav：ensure 撞上远端已有的集合时容忍 405，记下之后不再重复问', async () => {
  await withFixture('ensure-405', async (fixture, client) => {
    // 集合在远端先有了（别的机器建的、或上一次同步建的）：MKCOL 会回 405。
    mkdirSync(join(fixture.root, 'machines', 'robot-a'), { recursive: true })
    await client.ensure('machines/robot-a')
    await client.ensure('machines/robot-a')
    assert.equal(fixture.requests.filter((line) => line === 'MKCOL /dav/machines/robot-a').length, 1)
    // 换一个客户端（每次同步都新建）就要重新问一遍：这一轮的缓存不跨实例，远端可能被别的机器改过。
    const fresh = createDavClient({ baseUrl: fixture.url })
    await fresh.ensure('machines/robot-a')
    assert.equal(fixture.requests.filter((line) => line === 'MKCOL /dav/machines/robot-a').length, 2)
  })
})

test('dav：同一目录里连续 put 只把父集合建一轮（一次推送不再逐文件重发 MKCOL）', async () => {
  await withFixture('put-ensured-once', async (fixture, client) => {
    for (const name of ['a', 'b', 'c']) await client.put(`machines/robot-a/${name}.dshsess`, Buffer.from(name))
    // 三个包：两次 MKCOL（命名空间 + 机器格）与三次 PUT，没有多出来的建目录请求。
    assert.deepEqual(fixture.requests, [
      'MKCOL /dav/machines',
      'MKCOL /dav/machines/robot-a',
      'PUT /dav/machines/robot-a/a.dshsess',
      'PUT /dav/machines/robot-a/b.dshsess',
      'PUT /dav/machines/robot-a/c.dshsess',
    ])
  })
})

test('dav：Basic 凭据不对时如实报 401', async () => {
  const auth = { username: 'alice', password: 's3cret' }
  await withFixture(
    'auth',
    async (_fixture, client) => {
      await assert.rejects(
        () => client.list('machines'),
        (error: unknown) => error instanceof DavError && error.status === 401,
      )
    },
    { auth, clientAuth: { username: 'alice', password: 'wrong' } },
  )
  // 凭据对了就能列出来：同一份假服务配置下换个客户端再来一次
  const root = freshRoot('auth-ok')
  const fixture = await startDavFixture({ root, auth })
  try {
    const client = createDavClient({ baseUrl: fixture.url, ...auth })
    await client.put('machines/robot-a/index.json', Buffer.from('{}', 'utf8'))
    assert.equal((await client.list('machines'))[0]?.name, 'robot-a')
  } finally {
    await fixture.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('dav：传输层失败（连不上的地址）报 status 0 而不是崩掉', async () => {
  const client = createDavClient({ baseUrl: 'http://127.0.0.1:1/dav', timeoutMs: 2_000 })
  const error = await client.list('machines').then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  assert.ok(error instanceof DavError)
  assert.equal(error.status, 0)
})

test('dav：probe 只读地看清资源根、集合与里面有什么（两次 PROPFIND，一个字节都不写）', async () => {
  await withFixture('probe', async (fixture, client) => {
    await client.ensure('machines/robot-a')
    const before = fixture.requests.length
    assert.deepEqual(await client.probe('machines'), {
      rootStatus: 207,
      rootOk: true,
      collectionStatus: 207,
      collectionExists: true,
      entries: [{ name: 'robot-a', kind: 'collection' }],
    })
    // "只读"是这条功能的承诺，所以钉住它发的是什么：恰好两次 PROPFIND。
    assert.deepEqual(
      fixture.requests.slice(before).map((line) => line.split(' ')[0]),
      ['PROPFIND', 'PROPFIND'],
    )
  })
})

test('dav：probe 把"这一层还没建"与"认证不过 / 地址不对 / 连不上"分开报', async () => {
  // 资源根在、要探的集合还没有：404 是正常的第一次（同步会 MKCOL 出来），不是失败。
  await withFixture('probe-missing', async (_fixture, client) => {
    assert.deepEqual(await client.probe('machines'), {
      rootStatus: 207,
      rootOk: true,
      collectionStatus: 404,
      collectionExists: false,
      entries: [],
    })
  })

  // 凭据不对：401 出在资源根那一次上，后面那次不发。
  await withFixture(
    'probe-401',
    async (fixture, client) => {
      const before = fixture.requests.length
      const probe = await client.probe('machines')
      assert.equal(probe.rootStatus, 401)
      assert.equal(probe.rootOk, false)
      assert.equal(probe.collectionStatus, 0, '资源根就没过，不再问第二次')
      assert.deepEqual(probe.entries, [])
      assert.match(String(probe.detail), /401/)
      assert.equal(fixture.requests.length - before, 1)
    },
    { auth: { username: 'alice', password: 's3cret' }, clientAuth: { username: 'alice', password: 'wrong' } },
  )

  // 地址不对（资源根之外）：404。
  const root = freshRoot('probe-404')
  const fixture = await startDavFixture({ root })
  try {
    const client = createDavClient({ baseUrl: `${fixture.url}-typo` })
    const probe = await client.probe('machines')
    assert.equal(probe.rootStatus, 404)
    assert.equal(probe.rootOk, false)
  } finally {
    await fixture.close()
    rmSync(root, { recursive: true, force: true })
  }

  // 连不上：状态码 0 + 原始原因（不抛异常——探测要的是结论）。
  const unreachable = await createDavClient({ baseUrl: 'http://127.0.0.1:1/dav', timeoutMs: 2_000 }).probe('machines')
  assert.equal(unreachable.rootStatus, 0)
  assert.equal(unreachable.rootOk, false)
  assert.ok(typeof unreachable.detail === 'string' && unreachable.detail.length > 0)
})

test('dav：多状态响应解析对前缀、绝对 URL 与实体转义都宽容', () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<D:multistatus xmlns:D="DAV:">',
    // 请求的那个集合自己：必须被滤掉
    '<D:response><D:href>/dav/machines/</D:href><D:propstat><D:prop>',
    '<D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>',
    // 无前缀 + 绝对 URL（有些服务器这么回）
    '<response><href>https://dav.example.com/dav/machines/robot-a/</href><propstat><prop>',
    '<resourcetype><collection/></resourcetype></prop></propstat></response>',
    // 小写前缀 + 实体转义的名字 + 字节数
    '<d:response><d:href>/dav/machines/robot-a/index%20x&amp;y.json</d:href><d:propstat><d:prop>',
    '<d:resourcetype/><d:getcontentlength>42</d:getcontentlength>',
    '</d:prop></d:propstat></d:response>',
    '</D:multistatus>',
  ].join('')
  assert.deepEqual(parseMultiStatus(xml, { path: '/dav/machines', relative: 'machines' }), [
    { name: 'robot-a', kind: 'collection' },
    { name: 'index x&y.json', kind: 'file', bytes: 42 },
  ])
})

test('dav：解析不出 response 时返回空数组（畸形响应不阻塞整次同步）', () => {
  assert.deepEqual(parseMultiStatus('<html>不是 multistatus</html>', { path: '/dav/machines', relative: 'machines' }), [])
})

/**
 * 一个只回固定应答的 `fetch`：MKCOL 一律 405（"已经有了"），其余方法回 `reply` 给的那一份。
 * 用来模拟"请求被另一台反向代理接住"——那台机器对什么请求都回同一句 404。
 */
function cannedFetch(reply: () => Response): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) =>
    init?.method === 'MKCOL' ? new Response(null, { status: 405, statusText: 'Method Not Allowed' }) : reply()) as typeof fetch
}

test('dav：失败的报错带上服务器原话，看得出请求落到了哪台机器', async () => {
  const client = createDavClient({
    baseUrl: 'https://webdav.example.com',
    fetchImpl: cannedFetch(() => new Response('没有这个站点：webdav.example.com', { status: 404, statusText: 'Not Found' })),
  })
  const error = await client.put('dsh-session-manager/attachments/objects/f9/f95f', Buffer.from('x')).then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  assert.ok(error instanceof DavError)
  assert.equal(error.status, 404)
  assert.equal(
    error.message,
    'PUT https://webdav.example.com/dsh-session-manager/attachments/objects/f9/f95f 返回 404 Not Found，' +
      '服务器回复：没有这个站点：webdav.example.com',
  )
  // 「测试连接」走的探测也带同一句：地址解析到别处时，在设置页就能看出来。
  const probe = await client.probe('dsh-session-manager')
  assert.equal(probe.rootStatus, 404)
  assert.match(String(probe.detail), /返回 404 Not Found，服务器回复：没有这个站点：webdav\.example\.com$/)
})

test('dav：服务器原话去掉 HTML、压成一行、截断，与状态说明相同时不重复', async () => {
  const html = '<html><head><title>502</title><style>body{color:red}</style></head>' +
    '<body>\n<h1>Bad   Gateway</h1>\r\n<p>upstream &amp; friends</p></body></html>'
  assert.equal(await replySnippet(new Response(html, { status: 502 })), '502 Bad Gateway upstream & friends')
  // 只重复了状态说明的那种正文（不少服务器 404 就回一句 Not Found）不再说第二遍。
  assert.equal(await replySnippet(new Response('Not Found\n', { status: 404, statusText: 'Not Found' })), undefined)
  assert.equal(await replySnippet(new Response('404 not found', { status: 404, statusText: 'Not Found' })), undefined)
  assert.equal(await replySnippet(new Response('   ', { status: 500 })), undefined)
  assert.equal(await replySnippet(new Response(null, { status: 500 })), undefined)
  // 长正文截到 160 个字（按字符数，中文不被截成半个），末尾带省略号。
  const long = await replySnippet(new Response('错'.repeat(500), { status: 500 }))
  assert.equal(long, `${'错'.repeat(160)}…`)
})

test('dav：读服务器原话只读开头几 KB，不会把一份没完没了的正文读完', async () => {
  let pulled = 0
  let cancelled = false
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1
      controller.enqueue(new TextEncoder().encode('a'.repeat(1024)))
    },
    cancel() {
      cancelled = true
    },
  })
  const reply = await replySnippet(new Response(endless, { status: 500 }))
  assert.equal(reply, `${'a'.repeat(160)}…`)
  assert.ok(pulled <= 8, `读了 ${pulled} 块`)
  assert.ok(cancelled, '读够之后要把剩下的正文取消掉，连接才能放回去')
})
