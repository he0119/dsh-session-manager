import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { chromium } from 'playwright-core'
import { Rolldown } from 'tsdown'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const viewport = { width: 1440, height: 900 }
const testUrl = 'http://dsm-scroll.test/'
const html = '<!doctype html><meta charset="utf-8"><style>html,body,#bench{margin:0;height:100%;} #bench{display:flex;font:14px system-ui,sans-serif;}</style><main id="bench"></main>'
const scenarios = [
  { list: '会话', sessions: 100, projects: 1, selector: '.dsm-manageList > .dsm-listFill', row: '.dsm-rowManage' },
  { list: '会话', sessions: 2000, projects: 1, selector: '.dsm-manageList > .dsm-listFill', row: '.dsm-rowManage' },
  { list: '项目', sessions: 100, projects: 100, selector: '#dsm-tree .dsm-treeList', row: '.dsm-treeRow' },
  { list: '项目', sessions: 2000, projects: 2000, selector: '#dsm-tree .dsm-treeList', row: '.dsm-treeRow' },
]
const { values: options } = parseArgs({ options: {
  browser: { type: 'string' }, client: { type: 'string' }, json: { type: 'boolean' }, rounds: { type: 'string', default: '3' },
} })
const rounds = Number(options.rounds)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 20, '--rounds 须是 1 到 20 的整数')

async function pageRuntime() {
  const bundle = await Rolldown.rolldown({
    input: join(import.meta.dirname, 'scroll-page.mjs'), platform: 'browser',
    transform: { define: { 'process.env.NODE_ENV': '"production"', 'import.meta': '{"env":{"MODE":"production"}}' } },
  })
  try {
    const { output } = await bundle.generate({ format: 'iife' })
    assert.equal(output.length, 1)
    assert.equal(output[0].type, 'chunk')
    return output[0].code
  } finally {
    await bundle.close()
  }
}

function percentile(samples, part) {
  const sorted = [...samples].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * part) - 1)]
}

async function usedTime(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics')
  const seconds = (name) => {
    const metric = metrics.find((entry) => entry.name === name)
    assert.ok(metric, `浏览器没有提供 ${name}`)
    return metric.value * 1000
  }
  return { task: seconds('TaskDuration'), layout: seconds('LayoutDuration'), style: seconds('RecalcStyleDuration') }
}

async function scenarioOf(browser, assets, scenario) {
  const page = await browser.newPage({ viewport, colorScheme: 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(10_000)
  const crashes = []
  page.on('pageerror', (error) => crashes.push(error.message))
  try {
    await page.route('**/*', (route) => route.request().url() === testUrl
      ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort())
    await page.goto(testUrl)
    for (const content of assets) await page.addScriptTag({ content })
    const react = await page.evaluate(({ sessions, projects }) => window.mountScrollBenchmark({ sessions, projects }), scenario)
    await page.locator('.dsm-rowManage').first().waitFor({ state: 'visible' })
    assert.equal(await page.locator('style[data-bench-stylesheet="src/client/Checkbox.module.css"]').count(), 1,
      '官方勾选框的样式应随浏览器产物加载')
    if (scenario.list === '项目') {
      // 单独测项目栏时，右边只显示选中的一个项目，避免两张大表同时滚动测量。
      await page.locator('#dsm-tree .dsm-treePick').nth(1).click()
      await page.waitForFunction(() => document.querySelectorAll('.dsm-rowManage').length === 1)
    }
    const list = page.locator(scenario.selector)
    const rows = list.locator(scenario.row)
    const box = await list.boundingBox()
    assert.ok(box && box.height > 200 && box.width > 100, '滚动区域没有完整显示')
    const scrollTop = () => list.evaluate((element) => element.scrollTop)
    const other = page.locator(scenarios.find((item) => item.list !== scenario.list).selector)
    const otherStart = await other.evaluate((element) => element.scrollTop)
    const distance = 1200
    assert.ok(await list.evaluate((element) => element.scrollHeight - element.clientHeight) >= distance, '场景高度不足以滚动')
    const startRows = await rows.count()
    if (scenario.list === '项目') assert.equal(startRows, scenario.projects + 1, '项目栏应显示所有样例和全部项目入口')
    const build = await page.locator('.dsm-statusVersion').textContent()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' })
    const scroll = (delta) => cdp.send('Input.synthesizeScrollGesture', {
      x: Math.floor(box.x + box.width / 2), y: Math.floor(box.y + box.height / 2),
      yDistance: delta, speed: 2400, gestureSourceType: 'mouse', preventFling: true,
    })
    const snap = async () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    const swipe = async (delta) => {
      const from = await scrollTop()
      await scroll(delta)
      const to = await scrollTop()
      assert.ok((to - from) * Math.sign(-delta) >= distance * 0.9, `滚动未走完规定距离 ${from} 到 ${to}`)
      return to
    }
    await swipe(-distance)
    await snap()
    const samples = []
    let peakRows = Math.max(startRows, await rows.count())
    const idleFrame = await page.evaluate(async () => {
      window.beginScrollFrames()
      for (let i = 0; i < 13; i += 1) await new Promise(requestAnimationFrame)
      const intervals = window.endScrollFrames().sort((a, b) => a - b)
      return intervals[Math.floor(intervals.length / 2)]
    })
    assert.ok(idleFrame > 0, '浏览器没有提供空闲时的画面帧间隔')
    for (let index = 0; index < rounds; index += 1) {
      await list.evaluate((element) => { element.scrollTop = 0 })
      await snap()
      const before = await usedTime(cdp)
      await page.evaluate(() => window.beginScrollFrames())
      const top = await swipe(-distance)
      const frames = await page.evaluate(() => window.endScrollFrames())
      const after = await usedTime(cdp)
      assert.ok(frames.length >= 3, '有效画面帧样本不足')
      peakRows = Math.max(peakRows, await rows.count())
      samples.push({
        frames, distance: top, task: after.task - before.task,
        layout: after.layout - before.layout, style: after.style - before.style,
      })
    }
    assert.deepEqual(crashes, [])
    assert.deepEqual(await page.evaluate(() => window.unexpectedBenchmarkRequests), [])
    assert.equal(await other.evaluate((element) => element.scrollTop), otherStart, '另一张列表应留在原来的位置')
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0, '页面外层没有跟着滚动')
    const frames = samples.flatMap((sample) => sample.frames)
    return {
      list: scenario.list, sessions: scenario.sessions, projects: scenario.projects, build: build?.trim(), react,
      rows: peakRows, idleFrame, frameP95: percentile(frames, 0.95), frameMax: Math.max(...frames),
      slowFrames: frames.filter((time) => time > idleFrame * 1.5).length, frameCount: frames.length,
      taskMedian: percentile(samples.map((sample) => sample.task), 0.5),
      layoutAndStyleMedian: percentile(samples.map((sample) => sample.layout + sample.style), 0.5),
      samples,
    }
  } finally {
    await page.close()
  }
}

async function main() {
  const client = options.client ? resolve(options.client) : join(root, 'lib', 'client.js')
  const assetPaths = [require.resolve('@deepseek-ai/dsh-client-ui-primitives/client'), client]
  const assets = [await pageRuntime(), ...await Promise.all(assetPaths.map((path) => readFile(path, 'utf8')))]
  const browser = await chromium.launch({ executablePath: options.browser ?? process.env.DSM_SCROLL_BROWSER })
  try {
    const results = []
    for (const scenario of scenarios) results.push(await scenarioOf(browser, assets, scenario))
    const output = { browser: browser.version(), viewport, rounds, results }
    if (options.json) process.stdout.write(JSON.stringify(output, null, 2) + '\n')
    else {
      process.stdout.write(`Chromium ${output.browser}，React ${results[0].react}，${viewport.width}×${viewport.height}，各滚动 ${rounds} 次\n`)
      console.table(results.map((row) => ({
        列表: row.list, 会话: row.sessions, 项目: row.projects, 创建行数: row.rows,
        '95% 帧间隔（毫秒）': row.frameP95.toFixed(1), '最慢帧间隔（毫秒）': row.frameMax.toFixed(1),
        慢帧占比: `${(row.slowFrames / row.frameCount * 100).toFixed(1)}%`,
        '主线程用时（毫秒）': row.taskMedian.toFixed(1), '样式和布局（毫秒）': row.layoutAndStyleMedian.toFixed(1),
      })))
      process.stdout.write(`插件 ${results[0].build}\n`)
    }
  } finally {
    await browser.close()
  }
}

await main()
