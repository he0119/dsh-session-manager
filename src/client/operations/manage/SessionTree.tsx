/**
 * 会话列表顶部的项目选择菜单。项目行仍可整组勾选当前结果。
 *
 * @module dsh-session-manager/client/operations/manage/SessionTree
 */

import * as React from 'react'

import { Hint } from '../../shared/ui/Hint.tsx'
import { Button, IconChevronDownOutlineRegular, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'

import type { Translate } from '../../shared/i18n/locales.ts'
import { GroupCheckbox } from '../../shared/ui/sessionList.tsx'
import { WorkspaceIcon } from '../../shared/ui/icons.tsx'

/** 一个项目选项：目录路径、称呼、条数、悬浮提示。 */
export interface SessionTreeOption {
  readonly path: string
  readonly name: string
  readonly count: number
  readonly tip: string
}

/** 一个项目行上的勾选状态（只看能单独勾的那些）。 */
export interface SessionTreePickState {
  readonly checked: boolean
  readonly indeterminate: boolean
  /** 这个项目眼下有没有"筛出来的、能单独勾的"行；没有就不画勾选框（画一个点不动的只是噪音）。 */
  readonly available: boolean
}

export interface SessionTreeProps {
  t: Translate
  /** 整库条数（「全部项目」那一行用）。 */
  total: number
  options: readonly SessionTreeOption[]
  /** 当前选中的项目路径；`null` = 全部。 */
  value: string | null
  /** 点项目名：只看它（`null` = 全部）。 */
  onPick: (path: string | null) => void
  /** 某个项目眼下能勾的那些里选了几成（由页面按"筛出来的那些"算好）。 */
  pickState: (path: string) => SessionTreePickState
  /** 点项目行上的勾选框：整组勾选／取消（页面按"筛出来的那些"执行）。 */
  onToggleGroup: (path: string) => void
  /** 整库清单还没到：这时画 0 个项目 / 0 条会话是个结论，不是事实。 */
  loading: boolean
}

/**
 * 项目选择菜单。
 *
 * @param props 选项、当前项目和操作。
 * @returns 入口和随入口定位的浮层。
 */
export function SessionTree({
  t,
  total,
  options,
  value,
  onPick,
  pickState,
  onToggleGroup,
  loading,
}: SessionTreeProps): React.ReactElement {
  const [search, setSearch] = React.useState({ query: '' })
  const menu = React.useRef<HTMLElement>(null)
  const query = search.query.trim().toLowerCase()
  const visible = options.filter(({ path, name }) => name.toLowerCase().includes(query) || path.toLowerCase().includes(query))
  const choose = (path: string | null): void => {
    onPick(path)
    menu.current?.hidePopover()
  }
  return (
    <>
    <Button className="dsm-treeToggle" variant="outline" size="sm" popoverTarget="dsm-tree" aria-controls="dsm-tree" icon={<IconChevronDownOutlineRegular />}>
      <span className="dsm-projectButtonLabel">{value === null ? t('list.project.all') : options.find((option) => option.path === value)?.name ?? value}</span>
    </Button>
    <aside
      id="dsm-tree"
      ref={menu}
      className="dsm-card dsm-tree"
      popover="auto"
      onToggle={(event) => { if (event.newState === 'closed') setSearch({ query: '' }) }}
      aria-label={t('list.tree.label')}
    >
      <Input type="search" value={search.query} placeholder={t('list.project.search')} aria-label={t('list.project.search')}
        onChange={(event) => setSearch({ query: event.target.value })} />

      <div className="dsm-treeList">
        {loading ? (
          <p className="dsm-empty">{t('loading')}</p>
        ) : (
          <>
            <div className="dsm-treeRow" data-selected={value === null ? 'true' : undefined}>
              {/* 与项目行同一个缩进：勾选框那一格留空，项目名才排成一条线。 */}
              <span className="dsm-treeCheck" aria-hidden="true" />
              <button
            type="button"
            className="dsm-treePick"
            aria-current={value === null ? 'true' : undefined}
            onClick={() => choose(null)}
          >
                <span className="dsm-treeIcon" aria-hidden="true" />
                <span className="dsm-treeName">{t('list.project.all')}</span>
                <span className="dsm-treeCount">{total}</span>
              </button>
            </div>

            {visible.map((option) => {
              const state = pickState(option.path)
              return (
                <div
                  key={option.path}
                  className="dsm-treeRow"
                  data-selected={option.path === value ? 'true' : undefined}
                >
                  <span className="dsm-treeCheck">
                    {state.available && (
                      <GroupCheckbox
                        checked={state.checked}
                        indeterminate={state.indeterminate}
                        label={t('list.selectGroup', { name: option.name })}
                        onToggle={() => onToggleGroup(option.path)}
                      />
                    )}
                  </span>
                  <Hint text={option.tip} side="right">
                    <button type="button" className="dsm-treePick" aria-current={option.path === value ? 'true' : undefined} onClick={() => choose(option.path)}>
                      <WorkspaceIcon />
                      <span className="dsm-treeName">{option.name}</span>
                      <span className="dsm-treeCount">{option.count}</span>
                    </button>
                  </Hint>
                </div>
              )
            })}
          </>
        )}
      </div>

    </aside>
    </>
  )
}
