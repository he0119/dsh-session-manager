/**
 * 「日志格式」那一格的话：这条会话的日志目录里留着哪几代、宿主现在读的是哪一代。
 *
 * 为什么不写"共 2 代"：代次差的是**事件词表**，不是两份一样的副本。只报个数看不出是哪两代（v2 与 v3
 * 关心的迁移与 v3 与 v4 关心的生产者归属完全是两回事），也看不出宿主读的是哪一份。所以把代次逐个
 * 列出来，再把"读的是哪一个"标在括号里。
 *
 * 单独成一个模块是因为它要能**不起 JSX** 地测：`SessionInspector.tsx` 是 tsx，node 的类型剥离跑不了它。
 *
 * @module dsh-session-manager/client/operations/manage/generationText
 */
import type { Translate } from '../../shared/i18n/locales.ts'

/** 只用到这两枚字段（`/state` 的 `SessionSummary` 满足它）。 */
export interface GenerationFacts {
  /** 最高那一代，也就是宿主读的那一份。 */
  readonly version?: number
  /** 目录里实际躺着哪几代（升序）；缺席 = 老宿主没报。 */
  readonly generations?: readonly number[]
}

/**
 * 一格的文案。
 *
 * @param session 这条会话的代次事实。
 * @param t 翻译函数（键与英文都从字典来，这里不拼中文）。
 * @returns 只留一代时是 `v4`；留着几代时是 `v3、v4（读 v4）` 那一句。
 */
export function generationsText(session: GenerationFacts, t: Translate): string {
  const list =
    session.generations !== undefined && session.generations.length > 0
      ? session.generations
      : session.version === undefined
        ? []
        : [session.version]
  const labels = list.map((generation) => `v${generation}`)
  if (labels.length === 0) return ''
  if (labels.length === 1) return labels[0] ?? ''
  return t('manage.detail.formatGenerations', {
    generations: labels.join('、'),
    current: `v${session.version}`,
  })
}
