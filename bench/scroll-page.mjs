import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import * as clientStore from '@deepseek-ai/dsh-client-store'

// 使用浏览器构建产物里的真实组件。这里实现宿主给这一页的模块、页面注册与清单数据。
const factories = new Map()
const modules = new Map([
  ['react', React],
  ['react/jsx-runtime', jsxRuntime],
  ['react-dom', ReactDOM],
  ['@deepseek-ai/dsh-client-store', clientStore],
])
function load(specifier, owner) {
  const id = specifier.startsWith('./') ? `${owner}/${specifier.slice(2)}` : specifier.replace(/\/client$/, '')
  if (modules.has(id)) return modules.get(id)
  const entry = factories.get(id)
  if (!entry) throw new Error(`测试页缺少模块 ${specifier}`)
  for (const [path, descriptor] of Object.entries(entry.meta?.().stylesheets ?? {})) {
    const style = document.createElement('style')
    style.dataset.benchStylesheet = path
    style.textContent = descriptor.text({ asset: (reference) => reference })
    document.head.append(style)
  }
  const value = entry.factory((name) => load(name, entry.id))
  modules.set(id, value)
  return value
}
window.__ModuleLoader__ = {
  load(entry) {
    factories.set(entry.chunk ? `${entry.id}/${entry.chunk}` : entry.id, entry)
  },
}

function syntheticState(sessionCount, projectCount) {
  const workspaces = Array.from({ length: projectCount }, (_, index) => ({
    id: `project-${index}`,
    title: `滚动样例项目 ${String(index + 1).padStart(4, '0')}`,
    path: `/scroll-benchmark/project-${index}`,
    sessionIds: [],
  }))
  const sessions = Array.from({ length: sessionCount }, (_, index) => {
    const project = workspaces[index % projectCount]
    const id = `session-${index}`
    project.sessionIds.push(id)
    return {
      id, title: `滚动样例会话 ${String(index + 1).padStart(4, '0')}`,
      cwd: project.path, dir: `${project.path}/${id}`, createdAt: 1_760_000_000_000 - index * 60_000,
      version: 4, generations: [4], bytes: 2048 + index, files: [], blank: false,
      archived: index % 20 === 19, live: false, ungrouped: false,
    }
  })
  return {
    sessions, workspaces, problems: [], sessionsRoot: '/scroll-benchmark',
    registryPath: '/scroll-benchmark/workspace.json', sync: null,
    archiveAvailable: true, retitleAvailable: true,
  }
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
})

window.mountScrollBenchmark = ({ sessions, projects }) => {
  const state = syntheticState(sessions, projects)
  const { sessions: _sessions, workspaces: _workspaces, ...meta } = state
  window.unexpectedBenchmarkRequests = []
  window.fetch = async (url) => {
    const path = new URL(url, location.href).pathname
    switch (path) {
      case '/dsh-session-manager/api/panel/events': {
        const payload = [{ type: 'ready', meta }, { type: 'snapshot', state }]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
        // 保持事件流打开，避免页面在测量时因重连而重复读取清单。
        const stream = new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(payload)) })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      case '/dsh-session-manager/api/backups': return json({ backups: [] })
      case '/dsh-session-manager/api/remote': return json({ error: '未配置同步' }, 409)
      default:
        window.unexpectedBenchmarkRequests.push(path)
        return json({ error: `基准没有提供 ${path}` }, 404)
    }
  }

  let page
  let dictionary
  const t = (key, params) => (dictionary?.[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => params?.[name] ?? match)
  load('@he0119/dsh-session-manager').apply({
    effect: (callback) => callback(),
    inject: (_services, callback) => callback({}),
    locale: {
      register: (_namespace, dicts) => { dictionary = dicts.zh; return () => {} },
      bind: () => t,
    },
    slots: {
      inject: (_slot, callback) => callback(),
      register(registration, component) {
        if (registration.name === 'main' && registration.key === 'session-manager') page = { registration, component }
        return () => {}
      },
    },
  })
  if (!page) throw new Error('客户端产物没有注册会话管理页')
  createRoot(document.getElementById('bench')).render(React.createElement(page.component, {
    ...page.registration.inject?.(), t,
  }))
  return React.version
}

let frameRequest
let frameTimes = []
window.beginScrollFrames = () => {
  frameTimes = []
  const frame = (time) => {
    frameTimes.push(time)
    frameRequest = requestAnimationFrame(frame)
  }
  frameRequest = requestAnimationFrame(frame)
}
window.endScrollFrames = () => {
  cancelAnimationFrame(frameRequest)
  return frameTimes.slice(1).map((time, index) => time - frameTimes[index])
}
