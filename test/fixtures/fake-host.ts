/**
 * 假宿主：按官方规则删会话、改注册表，状态就存在测试用的会话库与注册表文件里。
 *
 * 照着 `dsh-workspace` 的 `deleteSession()` 写：后代（子智能体与侧边对话）跟着删、父会话还在时拒绝单独删
 * 子智能体、先问检查步骤再动手、最后清归属 / 归档 / 置顶。展开后代那一段特意不用本插件自己的实现，否则
 * 插件算错范围时两边会一起错。
 *
 * @module dsh-session-manager/test/fake-host
 */
import { existsSync, rmSync } from 'node:fs'

import type { RegistryOps } from '../../src/shared/host/ports.ts'
import { scanAllAsync } from '../../src/shared/library/discovery.ts'
import { readRegistry, writeRegistryAtomic } from '../../src/shared/registry.ts'
import type { DecodeAll, HostRegistryPort, SessionDeletionPort, WorkspaceRegistryState } from '../../src/shared/types.ts'
import { environmentOf } from './registry.ts'

/** 官方错误靠类名辨认，所以这里的类名要与官方一致。 */
export class SessionAlreadyOwnedError extends Error {}
export class WorkspaceSessionReleaseTimeoutError extends Error {}
class WorkspaceUnknownSessionError extends Error {}
class WorkspaceSessionDeleteOriginError extends Error {}

export interface FakeHostOptions {
  sessionsRoot: string
  registryPath: string
  decodeAll: DecodeAll
  /** 会话都停下之后、问检查步骤之前（模拟预览与删除之间发生的事）。 */
  beforeCheck?: (sessionId: string) => void
  /** 删到这条会话时抛出的错。 */
  failOn?: (sessionId: string) => Error | undefined
}

export interface FakeHost {
  sessionDeletion: () => SessionDeletionPort
  hostRegistry: () => HostRegistryPort
  registryOps: () => RegistryOps
  /** 交给官方删除的会话 id，按调用顺序。 */
  deleteCalls: string[]
}

export function fakeHost(options: FakeHostOptions): FakeHost {
  const deleteCalls: string[] = []
  const edit = (change: (state: WorkspaceRegistryState) => void): void => {
    const state = readRegistry(options.registryPath)
    change(state)
    writeRegistryAtomic(options.registryPath, state)
  }
  const without = (ids: readonly string[] | undefined, gone: ReadonlySet<string>): string[] =>
    (ids ?? []).filter((id) => !gone.has(id))
  const scan = () => scanAllAsync(options.sessionsRoot, options.decodeAll)

  return {
    deleteCalls,
    sessionDeletion: () => ({
      listStored: async () =>
        (await scan()).map(({ header }) => ({
          id: header.id,
          ...(header.origin === undefined ? {} : { origin: header.origin }),
          ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
        })),
      deleteSession: async (sessionId, precondition) => {
        deleteCalls.push(sessionId)
        const sessions = await scan()
        const root = sessions.find((session) => session.id === sessionId)
        if (root === undefined) throw new WorkspaceUnknownSessionError(sessionId)
        const parent = root.header.parentSession
        if (root.header.origin === 'subagent' && sessions.some((session) => session.id === parent)) {
          throw new WorkspaceSessionDeleteOriginError(sessionId)
        }
        options.beforeCheck?.(sessionId)
        if (!(await precondition())) return []

        const doomed = [root]
        for (const member of doomed) {
          for (const session of await scan()) {
            const { origin, parentSession } = session.header
            if (parentSession !== member.id || (origin !== 'subagent' && origin !== 'side')) continue
            if (!doomed.some((item) => item.id === session.id)) doomed.push(session)
          }
        }
        const gone = new Set<string>()
        try {
          for (const session of doomed) {
            const failure = options.failOn?.(session.id)
            if (failure !== undefined) throw failure
            rmSync(session.dir, { recursive: true, force: true })
            gone.add(session.id)
          }
        } finally {
          if (existsSync(options.registryPath)) {
            edit((state) => {
              for (const workspace of Object.values(state.tables.workspaces)) {
                workspace.sessionIds = without(workspace.sessionIds, gone)
              }
              state.global.archivedSessionIds = without(state.global.archivedSessionIds, gone)
              state.global.pinnedSessionIds = without(state.global.pinnedSessionIds, gone)
            })
          }
        }
        return [...gone]
      },
    }),
    hostRegistry: () => ({
      refreshIndex: async () => {},
      ensureWorkspace: async (path, title) => {
        const id = `ws-new-${path.split('/').at(-1)}`
        edit((state) => {
          const at = { createdAt: '2026-09-27T00:00:00.000Z', updatedAt: '2026-09-27T00:00:00.000Z' }
          state.tables.workspaces[id] = { title: title ?? id, sessionIds: [], defaultEnvironmentId: environmentOf(id), ...at }
          state.tables.environments[environmentOf(id)] = { resources: [{ kind: 'dir', path }], ...at }
          state.global.workspaceIds.push(id)
        })
        return id
      },
      attachSession: async (workspaceId, sessionId, before) =>
        edit((state) => {
          const members = state.tables.workspaces[workspaceId]!.sessionIds
          members.splice(before === undefined ? members.length : members.indexOf(before), 0, sessionId)
        }),
      detachSession: async (workspaceId, sessionId) =>
        edit((state) => {
          const workspace = state.tables.workspaces[workspaceId]!
          workspace.sessionIds = without(workspace.sessionIds, new Set([sessionId]))
        }),
      members: async (workspaceId) => readRegistry(options.registryPath).tables.workspaces[workspaceId]?.sessionIds ?? [],
      removeWorkspace: async (workspaceId) =>
        edit((state) => {
          delete state.tables.workspaces[workspaceId]
        }),
    }),
    registryOps: () => ({
      // 与宿主一致：归档会去掉置顶，置顶排到最前。
      archive: async (sessionId) =>
        edit((state) => {
          state.global.archivedSessionIds = [...(state.global.archivedSessionIds ?? []), sessionId]
          state.global.pinnedSessionIds = without(state.global.pinnedSessionIds, new Set([sessionId]))
        }),
      unarchive: async (sessionId) =>
        edit((state) => {
          state.global.archivedSessionIds = without(state.global.archivedSessionIds, new Set([sessionId]))
        }),
      pin: async (sessionId) =>
        edit((state) => {
          state.global.pinnedSessionIds = [sessionId, ...without(state.global.pinnedSessionIds, new Set([sessionId]))]
        }),
    }),
  }
}
