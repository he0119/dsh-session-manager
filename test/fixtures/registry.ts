/**
 * 测试里拼注册表用的两张表：按「一个工作区 = 一个目录」的写法给，换成宿主版本 3 的形状。
 *
 * @module dsh-session-manager/test/registry
 */
import type { EnvironmentRecord, WorkspaceRecord, WorkspaceRegistryState } from '../../src/shared/types.ts'

/** 一个工作区，目录直接写在旁边（测试里最常见的那种：环境里只有一个目录）。 */
export interface WorkspaceSeed extends Omit<WorkspaceRecord, 'defaultEnvironmentId'> {
  path: string
}

/** 工作区 `id` 的环境在夹具里叫什么。 */
export const environmentOf = (id: string): string => `env-${id}`

/** 每个工作区配一个只含它那个目录的环境。 */
export function workspaceTables(seeds: Record<string, WorkspaceSeed>): WorkspaceRegistryState['tables'] {
  const workspaces: Record<string, WorkspaceRecord> = {}
  const environments: Record<string, EnvironmentRecord> = {}
  for (const [id, { path, ...record }] of Object.entries(seeds)) {
    workspaces[id] = { ...record, defaultEnvironmentId: environmentOf(id) }
    environments[environmentOf(id)] = {
      resources: [{ kind: 'dir', path }],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }
  return { workspaces, environments }
}
