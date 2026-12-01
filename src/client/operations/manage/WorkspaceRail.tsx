/**
 * 左栏：工作区树。每个工作区一行，行首的三角展开它下面的会话；点名字只看这个工作区，点会话在右栏看它。
 *
 * 为什么是常驻一栏而不是卡头那个菜单：菜单一次只能看见「我选了谁」，看不见「库里还有什么」；而工作区
 * 与它里面的会话本来就是一棵树，树摊在左边才一眼看得出哪条属于哪儿。菜单那两件事（筛、整组勾选）
 * 这里都有：名字那一块是筛，行首的勾选框是整组勾选（平时收起，悬停或已经勾了才显形）。
 *
 * 行的判据（哪些出现、什么顺序、三角怎么翻）都在 `workspaceRail.ts`：那几件事测得到，画法测不到。
 *
 * @module dsh-session-manager/client/operations/manage/WorkspaceRail
 */

import * as React from 'react'

import { IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'

import { Hint } from '../../shared/ui/Hint.tsx'
import { GroupCheckbox } from '../../shared/ui/sessionList.tsx'
import { WorkspaceIcon } from '../../shared/ui/icons.tsx'
import type { Translate } from '../../shared/i18n/locales.ts'
import { railRows, type RailGroup } from './workspaceRail.ts'

/** 一个工作区行上的勾选状态（只看能单独勾的那些，与卡头「全选」同一个作用面）。 */
export interface RailPickState {
  readonly checked: boolean
  readonly indeterminate: boolean
  /** 这个工作区眼下有没有能单独勾的行；没有就不画勾选框（点不动的框只是噪音）。 */
  readonly available: boolean
}

export interface WorkspaceRailProps {
  t: Translate
  /** 工作区，顺序即从上到下的顺序。 */
  groups: readonly RailGroup[]
  /** 整库顶层会话的条数（「全部项目」那一行右端）。 */
  total: number
  /** 当前筛着的工作区；`null` = 全部。 */
  projectPath: string | null
  /** 现在展开着的那几个（按路径记）。 */
  expanded: ReadonlySet<string>
  /** 右栏正开着的那一条；行上给它一条竖线。 */
  focusedId: string | null
  /** 整库清单还没到：这时说「读取中…」，不画 0 个工作区那种结论。 */
  loading: boolean
  pickState: (path: string) => RailPickState
  onToggleGroup: (path: string) => void
  onToggleExpanded: (path: string) => void
  onPick: (path: string | null) => void
  onOpen: (id: string) => void
}

/**
 * 左栏本体。
 *
 * @param props 工作区、展开状态与那几个回调。
 * @returns 一栏可滚动的工作区树。
 */
export function WorkspaceRail({
  t,
  groups,
  total,
  projectPath,
  expanded,
  focusedId,
  loading,
  pickState,
  onToggleGroup,
  onToggleExpanded,
  onPick,
  onOpen,
}: WorkspaceRailProps): React.ReactElement {
  const rows = railRows(groups, expanded)
  return (
    <aside className="dsm-card dsm-rail" aria-label={t('manage.rail.title')}>
      <div className="dsm-railHead">
        <span className="dsm-cardTitle">{t('manage.rail.title')}</span>
      </div>
      <div className="dsm-railList">
        {loading ? (
          // 清单没到时不画「全部项目 0」：0 是结论，那一刻的真相是「还不知道」。
          <p className="dsm-hint dsm-railHint">{t('loading')}</p>
        ) : (
          <button
            type="button"
            className="dsm-railAll"
            data-selected={projectPath === null ? 'true' : undefined}
            onClick={() => onPick(null)}
          >
            <span className="dsm-railAllName">{t('list.project.all')}</span>
            <span className="dsm-railCount">{total}</span>
          </button>
        )}
        {!loading && groups.length === 0 && <p className="dsm-hint dsm-railHint">{t('manage.rail.empty')}</p>}
        {rows.map((row) => {
          if (row.kind === 'session') {
            return (
              <Hint key={`s:${row.id}`} text={row.tip} side="right">
                <button
                  type="button"
                  className="dsm-railSession"
                  data-selected={focusedId === row.id ? 'true' : undefined}
                  onClick={() => onOpen(row.id)}
                >
                  <span className="dsm-railSessionTitle">{row.title}</span>
                  <span className="dsm-railSessionTime">
                    {row.time}
                    {row.subagent ? ` · ${t('tag.subagent')}` : ''}
                  </span>
                </button>
              </Hint>
            )
          }
          const pick = pickState(row.path)
          return (
            <div
              key={`g:${row.path}`}
              className="dsm-railRow"
              data-selected={projectPath === row.path ? 'true' : undefined}
            >
              <button
                type="button"
                className="dsm-railCaret"
                aria-expanded={row.open}
                aria-label={t(row.open ? 'manage.rail.collapse' : 'manage.rail.expand', { name: row.name })}
                onClick={() => onToggleExpanded(row.path)}
              >
                <IconChevronDownOutlineRegular />
              </button>
              {pick.available ? (
                <span className="dsm-railCheck">
                  <GroupCheckbox
                    checked={pick.checked}
                    indeterminate={pick.indeterminate}
                    label={t('manage.rail.pickGroup', { name: row.name })}
                    onToggle={() => onToggleGroup(row.path)}
                  />
                </span>
              ) : (
                <span className="dsm-railCheck" />
              )}
              <Hint text={row.tip} side="right">
                <button type="button" className="dsm-railPick" onClick={() => onPick(row.path)}>
                  <span className="dsm-railIcon">
                    <WorkspaceIcon />
                  </span>
                  <span className="dsm-railName">{row.name}</span>
                  <span className="dsm-railCount">{row.count}</span>
                </button>
              </Hint>
            </div>
          )
        })}
      </div>
    </aside>
  )
}
