/**
 * 候选目录面板：目录字段那枚值控件点开的那一份列表。
 *
 * 为什么不是原生下拉框：候选是"有多少个工作区就有多少条"，原生下拉框只能一行行滚着找、也写不进筛选词。
 * 面板与页面内的目录浏览框
 * （[DirectoryPicker.tsx](./DirectoryPicker.tsx)）是同一套皮、同一个列表：一边是"从候选里挑"，
 * 一边是"去文件系统里找"，两件事在同一处统一处理，所以两边各有一枚按钮切过去（那枚按钮只在宿主提供
 * 了目录选择器时才出现，见 `onFilesystem`）。
 *
 * **点一行就是选中**（随即关掉面板）：这里挑的是"要用的那个目录"，没有第二步要确认的东西——真正的
 * 确认在「迁移」那个弹窗里（计划 + 数量，见 [ManagePanel.tsx](../../operations/manage/ManagePanel.tsx) 里那一段）。
 *
 * 数据是调用方算好的候选行（含条数），这里不查任何东西、也不拼路径。
 *
 * @module dsh-session-manager/client/shared/ui/CandidatePanel
 */

import * as React from 'react'

import { Button, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'

import { Hint } from './Hint.tsx'

import { candidateRow, filterPathRows, type PathRow } from '../logic/planRows.ts'
import type { Translate } from '../i18n/locales.ts'

/** 入参。 */
export interface CandidatePanelProps {
  /** 注入面给的翻译函数。 */
  t: Translate
  /** 面板标题：就是它所在那个字段的名字（迁移的目标目录 / 导入的目标目录）。 */
  label: string
  /** 候选行（调用方已经补过当前值）。 */
  rows: readonly PathRow[]
  /** 当前值：只是拿来让"现在用的是哪个"在列表里对得上，面板不改它。 */
  value: string
  /** 用户点了某一行：选中它（随即关掉面板）。 */
  onPick: (path: string) => void
  /** 关掉面板（不改变值）。 */
  onClose: () => void
  /**
   * 切到宿主的文件系统那条路（页面内浏览框或系统对话框，由宿主的能力种类决定）。
   *
   * 宿主没有目录选择器时缺省 = 不摆这枚按钮：不摆一个点了必然报错的按钮（同
   * [「浏览…」按宿主的能力走](../../../../.agents/notes/implemented/bug-fix/2026-09-27-browse-follows-the-picker-capability.md)）。
   */
  onFilesystem?: () => void
  /** 筛不出候选时那一句；缺省的那句提到「手输路径」与「浏览文件系统…」，没有这两条路的地方要换掉。 */
  noMatch?: string
}

/** 候选目录面板。 */
export function CandidatePanel({
  t,
  label,
  rows,
  value,
  onPick,
  onClose,
  onFilesystem,
  noMatch,
}: CandidatePanelProps): React.ReactElement {
  const [query, setQuery] = React.useState('')
  const listed = React.useMemo(() => filterPathRows(rows, query), [rows, query])

  return (
    <div className="dsm-browser dsm-candidatePicker">
      <div className="dsm-browserHead">
        <span className="dsm-fieldLabel">{label}</span>
        <span className="dsm-spacer" />
        {onFilesystem !== undefined && (
          <Button variant="outline" size="sm" onClick={onFilesystem}>
            {t('dirPicker.filesystem')}
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>

      <Input
        className="dsm-search dsm-candidateFilter"
        type="search"
        value={query}
        placeholder={t('pathField.filter')}
        aria-label={t('pathField.filter')}
        onChange={(event) => setQuery(event.target.value)}
      />

      {listed.length === 0 ? (
        <p className="dsm-empty">{noMatch ?? t('pathField.noMatch')}</p>
      ) : (
        <div className="dsm-list dsm-dirList dsm-candidateList">
          {listed.map((row) => {
            const copy = candidateRow(row, t)
            return (
              <Hint key={row.path} text={copy.tip}>
                  <button
                  type="button"
                  className="dsm-dirEntry dsm-candidate"
                  aria-current={row.path === value ? 'true' : undefined}
                  // 盘上已经没有的目录点不动（标签与悬浮提示说清为什么）：选中它只会在应用那一步撞上
                  // 宿主那句「目标工作区目录不存在」。它照旧列在这里，是因为它是用户登记过的工作区。
                  disabled={copy.missing !== undefined}
                  onClick={() => onPick(row.path)}
                >
                  <span className="dsm-candidateHead">
                    <span className="dsm-candidateName">{copy.name}</span>
                    {/*
                      这个目录盘上已经没有了。它是"这条候选不可用"的说明，不是失败态横幅——走官方
                      `Tag` 的 `quiet`（只有文字、没有底色），对应原先的 `.dsm-tagSkip`。
                      `dsm-tag` 是给 styles.ts 那条 `flex: none` 用的布局挂钩，挂在官方 Tag 自己身上
                      （这一处没有悬浮提示，所以没有外层 span）。
                    */}
                    {copy.missing !== undefined && <Tag className="dsm-tag" tone="quiet">{copy.missing}</Tag>}
                  </span>
                  {copy.meta !== undefined && <span className="dsm-hint dsm-candidateMeta">{copy.meta}</span>}
                </button>
              </Hint>
            )
          })}
        </div>
      )}
    </div>
  )
}
