/**
 * 「同步设置」表单：URL、机器名、账号、密码、超时、自动推送与映射表，直接改 profile 里那一节。
 *
 * 挂在**插件页**那张配置卡里（`plugins.bundle.config`，见 PluginConfigCard）：配置一年改两次，操作用天天
 * 用，分开之后改完不用再滚过十来个字段才按到「同步」。
 * 读写面在 [syncForm.ts](./syncForm.ts)（宿主的设置接入点），密码的写入面在
 * [credentials.ts](../../credentials.ts)（宿主的凭据服务），这里只管画与暂存。
 *
 * 四条刻意的取舍：
 *   - **保存是显式的**：输入框只改草稿，按「保存」才写。写下去的是用户层（设置对话框里那份配置
 *     文档），逐字提交会让每次击键都变成一次文档写入，而用户根本没法预览自己写了什么；
 *   - **只提交改动过的字段**：没动过的字段不发编辑，否则用户层里会攒下一堆"等于默认值"的覆盖，
 *     界面上那些字段从此都顶着「已覆盖」徽标（判据见 syncForm.ts 的 draftOps）；
 *   - **密码直接输入、值不进配置**：那一栏是官方 `SettingsSecretField`（标签旁的徽标说明配没配），保存时
 *     把输入的密码写进宿主凭据库（`remote.credentials` 的 `set`），配置里只有引用名——与 DSH 自己
 *     的标准一致（配置携带引用，值归凭据提供方）。所以那个框永远从空白开始：没有任何一条读路径会把
 *     值送回来，界面只能报"配没配、能不能写"（`describe`）。留空 = 不动已存的那一个；
 *   - **引用名不在这张表单上**：`sync.passwordRef` 属于插件配置（在插件配置页那份 volatile 表单里改），
 *     卡片只问"密码是什么"——官方那几个要密钥的卡片也是这个分法（网页搜索那张卡只摆密钥，`apiKeyEnv`
 *     留在配置里）。引用名缺席时按 `DSH_DAV_PASSWORD` 解析，见 syncForm.ts 的 `passwordRefOf`；
 *   - **映射表是一行一行的**：远端 cwd 与本机目录各一个输入框，行可以增删。远端那一侧必须**逐字**
 *     对上别的机器记下的 cwd，所以它带一份从上次同步的计划里收来的候选（`remoteCwds`）——这些路径靠人背
 *     是靠不住的，抄错一个字符就是"没配映射，跳过"。
 *
 * @module dsh-session-manager/client/operations/sync/SyncConfigForm
 */

import * as React from 'react'

import {
  Button,
  Input,
  SegmentedControl,
  SettingsForm,
  SettingsSecretField,
  SettingsValueField,
} from '@deepseek-ai/dsh-client-ui-primitives/client'

import { testSync, type SyncTestResponse } from '../../api.ts'
import { getCredentialsApi, type CredentialInfo } from '../../credentials.ts'
import {
  draftFrom,
  draftProblems,
  getSyncConfigApi,
  overriddenAfterSave,
  passwordRefOf,
  savePlan,
  syncSectionOf,
  testVerdict,
  type MappingProblem,
  type MappingRow,
  type SyncDraft,
  type SyncFormSnapshot,
  type SyncTextField,
} from './syncForm.ts'
import type { Translate } from '../../shared/i18n/locales.ts'
import { directoryTargetRows } from '../../shared/logic/planRows.ts'
import { CandidatePanel } from '../../shared/ui/CandidatePanel.tsx'

/** 问题的文案：码 → 句子（这一层才有语言）。 */
function problemText(problem: MappingProblem, t: Translate): string {
  switch (problem.code) {
    case 'mapNoFrom':
      return t('sync.map.noFrom', { line: problem.line })
    case 'mapNoTo':
      return t('sync.map.noTo', { line: problem.line })
    case 'mapDuplicate':
      return t('sync.map.duplicate', { line: problem.line, from: problem.from })
  }
}

/**
 * 控件库里没有现成字段的那几栏（映射表、排除表、自动三选一、测试连接）用的外壳。
 *
 * 排法与官方 `SettingsValueField` 相同：标签在上，控件占满整行，说明在下。单值的栏一律直接用官方字段，
 * 不走这里。
 */
function FieldBlock({
  id,
  label,
  hint,
  problems = [],
  children,
}: {
  id: string
  label: string
  hint: string
  /** 这一栏自己的问题；有问题时替掉说明，与官方字段同一个规矩。 */
  problems?: readonly string[]
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div className="dsm-configField" role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-message`}>
      <span className="dsm-configLabel" id={`${id}-label`}>
        {label}
      </span>
      {children}
      <div className="dsm-configMessage" id={`${id}-message`}>
        {problems.length === 0 ? hint : problems.map((text) => <p key={text} className="dsm-warn">{text}</p>)}
      </div>
    </div>
  )
}

/**
 * 同步设置表单。
 *
 * 外框与单值字段都是官方的设置表单组件（`SettingsForm` / `SettingsValueField` / `SettingsSecretField`），
 * 与官方插件的设置页同一个样子；窄屏也由它们负责。「已覆盖」徽标的判据见 syncForm.ts 的
 * `overriddenAfterSave()`。
 */
export function SyncConfigForm({
  t,
  onSaved,
  remoteCwds = [],
  localWorkspaces,
  machineDefault,
}: {
  t: Translate
  onSaved?: () => void
  /** 上次同步的计划里见过的远端 cwd：给"远端"那一栏当候选，省得手抄一条长路径。 */
  remoteCwds?: readonly string[]
  /**
   * 这台机器上登记的工作区（目录与名称）：给「不同步的工作区」那一栏当候选。
   *
   * 与 `remoteCwds` 分开两份：两栏问的不是同一件事——一栏是"别人记下的路径"，一栏是"我这台机器上的目录"。
   * 混成一份候选，用户很可能把别的机器的盘符填进排除表，那一条在这儿永远匹配不上。
   *
   * 必填：漏传时那一栏只是悄悄没有候选，页面上看不出少了东西，所以让类型检查来拦。
   */
  localWorkspaces: ReadonlyArray<{ readonly path: string; readonly title: string }>
  /**
   * 机器名那一栏的**缺省值**（宿主解析出来的：没配就是主机名）。
   *
   * 那一栏留空不等于"没有机器名"——宿主会拿主机名顶上，所以灰字要把它写出来，与「超时」那一栏的
   * 30000 同一个标准。卡片标题原来也印一遍这个名字，现在只在这里认。
   */
  machineDefault?: string
}): React.ReactElement | null {
  const api = getSyncConfigApi()
  // 凭据服务每次渲染现取：它由别的客户端插件提供，可能晚于本页挂载（取到的那一组方法见
  // credentials.ts）。宿主没提供时那个密码框不画，只说明"密码只能走环境变量"。
  const credentials = getCredentialsApi()
  const [snapshot, setSnapshot] = React.useState<SyncFormSnapshot | undefined>(api?.getSnapshot())
  const [draft, setDraft] = React.useState<SyncDraft | undefined>(undefined)
  const [password, setPassword] = React.useState('')
  const [credential, setCredential] = React.useState<CredentialInfo>({ configured: false, writable: true })
  // 写完一次密码要重问一次 `describe`（值不回来，只有那个"配没配"的徽标要跟着变）。
  const [credentialGen, setCredentialGen] = React.useState(0)
  const [saving, setSaving] = React.useState(false)
  const [failed, setFailed] = React.useState(false)
  /** 宿主拒了这一笔凭据写入时的原话（例如引用被启动环境里的值遮住）。 */
  const [credentialError, setCredentialError] = React.useState<string | undefined>(undefined)
  // 「测试连接」：结果只用 `null` 当"还没测过"，好让冒烟用例把这个状态种出来（见 test/client.test.mjs）。
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<SyncTestResponse | null>(null)
  /** 那次测试请求本身没走通（宿主没配同步、连接断了）时的原话；与上面的"测出来的结论"是两件事。 */
  const [testError, setTestError] = React.useState<string | undefined>(undefined)
  /** 「不同步的工作区」里开着候选面板的那一行；-1 = 都收着（同一时刻只开一份）。 */
  const [pickingExclude, setPickingExclude] = React.useState(-1)

  // 订阅：宿主那边配置一变（别处改了同一份文档、或保存被接受）就重新投影。没装读写面时订阅不了，
  // 也就没有别的来路会改这一份，因此不必假装订阅。
  React.useEffect(() => {
    if (api === undefined) return undefined
    return api.subscribe(() => setSnapshot(api.getSnapshot()))
  }, [api])

  // 磁盘上的值变了、而用户没有草稿时，草稿跟着走；有草稿就不动它（正在输入的东西不能被远端覆盖）。
  const section = syncSectionOf(snapshot)
  React.useEffect(() => {
    setDraft((current) => current ?? draftFrom(syncSectionOf(api?.getSnapshot())))
    // 依赖里带着 `excludeWorkspaces`：磁盘上那一项变了（这一份或别的窗口改的），没草稿的时候草稿要跟着走。
  }, [api, section.url, section.machineId, section.username, section.timeoutMs, section.mapping, section.excludeWorkspaces])

  // 密码写进哪个引用名由**插件配置**决定（表单上没有那一栏，与官方那些要密钥的卡片同一个标准：
  // 卡片问"密码是什么"，"放在哪个名字下"是配置的事）。配置里换了引用名，下一帧就按新名字问状态。
  const passwordRef = passwordRefOf(section)
  React.useEffect(() => {
    if (credentials === undefined) return undefined
    let live = true
    void credentials.describe([passwordRef]).then(
      (result) => {
        if (!live) return
        // 问不到（宿主没装凭据提供方、连接刚断）：按"没配、写得进去"画，写入那一步会给出原话。
        const info = result.ok ? result.value[passwordRef] : undefined
        setCredential({ configured: info?.configured ?? false, writable: info?.writable ?? true })
      },
      () => {
        if (live) setCredential({ configured: false, writable: true })
      },
    )
    return () => {
      live = false
    }
  }, [credentials, passwordRef, credentialGen])

  if (api === undefined || snapshot === undefined) {
    return <p className="dsm-hint">{t('sync.form.unavailable')}</p>
  }
  if (snapshot.status === 'loading') return <p className="dsm-hint">{t('sync.form.loading')}</p>
  if (snapshot.status !== 'ready') return <p className="dsm-hint">{t('sync.form.unavailable')}</p>

  const view = draft ?? draftFrom(section)
  const problems = draftProblems(view)
  /**
   * 三档各自的说明：同一行里只换这一段（控件本身不动，用户按一下就知道这一档会做什么）。
   *
   * 「双向」那句最长，因为它是唯一会动本机的一档——覆盖、备份、跳过正在开着的，三件事必须说清。
   */
  const autoHint =
    view.auto === 'off'
      ? t('sync.field.autoHintOff')
      : view.auto === 'push'
        ? t('sync.field.autoPushHint')
        : t('sync.field.autoSyncHint')
  /** 草稿一动，上一次的测试结论就过期了：它说的是当时那份已保存的配置。 */
  const clearTest = (): void => {
    setTestResult(null)
    setTestError(undefined)
  }
  const edit = (patch: Partial<SyncDraft>): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, ...patch })
  }
  /** 改第 n 行的一侧；留空由保存前的校验去挡（不是每敲一下就报错）。 */
  const editMapping = (index: number, patch: Partial<MappingRow>): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, mapping: view.mapping.map((row, at) => (at === index ? { ...row, ...patch } : row)) })
  }
  const addMapping = (): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, mapping: [...view.mapping, { from: '', to: '' }] })
  }
  const removeMapping = (index: number): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, mapping: view.mapping.filter((_row, at) => at !== index) })
  }
  /** 改第 n 个排除目录（只动草稿，保存才写）。 */
  const editExclude = (index: number, text: string): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, exclude: view.exclude.map((row, at) => (at === index ? text : row)) })
  }
  const addExclude = (): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, exclude: [...view.exclude, ''] })
  }
  const removeExclude = (index: number): void => {
    setFailed(false)
    clearTest()
    setDraft({ ...view, exclude: view.exclude.filter((_row, at) => at !== index) })
    // 行号跟着变了：收起面板，免得它开到下一行去。
    setPickingExclude(-1)
  }
  const editPassword = (text: string): void => {
    setFailed(false)
    setCredentialError(undefined)
    clearTest()
    setPassword(text)
  }
  const discard = (): void => {
    setFailed(false)
    setCredentialError(undefined)
    clearTest()
    setPassword('')
    setDraft(undefined)
  }
  // 一次保存要发的两件事一起算（见 syncForm.ts 的 savePlan）：配置文档里的编辑，以及要写进宿主
  // 凭据库的那一笔密码。密码走的是另一条通道，所以这里不是"多一个字段"而是"多一件事"。
  const plan = savePlan(view, section, password, credentials !== undefined)
  const dirty = plan.ops.length > 0 || plan.password !== undefined
  const canSave = snapshot.writable && dirty && problems.length === 0 && !saving
  const disabled = !snapshot.writable || saving

  // 「测试连接」测的是**已保存的**配置：宿主的运行时按配置现读（密码也从凭据库里现解析），所以草稿
  // 还没保存时先别测——否则会拿旧地址、旧密码测出一个结论，而用户以为测的是刚敲进去的那一份。
  const canTest = !dirty && !saving && !testing && view.url.trim() !== ''
  const testConnection = (): void => {
    if (!canTest) return
    setTesting(true)
    setTestError(undefined)
    setTestResult(null)
    void testSync().then(
      (result) => {
        setTesting(false)
        setTestResult(result)
      },
      (error: unknown) => {
        setTesting(false)
        setTestError(error instanceof Error ? error.message : String(error))
      },
    )
  }
  // 结论码 → 句子：判定在宿主侧，句子在字典里（见 syncForm.ts 的 testVerdict）。
  const verdict = testResult === null ? undefined : testVerdict(testResult, passwordRef)

  const save = (): void => {
    if (!canSave) return
    setSaving(true)
    setFailed(false)
    setCredentialError(undefined)
    void (async () => {
      try {
        // 配置先写：它被拒时（版本冲突、值非法）密码也先别存——两份改动是一起按下的。
        if (plan.ops.length > 0) {
          const accepted = await api.mutate(plan.ops, snapshot.revision)
          // 被接受：草稿落回"跟随磁盘"（下一次投影就是刚写下的值）；被拒：留着草稿，让用户自己看。
          if (!accepted) {
            setFailed(true)
            return
          }
          setDraft(undefined)
          // 配置变了，上一次的测试结论说的是旧的地址/机器名：清掉，别让两句话并排摆着。
          clearTest()
        }
        if (credentials !== undefined && plan.password !== undefined) {
          const written = await credentials.set(plan.password.ref, plan.password.value)
          if (!written.ok) {
            // 宿主拒了就说它的原话（引用被环境遮住、文档只读…），并且留着输入的内容让用户改。
            setCredentialError(written.error.message)
            setFailed(true)
            return
          }
          setPassword('')
          setCredentialGen((generation) => generation + 1)
          clearTest()
        }
        // 让外面重读一次宿主状态：第一次配好 URL 时，同步卡片上那个「同步」按钮是照着 /state 画的，
        // 不重读就还是"没配置"的样子（用户刚存完却看不见按钮，会以为没生效）。
        onSaved?.()
      } catch {
        setFailed(true)
      } finally {
        setSaving(false)
      }
    })()
  }

  /** 单值字段共用的那几个 props：草稿文字、徽标、恢复默认（清空草稿，保存时退回组合层）。 */
  const field = (key: SyncTextField) => ({
    id: `dsm-sync-${key}`,
    text: view[key],
    overridden: overriddenAfterSave(key, view, section, snapshot.user),
    invalid: false,
    invalidLabel: '',
    overriddenLabel: t('sync.form.overridden'),
    resetLabel: t('sync.form.reset'),
    disabled,
    onEdit: (text: string) => edit({ [key]: text }),
    onReset: () => edit({ [key]: '' }),
  })
  const mappingProblems = problems.flatMap((problem) => (problem.code === 'mapping' ? [problemText(problem.problem, t)] : []))

  return (
    <SettingsForm
      flushStart
      labels={{
        unavailable: t('sync.form.unavailable'),
        readOnly: t('sync.form.readOnly'),
        // 宿主拒了密码那一笔时说它的原话，否则用通用那句。
        saveFailed: credentialError ?? t('sync.form.saveFailed'),
        save: t('save'),
        saving: t('sync.form.saving'),
      }}
      state={{ available: true, writable: snapshot.writable, dirty, invalid: problems.length > 0, saving, failed }}
      onSave={save}
      onDiscard={discard}
    >
      <SettingsValueField
        {...field('url')}
        label={t('sync.field.url')}
        hint={t('sync.field.urlHint')}
        placeholder="https://dav.example.com/dsh"
      />
      <SettingsValueField
        {...field('machineId')}
        label={t('sync.field.machine')}
        hint={t('sync.field.machineHint')}
        // 留空时宿主用主机名顶上：把那个名字写成灰字，用户才知道"空着会叫什么"。
        placeholder={machineDefault ?? ''}
      />
      <SettingsValueField
        {...field('timeoutMs')}
        label={t('sync.field.timeout')}
        hint={t('sync.field.timeoutHint')}
        numeric
        invalid={problems.some((problem) => problem.code === 'timeoutNotPositive')}
        invalidLabel={t('sync.field.timeoutInvalid')}
        placeholder="30000"
      />
      <SettingsValueField {...field('username')} label={t('sync.field.user')} hint={t('sync.field.userHint')} />
      {credentials === undefined ? (
        <FieldBlock id="dsm-sync-password" label={t('sync.field.password')} hint={t('sync.password.unavailable')}>
          {null}
        </FieldBlock>
      ) : (
        <SettingsSecretField
          id="dsm-sync-password"
          label={t('sync.field.password')}
          hint={credential.writable ? t('sync.field.passwordHint') : t('sync.password.shadowed')}
          text={password}
          disabled={disabled || !credential.writable}
          configured={credential.configured}
          stateLabel={credential.configured ? t('sync.password.set') : t('sync.password.unset')}
          onEdit={editPassword}
        />
      )}
      <FieldBlock
        id="dsm-sync-mapping"
        label={t('sync.field.mapping')}
        hint={t('sync.field.mappingHint')}
        problems={mappingProblems}
      >
        {view.mapping.length === 0 && <span className="dsm-configMessage">{t('sync.field.mappingEmpty')}</span>}
        {view.mapping.length > 0 && (
          <div className="dsm-mapRows">
            {view.mapping.map((row, index) => (
              <div className="dsm-mapRow" key={index}>
                <Input
                  className="dsm-mapInput"
                  type="text"
                  list={remoteCwds.length > 0 ? 'dsm-mapRemoteCwds' : undefined}
                  aria-label={t('sync.map.remoteLabel', { line: index + 1 })}
                  placeholder="/home/alice/dev/proj"
                  value={row.from}
                  onChange={(event) => editMapping(index, { from: event.target.value })}
                />
                <span className="dsm-mapArrow" aria-hidden="true">
                  →
                </span>
                <Input
                  className="dsm-mapInput"
                  type="text"
                  aria-label={t('sync.map.localLabel', { line: index + 1 })}
                  placeholder="/opt/work/proj"
                  value={row.to}
                  onChange={(event) => editMapping(index, { to: event.target.value })}
                />
                {/* 删掉这一行映射：只改草稿，不动已保存的配置。 */}
                <Button variant="outline" size="sm" onClick={() => removeMapping(index)}>
                  {t('sync.map.remove')}
                </Button>
              </div>
            ))}
          </div>
        )}
        {remoteCwds.length > 0 && (
          <datalist id="dsm-mapRemoteCwds">
            {remoteCwds.map((cwd) => (
              <option key={cwd} value={cwd} />
            ))}
          </datalist>
        )}
        <div className="dsm-controls">
          {/* 加一行空映射：动作行上的动作，走官方 outline。 */}
          <Button variant="outline" size="sm" onClick={addMapping}>
            {t('sync.map.add')}
          </Button>
        </div>
      </FieldBlock>

      {/*
       * 「不同步的工作区」：紧跟在映射表后面，因为两者回答的是同一类问题——"哪些目录参与"（映射是"远端那个
       * 目录落到本机哪儿"，这一栏是"本机这块目录根本不参与"）。
       *
       * 让它**按本机路径填**而不是选一台机器的某个工作区：排除是每台机器自己的事（`E:\R9000X` 只在那台
       * 机器上存在），列表里摆一份"别的机器的工作区"只会让用户以为改了这里两台都会变。
       */}
      <FieldBlock id="dsm-sync-exclude" label={t('sync.field.exclude')} hint={t('sync.field.excludeHint')}>
        {view.exclude.length === 0 && <span className="dsm-configMessage">{t('sync.field.excludeEmpty')}</span>}
        {view.exclude.length > 0 && (
          <div className="dsm-mapRows">
            {view.exclude.map((row, index) => (
              <React.Fragment key={index}>
                <div className="dsm-mapRow">
                  <Input
                    className="dsm-mapInput"
                    type="text"
                    aria-label={t('sync.exclude.label', { line: index + 1 })}
                    placeholder="/opt/work/scratch"
                    value={row}
                    onChange={(event) => editExclude(index, event.target.value)}
                  />
                  {/*
                    从登记过的工作区里挑：点开的是迁移 / 导入那两处目录字段用的同一份候选面板。不用原生
                    datalist——那份下拉由浏览器画，字体、间距与深浅主题都不受控，也只放得下一串路径。
                    一个工作区都没登记时不摆这枚按钮，手填照旧。
                  */}
                  {localWorkspaces.length > 0 && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`${t('sync.exclude.label', { line: index + 1 })}：${t('sync.exclude.pick')}`}
                      aria-expanded={pickingExclude === index}
                      onClick={() => setPickingExclude(pickingExclude === index ? -1 : index)}
                    >
                      {t('sync.exclude.pick')}
                    </Button>
                  )}
                  {/* 删掉这一行：只改草稿，不动已保存的配置。 */}
                  <Button variant="outline" size="sm" onClick={() => removeExclude(index)}>
                    {t('sync.exclude.remove')}
                  </Button>
                </div>
                {pickingExclude === index && (
                  <CandidatePanel
                    t={t}
                    label={t('sync.exclude.label', { line: index + 1 })}
                    rows={directoryTargetRows(localWorkspaces)}
                    value={row}
                    noMatch={t('sync.exclude.noMatch')}
                    onPick={(path) => {
                      editExclude(index, path)
                      setPickingExclude(-1)
                    }}
                    onClose={() => setPickingExclude(-1)}
                  />
                )}
              </React.Fragment>
            ))}
          </div>
        )}
        <div className="dsm-controls">
          <Button variant="outline" size="sm" onClick={addExclude}>
            {t('sync.exclude.add')}
          </Button>
        </div>
      </FieldBlock>

      {/*
       * 自动那一档摆在这些字段**后面**：前三栏是"怎么连"（URL / 机器标识 / 超时），中间是"怎么认证"，再下面
       * 是"应用到哪"（路径映射）——这三组说的是"这条通道是什么"。自动不一样，它说的是"连上之后让它自己
       * 怎么跑"，是另一件事；夹在连接参数与认证之间会把那一组自然的分组切成两半。
       *
       * 它是个**存了才生效**的选择（生效与否由宿主按已保存的那两栏判，草稿里改了不保存也没用）。
       *
       * 没有"间隔"那一栏：什么时候跑由安静窗口决定（本机停手 5 分钟），不是一个可调的周期（见
       * [那篇决策](../../../../.agents/notes/implemented/simplification/2026-10-21-auto-push-only-after-a-turn.md)
       * 与 [等安静之后再跑](../../../../.agents/notes/implemented/bug-fix/2026-10-22-auto-push-waits-for-quiet.md)）。
       */}
      {/*
       * 自动那一档：**一行、三选一**（关闭 / 仅推送 / 双向）。
       *
       * 为什么不是两个开关：它们不是并列的两件事，而是同一件事的强弱三档。两个开关摆在一起，用户得先
       * 猜"两个都开算哪个"，界面上还得为此加一句"已由另一个包含"的说明——一个分段控件直接把三档摆出来
       * 就没有这个中间态。写进配置的仍是那两栏（`autoPush` / `autoSync`），由 `logic/syncForm.ts` 按时
       * 转成最小的编辑。
       *
       * 控件用官方 `SegmentedControl`（`role="tablist"` 那一套）：它是设置页里"三选一"的现成原语。
       */}
      <FieldBlock id="dsm-sync-auto" label={t('sync.field.auto')} hint={autoHint}>
        <SegmentedControl
          id="dsm-auto-mode"
          value={view.auto}
          disabled={disabled}
          label={t('sync.field.auto')}
          options={[
            { value: 'off', label: t('sync.field.auto.off') },
            { value: 'push', label: t('sync.field.auto.push') },
            { value: 'sync', label: t('sync.field.auto.sync') },
          ]}
          onChange={(next) => edit({ auto: next as SyncDraft['auto'] })}
        />
      </FieldBlock>
      {/*
       * 「测试连接」：测的是**已保存**的配置，所以有草稿时按不动，说明那一行改说"先保存"。它排在最后，
       * 紧挨着外框自带的「保存」：按完保存、草稿一干净，这枚按钮当场可用，结论就出在按钮下面。
       */}
      <FieldBlock
        id="dsm-sync-test"
        label={t('sync.test.label')}
        hint={dirty ? t('sync.test.dirty') : t('sync.test.hint')}
      >
        <div className="dsm-controls">
          <Button variant="outline" size="sm" onClick={testConnection} disabled={!canTest}>
            {testing ? t('sync.test.running') : t('sync.test.action')}
          </Button>
        </div>
        <div className="dsm-configResult" role="status">
          {testError !== undefined && <span className="dsm-warn">{testError}</span>}
          {verdict !== undefined && (
            <span className={testResult?.code === 'ok' ? 'dsm-ok' : 'dsm-warn'}>{t(verdict.key, verdict.params)}</span>
          )}
        </div>
      </FieldBlock>
    </SettingsForm>
  )
}
