// test/plugin/client.test.mjs — Web Client 产物冒烟。
//
// 客户端那一半的失败模式与 Host 不同：它不在进程里跑，而是**由宿主的模块加载器执行**，
// 契约错了（id 不对、导出的面不对、require 了宿主没提供的模块、注册时机不对）在源码层面
// 全都看不出来——只有把产物按模块加载器的方式跑一遍才知道。
//
// 本文件因此做四件事：
//   1) 读产物文本，断言它只 require 平台基线模块（react / react/jsx-runtime /
//      @deepseek-ai/dsh-client-ui-primitives/client），且不申请任何非基线模块；
//   2) 用假的 `window.__ModuleLoader__` + 假 `require` 执行工厂，核对 id 与导出面；
//   3) 用假 ctx 跑 apply，核对注册到的 Slot、id、locale 与注入面；
//   4) 核对两份字典键集完全一致（少一个键就是一处会露出键名的界面）。
//
// 产物不存在时整组跳过（源码开发不必先构建）。
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { readBuildIdentity } from '../../scripts/build-identity.ts'
import { versionLabel } from '../../src/client/shared/logic/version.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const bundlePath = join(root, 'lib', 'client.js')
const ready = existsSync(bundlePath)
const skip = ready ? false : 'lib/client.js 不存在，先跑 pnpm run build'

const code = ready ? readFileSync(bundlePath, 'utf8') : ''
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/**
 * 客户端半侧的全部源码：按操作分目录之后（`src/client/{shared,operations,shell}/…`），
 * 按目录名写死路径的判据会随时漏扫，所以统一从这里拿。
 * 返回 `{ name, path, source }`，遍历顺序按路径排，报错里的名字才是稳定的。
 */
const clientSourceFiles = () => {
  const files = []
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(tsx|ts)$/.test(entry.name)) {
        files.push({ name: entry.name, path, source: readFileSync(path, 'utf8') })
      }
    }
  }
  walk(join(root, 'src', 'client'))
  return files
}

/**
 * 本页不自己写、直接用宿主 `common` 命名空间的那三个词。
 *
 * 与 `src/client/shared/i18n/locales.ts` 的 `REUSED_COMMON` 是同一份名单；那边用
 * `satisfies readonly CommonKey[]` 在**编译期**核这几个词真的是宿主 common 的键（这正是那份类型
 * 声明存在的意义），这里只核另一边：本字典里**没有**它们，查找链才会落到宿主那一份。
 */
const REUSED_COMMON = ['cancel', 'close', 'loading', 'save']

/**
 * 假的 react：钩子给出初始值，同时把创建出来的元素记下来，供"页签还在吗"这类断言用。
 *
 * `firstNull` 是给"要验证**有数据**时那棵树"用的：页面外壳（ManagerPanel）就是用它自己的
 * `useState(null)` 持有会话库，而假钩子本来永远停在 null，于是有数据的分支（分组列表、
 * 各种表格）在冒烟里根本走不到。给了它就只替换**第一次** `useState(null)`——后面那些 null
 * 状态（错误提示、导入计划…）必须保持空，否则会渲染出不存在的数据。
 *
 * `nulls` 是那条规矩的延伸：要往**更后面**的某个 null 状态里种数据（比如迁移页的预览结果，
 * 见下面的用例），就按顺序把前几个 null 状态写成 null、要种的那个写成值。顺序同样是调用方与
 * 组件之间的约定，种错了表现为"期望的元素没渲染出来"（当场红），不会静默过。
 *
 * `meta` 是页面外壳里那份 `/meta` 状态（初始化值是 `undefined`——它在页面上的语义是"还没到"，
 * 与 null 不能混，所以单开一个种子而不是挤进 `nulls`）。它是渲染顺序里**第一个** `useState(undefined)`
 * 的状态（外壳的钩子先于任何分页跑；设置表单里那几个 undefined 状态都在后面）。
 */
function fakeReact(recorded = [], firstNull = undefined, panel = undefined, arrays = [], strings = [], nulls = [], meta = undefined, sets = [], projectList = undefined, renderList = false) {
  let seededPanel = false
  // useState 的调用序号（同一次渲染里的先后）：`sets` 记下"第几个状态位被 set 成了什么"，
  // 于是用例能核"这个位先收到进度、后来又清回 null"这种成对的事。
  let slot = 0
  const nullSeeds = firstNull === undefined ? [] : [firstNull]
  nullSeeds.push(...nulls)
  // 「种」进空数组状态的那些值按顺序发：分页组件里第一个 useState([]) 是勾选集，第二个是筛选条
  // （见 mount 的 arrays 参数）。顺序是调用方与组件之间的约定，所以种错了会当场断言失败，不会静默过。
  const arraySeeds = [...arrays]
  // 空串状态同样按顺序种（见 mount 的 strings 参数）：迁移页第一个空串是「源目录」，传输页第一个是
  // 导入目标、第二个才是搜索词，会话页第一个就是搜索词——各用例里写清自己种的是哪一个。
  const stringSeeds = [...strings]
  const undefinedSeeds = meta === undefined ? [] : [meta]
  const record = (type, props) => {
    const element = { type, props: props ?? {} }
    recorded.push(element)
    return element
  }
  return {
    // 只在**真的传了**位置参数时才覆盖 children：jsx-runtime 是把 children 放在 props 里的，
    // 无条件写会把它清掉（第一版就是这么把整棵树抹平的）。
    createElement: (type, props, ...children) => {
      const element = record(type, {
        ...(props ?? {}),
        ...(children.length === 0 ? {} : { children: children.length > 1 ? children : children[0] }),
      })
      /*
       * 开了弹窗的用例里，列表那一棵**不往下渲染**。
       *
       * 列表一直挂在页面上（这是对的：弹窗打开时勾选不能丢），可它会把同一批「全选 / 清空」、同一排
       * 筛选条、同一套勾选框再记一遍——按整棵树数数的断言于是从 3 变 6。这些用例要核的是弹窗里的
       * 东西，所以列表停在"元素已造、内容不展开"上：它在 `recorded` 里仍然看得见（`ManagePanel`
       * 那一条），只是不参与数数。列表自己的表现由 `panel: 'manage'` 那批用例覆盖。
       */
      if (!renderList && panel !== undefined && panel !== 'manage' && typeNameOf(type) === 'ManagePanel') {
        return null
      }
      return element
    },
    useState: (value) => {
      // 假钩子**不改**状态（每次渲染都还是种子那个值），但把"谁被 set 成了什么"记下来：面板把
      // `onProgress` 接没接到 api 上、应用之后有没有清掉进度，只有这一条路能看见（见下面「迁移应用
      // 的进度真的进了界面状态」那条用例）。
      /*
       * 页面级那两个"执行状态窗"（`RunDialog` / `RunChip`）各自持有一个 `useState(null)`，值来自模块级
       * 状态（`logic/runJob.ts`：起跑、进度、转到后台）——冒烟测试的示例数据推不动它，所以它也不该从种子表里拿
       * 一个值：给了就是「删除 / 迁移 / 同步」那几面后面的状态整体挤后一位，症状是"期望的那块界面根本
       * 不是那个样子"。这里让它对种子表完全透明（不占序号、不记 set），与它挂进来之前一样。
       */
      const owner = ownerStack[ownerStack.length - 1]
      if (owner === 'RunDialog' || owner === 'RunChip') return [value, () => {}]
      const mine = slot
      slot += 1
      const set = (next) => {
        sets.push({ slot: mine, value: next })
      }
      /*
       * 列表总是挂在页面上（弹窗打开时它不卸载——勾选要跟着留下来）。开了弹窗的用例里，种子是发给
       * 弹窗那一面的；列表那一棵要是也按顺序吃种子，两边就抢同一份队列。所以只要这一层的外面有
       * `ManagePanel`，状态就停在初始值上。`panel: 'manage'`（什么都没开）时照旧，列表才是主角。
       */
      if (panel !== undefined && panel !== 'manage' && ownerStack.includes('ManagePanel')) {
        return [value, set]
      }
      if (value === null && nullSeeds.length > 0) {
        return [nullSeeds.shift(), set]
      }
      // `/meta` 那一份（见上面的 meta 说明）。排在 null 之后、数组与空串之前，与外壳里的调用顺序一致。
      if (value === undefined && undefinedSeeds.length > 0) {
        return [undefinedSeeds.shift(), set]
      }
      // 页面上那几块"做事的面"的状态（`useState('none')`）：假钩子不会点按钮，于是列表之外的
      // 三个弹窗与说明在冒烟里一次都跑不到。只替换**第一个** `useState('none')`（外壳里那个，
      // 默认就是列表），其余字符串状态照旧。用例仍旧用 `panel: 'transfer'` 这种写法点名要开哪一面；
      // 传 `'manage'` 表示"什么都不开"，就是这一页默认的样子。
      if (!seededPanel && value === 'none' && panel !== undefined) {
        seededPanel = true
        return [panel === 'manage' ? 'none' : panel, set]
      }
      // 勾选集 / 筛选条：分页组件自己的 `useState([])`。不给勾选集种子，"按钮禁没禁用"就只能撞上
      // "一条都没勾所以禁用"这条分支，断言等于没测到宿主能力那件事（见下面那个用例的注释）。
      if (arraySeeds.length > 0 && Array.isArray(value) && value.length === 0) {
        return [arraySeeds.shift(), set]
      }
      if (projectList !== undefined && owner === 'ManagePanel' && mine === projectList.slot) {
        return [projectList.open, set]
      }
      if (projectList?.path !== undefined && owner === 'ManagerPanel' && value?.path === null) {
        return [{ path: projectList.path }, set]
      }
      if (stringSeeds.length > 0 && value === '') {
        return [stringSeeds.shift(), set]
      }
      return [value, set]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: (_subscribe, read) => read(),
    useId: () => 'test-filter-id',
    useRef: (value) => ({ current: value }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    memo: (type) => ({ type }),
    Fragment: Symbol('Fragment'),
  }
}

/**
 * 这一个 `type` 是不是"要下穿一层才看得见里面"的那种组件。
 *
 * 官方控件库（`@deepseek-ai/dsh-client-ui-primitives`）的 `Button` / `Tag` / `Input` / `Checkbox` /
 * `SegmentedControl` 都是 `forwardRef(...)` 或 `memo(...)` 的产物：元素的 `type` 是一个**对象**
 * （带 `.render` / `.type`），`typeof` 不是 `'function'`。只认函数的话，整棵官方原语子树会被当成
 * 叶子跳过——**换了官方控件反而"测不到"**：按钮、输入框、标签、页签在冒烟里全不存在，断言就会以
 * "找不到"的形式失败。所以下穿的判断统一走这里。
 */
function isComponentType(type) {
  if (typeof type === 'function') return true
  if (type === null || typeof type !== 'object') return false
  // forwardRef 元素：`{ $$typeof: Symbol(react.forward_ref), render }`。
  if (typeof type.render === 'function') return true
  // memo 元素：`{ $$typeof: Symbol(react.memo), type }`（里面可能又套一层 forwardRef）。
  return isComponentType(type.type)
}

/**
 * 正在被调用的那一串组件名（外到内）。假钩子靠它判断"这个状态位是谁的"。
 *
 * 为什么需要：本文件的状态种子是**按调用顺序**发的（见 `fakeReact` 的说明）。页面上现在列表常驻、
 * 弹窗叠在上面，于是同一个渲染里会先后跑到列表与弹窗两套状态；只按顺序发，种子就会喂给列表。
 * 有了这条链就能说清"列表那一棵不吃种子"——它只在 `panel: 'manage'` 的用例里是主角。
 */
const ownerStack = []

/**
 * 把一层组件渲染出来（就是本文件那句"带着 props 调一次"的统一点）。
 *
 * 函数组件直接调；`forwardRef` 走 `.render(props, ref)`（这一层不需要 ref，传 `null`）；
 * `memo` 往下走它的 `.type`。组件可能返回 `null`，调用方按 `node === null` 处理。
 *
 * 调用前后把组件名压栈 / 出栈：里面的钩子因此知道自己长在哪一棵上。
 */
function renderType(type, props) {
  ownerStack.push(typeNameOf(type))
  try {
    if (typeof type === 'function') return type(props)
    if (typeof type.render === 'function') return type.render(props, null)
    return renderType(type.type, props)
  } finally {
    ownerStack.pop()
  }
}

/**
 * 组件的显示名（函数组件在 `.name`，forwardRef / memo 包过一层就在 `.render` / `.type` 上）。
 *
 * `recorded` 里认组件是按名字认的（`SessionRow` 那几处），官方原语包过之后名字不在 `type.name` 上。
 */
function typeNameOf(type) {
  if (typeof type === 'function') return type.name
  if (type === null || typeof type !== 'object') return undefined
  if (typeof type.render === 'function') return type.render.name
  return typeNameOf(type.type)
}

/** `recorded` 里名为 `name` 的那些组件元素（名字走 `typeNameOf`，见上）。 */
function namedElements(recorded, name) {
  return recorded.filter((node) => isComponentType(node.type) && typeNameOf(node.type) === name)
}

/**
 * 页面里的一枚标签，读成「可见文字 + 悬浮提示 + tone」一组。
 *
 * 官方 `Tag` 只收 `tone` / `className` / `children`——**不收 `title`**（见 `Tag.d.ts`）。所以本页把
 * 提示挂在包着它的那层 `<span title>` 上：可见文字在 `Tag` 的 `children`，提示在外层 span 的
 * `title`，两处分布在两层节点上。判"标签是不是中性档"读 `Tag` 的 `tone`，判"提示说了什么"读外层
 * span 的 `title`。写成一个三元组，是因为这三样本来就是同一枚标签的三个入参。
 *
 * 为什么不能拿 `elementsOf()` 找"名字叫 `Tag` 的元素"：它会把组件元素**替换**成渲染结果（`Tag`
 * 换成它内部那个带 `data-tone` 的 span），所以名字叫 `Tag` 的东西永远不出现在结果里。要找的是**入参**，
 * 就往入参那一层读。
 *
 * 两处实现都是**纯读**：不调用任何组件。本文件的假 react 把每次 `createElement` 都追加进 `recorded`，
 * 调用组件等于再走一遍树、把元素又追加一份——"数一数组头有几条"这类断言会凭空翻倍（真实踩到过：
 * 2 条组头数成 854，因为假 hook 的种子也被再消费一遍）。要读的 span 与 Tag 都是组件当次渲染造出来
 * 的，已经在 `recorded`（或某个元素的 `props.children`）里了，直接读就好。
 */
function recordedTagPairs(recorded) {
  const out = []
  for (const node of recorded) {
    if (node === null || typeof node !== 'object') continue
    const pair = tagPairOf(node)
    if (pair !== undefined) out.push(pair)
  }
  return out
}

/**
 * 一枚标签的「提示 + 文字 + 色调」：提示在包着它的 `Tooltip`（组件元素）上，文字与 tone 在 `Tag` 上。
 *
 * 官方 `Tag` 不转发 `title`，本页的提示改走官方 `Tooltip`（锚点是外面那层 `dsm-tag` 的 span）。
 * 用例读的是这个三元组，不是 DOM 属性——假对象把 `Tooltip` 原样返回，DOM 与线上一致。
 */
function tagPairOf(node) {
  if (node === null || typeof node !== 'object') return undefined
  const tagOf = (element) => {
    if (element === null || typeof element !== 'object') return undefined
    const inner = Array.isArray(element.props?.children) ? element.props.children : [element.props?.children]
    return inner.find((child) => isComponentType(child?.type) && typeNameOf(child.type) === 'Tag')
  }
  // 本页的提示都包在 `Hint`（它再交给官方 `Tooltip`）这一层；用例只看元素树，所以读 `Hint` 的 `text`
  if (isComponentType(node.type) && typeNameOf(node.type) === 'Hint') {
    const label = node.props?.text
    const kids = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]
    const span = kids.find(
      (kid) => typeof kid?.type === 'string' && String(kid.props?.className ?? '').includes('dsm-tag'),
    )
    const tag = tagOf(span)
    return tag === undefined ? undefined : { title: label, text: tag.props?.children, tone: tag.props?.tone }
  }
  // 还没搬的那一半：提示仍挂在 span 的 title 上
  if (node.type === 'span' && node.props?.title !== undefined) {
    const tag = tagOf(node)
    return tag === undefined
      ? undefined
      : { title: node.props.title, text: tag.props?.children, tone: tag.props?.tone }
  }
  return undefined
}

/**
 * 在某棵**元素子树**里找上面那种标签组（同上：纯读，遇到组件边界就停）。
 *
 * 用在"只能看这一块"的地方（例如某一条组头里那枚主机标签）。组件边界停住不影响它：包着 `Tag` 的那层
 * `<span title>` 与 `Tag` 本身都是同一个组件当次渲染造出来的 DOM 元素，中间没有再套组件。
 */
function tagPairsIn(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) tagPairsIn(item, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const pair = tagPairOf(node)
  if (pair !== undefined) {
    out.push(pair)
    return out
  }
  if (isComponentType(node.type)) return out
  return tagPairsIn(node.props?.children, out)
}

/**
 * 某枚元素外面那层 `Tooltip` 的提示文字；没有就返回 `undefined`。
 *
 * 假对象把 `Tooltip` 原样返回（DOM 与线上一致），所以"提示挂在哪一枚元素上"要这样配对读。
 */
function hintAround(recorded, matches) {
  for (const node of recorded) {
    if (node === null || typeof node !== 'object') continue
    if (!isComponentType(node.type)) continue
    const name = typeNameOf(node.type)
    if (name !== 'Hint' && name !== 'Tooltip') continue
    const kids = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]
    if (!kids.some((kid) => matches(kid))) continue
    const label = name === 'Hint' ? node.props?.text : node.props?.label
    return typeof label === 'function' ? label() : label
  }
  return undefined
}

/** 按类名找那枚锚点外面挂的提示文字（`Hint` 的锚点是它的子元素）。 */
function hintOfClass(recorded, className) {
  return hintAround(recorded, (kid) => String(kid?.props?.className ?? '').split(/\s+/).includes(className))
}

/**
 * 一行里显示出来的文案与标签。
 *
 * 与 strings() 同理：遇到函数组件要带着 props 调一次才看得见里面（行是共用组件渲染的，
 * 见 sessionList.tsx 的 SessionRow）。
 */
function rowParts(node, acc = { label: '', tags: [] }) {
  if (Array.isArray(node)) {
    for (const item of node) rowParts(item, acc)
    return acc
  }
  if (node === null || typeof node !== 'object') return acc
  if (isComponentType(node.type)) {
    // 标签从手写 `<span className="dsm-tag dsm-tagIdle">` 换成了官方 `Tag`（它渲染成
    // `<span data-tone=…>`，类名是 CSS module 的哈希名）。**在组件那一层按名字认**（`Tag` 的
    // 显示名就是 `Tag`），再往下走就只剩内层 span 了。判的仍是"行上挂了哪几枚标签"。
    if (typeNameOf(node.type) === 'Tag') acc.tags.push(node.props?.children)
    return rowParts(renderType(node.type, node.props), acc)
  }
  // 这里**不**再按 `dsm-tag` 类名收标签：那个类现在挂在"包着官方 Tag 的那层 span"上（Tag 不收
  // `title`，提示只能挂外层），它自己不是标签、children 是 Tag 元素而不是文字，收了就会把同一枚
  // 标签数成两枚（元素的 children 一次、下穿到 Tag 组件又一次）。标签一律从上面那条 `Tag` 分支收。
  const className = String(node.props?.className ?? '')
  if (className === 'dsm-rowTitle' || className === 'dsm-rowId') acc.label = String(node.props?.children)
  return rowParts(node.props?.children, acc)
}

/**
 * 把一棵子树摊平成元素列表（函数组件带着 props 调一次，同 rowParts）。
 *
 * 想在**某一块**里找东西时用它：`recorded` 是整个页面的元素，缩不到局部。
 */
function elementsOf(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) elementsOf(item, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  if (isComponentType(node.type)) return elementsOf(renderType(node.type, node.props), out)
  out.push(node)
  return elementsOf(node.props?.children, out)
}

/**
 * 打开着的那一层弹窗，从外到内取**最里面**那一层。
 *
 * 页面上现在列表常驻、弹窗叠在上面；弹窗里再开确认弹窗时（同步的计划、回滚动作清单），外面那层
 * 宽弹窗仍然开着，只有里面那层是这次动作的正文。读标题、数按钮都该读它。
 */
function topDialog(recorded) {
  const dialogs = recorded.filter((node) => node.props?.role === 'dialog')
  assert.ok(dialogs.length > 0, '这一步该有一个开着的弹窗')
  return dialogs[dialogs.length - 1]
}

/**
 * 从元素树里收集所有字符串（文案就是字符串，键回显也是）。
 *
 * 遇到**函数组件**就带着 props 调一次再往下走：本文件没有真的渲染器，不这么做的话嵌套的
 * 页面（默认那一页「会话」）永远不在树上，冒烟只能看见外壳那一层，页面里的错就漏过去了。
 * 假钩子是无状态的，多调一次不会改变什么。
 */
function strings(node, out = []) {
  if (typeof node === 'string') out.push(node)
  else if (Array.isArray(node)) for (const item of node) strings(item, out)
  else if (node !== null && typeof node === 'object') {
    if (isComponentType(node.type)) strings(renderType(node.type, node.props), out)
    else strings(node.props?.children, out)
  }
  return out
}

/**
 * 树里所有宿主元素（`type` 是字符串的那些），深度优先。
 *
 * `strings()` 只看得见文字，看不出"标题是 `h2` 还是 `span`"这种结构差别——而页头那份规格恰恰
 * 是结构（`h2` 独占一行 + `p` 说明行），所以单开一个只收元素的走法。
 */
function elements(node, out = []) {
  if (Array.isArray(node)) for (const item of node) elements(item, out)
  else if (node !== null && typeof node === 'object') {
    if (isComponentType(node.type)) elements(renderType(node.type, node.props), out)
    else if (typeof node.type === 'string') {
      out.push(node)
      elements(node.props?.children, out)
    }
  }
  return out
}

/** 极小的假 document：够 installStyles 用。 */
function fakeDocument(nodes) {
  const head = {
    children: [],
    appendChild(node) {
      this.children.push(node)
      nodes.push(node)
      node.parentNode = this
    },
    removeChild(node) {
      this.children = this.children.filter((child) => child !== node)
      node.parentNode = null
    },
  }
  return {
    head,
    querySelector: () => null,
    createElement: () => ({
      dataset: {},
      textContent: '',
      parentNode: null,
      style: {},
      remove: () => {},
    }),
  }
}

/** 按模块加载器的契约执行产物，返回工厂与其 id。 */
function loadBundle({ firstNull, panel, arrays, strings, nulls, meta, fetch, projectList, renderList } = {}) {
  let entry = null
  const nodes = []
  const sandbox = {
    window: { __ModuleLoader__: { load: (value) => { entry = value } } },
    document: fakeDocument(nodes),
    console,
    // 浏览器里这两样是全局的：同步的应用走事件流，读流那一步要按 UTF-8 解码（api.ts 里 new 的是
    // TextDecoder）。vm 的新上下文默认什么都不给，少一个就会在"读流"那一步抛 ReferenceError，而它
    // 只会表现成"进度没出现"，看不出是环境缺件。
    TextDecoder,
    TextEncoder,
    // 默认**没有** fetch：渲染路径不该发请求，给不了就当它不存在，省得漏掉一次真网络调用。
    // 用例要核对"点这个按钮打了哪个端点"时显式给一个假 fetch（见「测试连接」那条）。
    ...(fetch === undefined ? {} : { fetch }),
  }
  vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })
  assert.ok(entry !== null, '产物必须以 window.__ModuleLoader__.load({ id, factory }) 报名')
  const recorded = []
  const sets = []
  const react = fakeReact(recorded, firstNull, panel, arrays, strings, nulls, meta, sets, projectList, renderList)
  const mod = entry.factory((specifier) => {
    if (specifier === 'react') return react
    if (specifier === 'react/jsx-runtime') {
      return {
        jsx: (type, props) => react.createElement(type, props),
        jsxs: (type, props) => react.createElement(type, props),
        Fragment: react.Fragment,
      }
    }
    // 平台基线模块之一（官方控件库）。本产物用得上两样：那个**只写**的密码控件，以及确认弹窗用的
    // `Modal`。真正的它们都是 React 组件，这里照 props 造一个 `input[type=password]` / 一个
    // `[role=dialog]`，并把 props 原样记进 `recorded`——用例要核对的是"徽标说配没配、能不能写""弹窗
    // 开没开、标题是什么、正文摆了什么、底部那两个按钮是谁"这些**入参**，不是官方控件内部怎么画。
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives/client') {
      return {
        /*
         * `Button` 的假对象：真的那个是 `forwardRef`，按 `variant` / `size` 上官方那套类名，并把原生
         * button 属性透传下去。这里照 props 造一个真的 `<button>`——用例要核的正是"主动作是不是
         * 落在这个容器里""它禁没禁用""文案对不对"，这些全在**入参**上。
         */
        /*
         * `StateDot` 的假对象：真的那个按 `state` 挑颜色 / 转圈；这里造一个带 `data-state` 的 span——用例
         * 要核的正是"页头那枚点该点哪一档"，那是**入参**。
         */
        StateDot: (props) => react.createElement('span', { 'data-state': props.state, 'aria-hidden': 'true' }),
        Button: (props) => {
          const { variant = 'ghost', size = 'md', icon, className, children, ...rest } = props
          return react.createElement(
            'button',
            { type: 'button', ...rest, 'data-variant': variant, 'data-size': size, className },
            // 没有 icon 时 children 保持原样（不包成数组）：`strings()` 与 `props.children === '…'`
            // 这类断言都按"文案就是那个字符串"写，多一层数组会让它们读不到。
            icon === undefined || icon === null ? children : [icon, children],
          )
        },
        /*
         * `Tag` 的假对象：真的那个画 `<span data-tone=…>`（类名是 CSS module 的哈希名）。用例核的是
         * "这枚标签是不是中性/危险那几档""文案是什么"，所以把 `tone` 原样搬到 `data-tone` 上。
         */
        Tag: (props) =>
          react.createElement('span', { 'data-tone': props.tone ?? 'outline', className: props.className }, props.children),
        /*
         * `Input` 的假对象：真的那个是 `<span class="wrap">` 包一个内部化的 `<input>`，外部属性全透传给
         * 那个 input。用例核的是"有没有一个输入框、它的值与提示对不对"。
         */
        Input: (props) => {
          const { icon, className, ...rest } = props
          // `input` 是空元素，icon 不能塞成子节点（原语里那枚 icon 是包在 span.wrap 里的兄弟节点，
          // 本页没用到带 icon 的输入框）；这里只把原生属性与 className 透传下去。
          return react.createElement('input', { ...rest, 'data-primitive-input': 'true', className })
        },
        /*
         * `Tooltip` 的假对象：真的那枚把提示画成气泡（`portal` 到 body），并给锚点挂
         * `aria-describedby` 与一串鼠标 / 焦点处理器，DOM 里锚点本身不套壳。所以假对象也原样返回锚点：
         * 用例要核"这条提示写的是什么"，去 `recorded` 里找 `Tooltip` 这个组件元素读 `label`。
         */
        Tooltip: (props) => props.children,
        /*
         * 设置表单那一套的假对象：真的 `SettingsForm` 画字段、失败说明和一枚「保存」，两种字段各画一个
         * 带标签的输入框。用例核的是入参：哪几栏走官方字段、值与徽标对不对、保存按不按得动。
         */
        SettingsForm: (props) =>
          react.createElement(
            'form',
            { 'data-settings-form': 'true' },
            props.children,
            props.state.failed ? react.createElement('p', { role: 'status' }, props.labels.saveFailed) : null,
            react.createElement(
              'button',
              { type: 'button', disabled: !props.state.dirty || props.state.invalid || props.state.saving, onClick: props.onSave },
              props.state.saving ? props.labels.saving : props.labels.save,
            ),
          ),
        SettingsValueField: (props) =>
          react.createElement('input', {
            id: props.id,
            type: 'text',
            value: props.text,
            placeholder: props.placeholder,
            disabled: props.disabled,
            'aria-label': props.label,
            'data-settings-field': 'value',
            'data-overridden': props.overridden,
            onChange: (event) => props.onEdit(event.target.value),
          }),
        SettingsSecretField: (props) =>
          react.createElement('input', {
            id: props.id,
            type: 'password',
            value: props.text,
            disabled: props.disabled,
            'aria-label': props.label,
            'data-settings-field': 'secret',
            onChange: (event) => props.onEdit(event.target.value),
          }),
        MenuSurface: (props) => react.createElement('div', props, props.children),
        Pill: (props) => react.createElement('span', {}, props.children),
        IconSlidersTwoOutlineRegular: () => null,
        IconPanelLeftOutlineRegular: () => null,
        /*
         * `Checkbox` 的假对象：真的那个是 `<label>` 包 `<input type=checkbox>` 与可见 label。用例核的是
         * 勾选态、禁用态与无障碍名字（`label` 传空串时名字由外面的行 label 兜底）。
         */
        Checkbox: (props) =>
          react.createElement(
            'input',
            {
              type: 'checkbox',
              checked: props.checked,
              disabled: props.disabled,
              title: props.title,
              'aria-label': props.label,
              className: props.className,
              onChange: () => props.onChange(!props.checked),
            },
          ),
        /*
         * `SegmentedControl` 的假对象：真的那个是 `role="tablist"` 包一排 `role="tab"`，类名同样是 hash。
         * 用例要核的是**顺序与默认页**（顺序 = `options` 的顺序，默认页 = 受控的 `value`），
         * 所以这里照 `options` 造出真的 `role=tab` 那一排，`aria-selected` 按 `value` 判。
         */
        SegmentedControl: (props) =>
          react.createElement(
            'div',
            { role: 'tablist', 'aria-label': props.label, className: props.className, 'data-segment-values': props.options.map((o) => o.value).join(' ') },
            props.options.map((option) =>
              react.createElement(
                'button',
                {
                  key: option.value,
                  id: `${props.id}-${option.value}`,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': option.value === props.value,
                  'aria-controls': `${props.id}-${option.value}-panel`,
                  disabled: props.disabled === true || option.disabled === true,
                  title: option.title,
                  onClick: () => props.onChange(option.value),
                },
                option.label,
              ),
            ),
          ),
        /*
         * `Switch` 的假对象：真的那个画一个受控开关（按钮 + 滑块）。用例要核的是"这里是官方那个开关，
         * 而不是本页手写的勾选框"以及它的三处入参（`checked` / `disabled` / `label`），
         * 所以按 props 造一个带 `data-switch` 的元素记进 `recorded`。
         */
        Switch: (props) =>
          react.createElement('button', {
            type: 'button',
            'data-switch': 'true',
            'data-checked': props.checked,
            disabled: props.disabled,
            'aria-label': props.label,
            onClick: () => props.onChange(!props.checked),
          }),
        // `Modal` 的假对象：真那个会 createPortal 到 body、管 Escape 与焦点归还，这里没有渲染器也没有
        // DOM；用例只关心它的四处入参——`open`（回 null 的契约）、`title`、`children` 与 `footer`。
        Modal: (props) =>
          props.open === false
            ? null
            : react.createElement(
                'div',
                {
                  role: 'dialog',
                  'aria-modal': 'true',
                  'aria-label': props.title,
                  className: props.className,
                  'data-close-label': props.closeLabel,
                },
                react.createElement('h2', { className: 'dsm-fakeDialogTitle' }, props.title),
                // 真那个在标题下面摆一行支撑句（描述远端地址那类事实），示例数据照它来，否则用例看不见这段话。
                props.description === undefined
                  ? null
                  : react.createElement('p', { className: 'dsm-fakeDialogDescription' }, props.description),
                props.children,
                props.footer === undefined
                  ? null
                  : react.createElement('div', { className: 'dsm-fakeDialogFooter' }, props.footer),
              ),
      }
    }
    throw new Error(`产物 require 了平台模块表里没有的模块：${specifier}`)
  })
  return { entry, mod, nodes, recorded, sets }
}

test('客户端产物：只 require 平台基线模块，id 与包名一致', { skip }, () => {
  const requires = [...code.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1])
  // 宿主提供 React 和官方控件库。控件库用浏览器入口。
  const baseline = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client']
  for (const specifier of new Set(requires)) {
    assert.ok(
      baseline.includes(specifier),
      `产物 require 了非基线模块 ${specifier}：要用它就得先写进 dsh.client.external`,
    )
  }
  // 反面证据：非基线模块必须在 `dsh.client.external` 里点名申请，本包一个都没申请。
  assert.deepEqual(pkg.dsh?.client?.external ?? [], [], '本包不该申请非基线模块')

  const { entry } = loadBundle()
  assert.equal(entry.id, pkg.name, '工厂 id 必须是包名')
})

test('客户端产物：包后缀与宿主导出的文件名一致（.dshsess）', { skip }, () => {
  // 后缀曾经在这一侧写成 `.dhsess`（宿主 web.ts 的 fileName() 一直是 `.dshsess`，魔法字节也是
  // `DSHSESS1`）。看着只是错字，实际把功能弄坏了：导入的文件选择框带着 `accept=".dhsess"`，
  // 刚导出的包在下拉里被过滤器挡掉，用户以为导入坏了。
  assert.equal(/\.dhsess\b/i.test(code), false, '客户端产物里不该再出现 .dhsess 这个后缀')
  assert.ok(code.includes('.dshsess'), '文件选择框与文案要用 .dshsess')
  assert.ok(code.includes('accept: ".dshsess"'), '文件选择框的过滤器要与宿主导出的后缀一致')
})

test('客户端产物：导出面符合客户端插件契约', { skip }, () => {
  const { mod } = loadBundle()
  assert.equal(mod.name, pkg.name)
  // 展开一层：产物在另一个 vm realm 里，它的 Array 原型与本文件的不是同一个，
  // deepStrictEqual 会以「结构相同但引用不等」判定失败。
  assert.deepEqual([...mod.inject], ['slots', 'locale'])
  assert.equal(typeof mod.apply, 'function')
})

/** 跑一次 apply，收下所有注册面（后面几个用例共用）。 */
function mount({ translate, state, meta, panel, arrays, strings, nulls, configForms, credentials, pluginNavigation, fetch, projectList, renderList } = {}) {
  const { mod, nodes, recorded, sets } = loadBundle({ firstNull: state, panel, arrays, strings, nulls, meta, fetch, projectList, renderList })
  const registrations = []
  const dictionaries = []
  const effects = []
  const injectedSlots = []
  const injectedServices = []
  const bound = []
  const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key)
  // 页面渲染时问到的每一个键（`t()` 的入参）都记下来，并当场核一遍它在本字典里：字面量键已经有
  // 编译期那道（`LocaleNamespaceMap` + `LocaleDictOf`），这条管的是**动态拼出来的**那些（键表、
  // 码 → 键的映射）——漏在字典外的话，界面上露出来的就是键名本身。
  //
  // 三个例外是刻意让它落到宿主 `common` 命名空间的词（`cancel` / `close` / `save`）：它们在
  // 字典里**必须缺席**，由宿主那条查找链兜住（见下面那条断言）。
  const asked = new Set()
  const seat = (key, params) => {
    asked.add(key)
    const dictionary = dictionaries[0]?.dicts.zh ?? {}
    assert.ok(
      Object.hasOwn(dictionary, key) || REUSED_COMMON.includes(key),
      `页面问到的键不在字典里：${key}`,
    )
    return (translate ?? t)(key, params)
  }

  mod.apply({
    effect(callback, label) {
      effects.push(label)
      return callback()
    },
    inject(dependencies, callback) {
      // 客户端壳里这就是就地起一个带依赖声明的子 fiber；这里只记下依赖并立刻跑一遍回调，
      // 顺带记下回调拿到的服务，好在用例里核对「浏览…」真的接在宿主选择器上、密码框真的接在
      // 宿主机凭据服务上（`remote.credentials`）。
      injectedServices.push({ dependencies })
      const scoped = {
        // 设置接入点（`configForms`）按用例给：不给就等于宿主没提供它，同步设置表单要自己说明。
        ...(configForms === undefined ? {} : { configForms }),
        // 凭据服务同理：不给就等于宿主没装凭据提供方，密码框那一块要说明"只能走环境变量"。
        ...(credentials === undefined ? {} : { remote: { credentials } }),
        // 插件页导航（`pluginNavigation`）：不给就等于宿主没装插件管理器，那一枚「同步设置」禁用。
        ...(pluginNavigation === undefined ? {} : { pluginNavigation }),
        uiWorkspace: {
          async pickDirectory() {
            return '/tmp/picked'
          },
          async listDirectory(path) {
            // 宿主 browse 能力的形状：一层目录 + 面包屑（这里只求字段齐，页面能画出来）。
            return {
              path: path ?? '/home/tester',
              home: '/home/tester',
              crumbs: [{ name: 'home', path: '/home', hidden: false }],
              entries: [{ name: 'work', path: `${path ?? '/home/tester'}/work`, hidden: false }],
              truncated: false,
            }
          },
        },
      }
      return callback(scoped)
    },
    locale: {
      register(namespace, dicts) {
        dictionaries.push({ namespace, dicts })
        return () => {}
      },
      bind(namespace) {
        bound.push(namespace)
        return translate ?? t
      },
    },
    slots: {
      inject(slot, callback) {
        injectedSlots.push(slot)
        return callback()
      },
      register(registration, component) {
        // 框架在渲染时把 `t` seat 叠在注册面之上（条目声明了 `locale` 就有它）。本文件照同一个
        // 合成顺序把它补上，于是"页面拿到的 `t` 来自框架、不是插件自己 inject 的"在用例里也成立；
        // 插件自己 inject 的那一份留在 `injected` 上，供下面那条断言核它**没有** `t`。
        const injected = registration.inject
        registrations.push({
          registration: { ...registration, inject: () => ({ ...(injected?.() ?? {}), t: seat }) },
          component,
          injected,
        })
        return () => {}
      },
    },
  })

  return {
    mod, nodes, recorded, sets, registrations, dictionaries, effects, injectedSlots, injectedServices,
    bound, t, seat, asked,
  }
}

/**
 * 设置那一节（`settings.section`）渲染出来的那棵树。
 *
 * 「会话管理」现在有两个落点：侧栏那一页做事（`registrations[0]`，主栏），设置那一页只放同步配置。
 * 配置表单的用例渲染的是后者——它不在页面里了。
 *
 * @param mounted `mount()` 的返回值。
 * @returns 渲染结果（元素树）。
 */
function settingsEntry(mounted) {
  const entry = mounted.registrations.find((item) => item.registration.name === 'plugins.bundle.config')
  assert.ok(entry !== undefined, '要注册插件页那格配置')
  return entry
}

/** 设置那一节的注册条目渲染出来的那棵树。 */
function settingsOf(mounted) {
  const entry = settingsEntry(mounted)
  // `plugins.bundle.config` 的正文只在 `view: 'page'` 时画（契约里那一格只拿得到这个值）。
  return entry.component({ view: 'page', ...entry.registration.inject() })
}










/**
 * 树里每一枚主动作按钮所在的容器（`cardHead` / `controls` / `root`）。
 *
 * 识别方式：主动作从手写的 `<button className="dsm-button dsm-primary">` 换成了官方
 * `@deepseek-ai/dsh-client-ui-primitives` 的 `<Button variant="primary">`，所以判据跟着换成
 * **看 `variant` 这个 prop 是不是 `'primary'`**（`dsm-primary` 那个类名已经不在产物里了）。
 * 判的东西没变：还是"这枚主动作落在哪个容器里"。
 *
 * 官方 `Button` 是 forwardRef，`variant` 挂在**外面那层元素**上（不是它 `render()` 出来的
 * `<button>` 上），所以要下穿之前先认它。
 *
 * 一次下探里记下来，不分成"先收卡头再收按钮"两趟：函数组件每被调用一次都新建一批元素，两趟比对
 * 身份是对不上的（`strings()` 那条注释里同一个坑）。
 */
function primaryPlacements(node, inside = 'root', out = []) {
  if (Array.isArray(node)) {
    for (const item of node) primaryPlacements(item, inside, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const className = String(node.props?.className ?? '')
  const classes = className.split(/\s+/)
  // 官方 `Modal` 的底部动作行：真那个的类名来自 CSS module（`_footer_xxxx`），示例数据里的假对象叫
  // `dsm-fakeDialogFooter`。弹窗级的主动作就该站在这儿。
  const footer = classes.some((name) => name.startsWith('_footer_') || name === 'dsm-fakeDialogFooter')
  const nested = footer ? 'dialogFooter' : classes.includes('dsm-cardHead') ? 'cardHead' : classes.includes('dsm-controls') ? 'controls' : inside
  // 官方 Button 的主动作：`variant="primary"`（见上面说明）。
  if (node.props?.variant === 'primary' && node.type !== 'button') out.push(nested)
  if (isComponentType(node.type)) return primaryPlacements(renderType(node.type, node.props), nested, out)
  if (node.type === 'button' && classes.includes('dsm-primary')) out.push(nested)
  return primaryPlacements(node.props?.children, nested, out)
}

/**
 * 树里每一枚官方 `Button` 的变体，按它**落在哪个容器里**分类。
 *
 * 与 `primaryPlacements()` 同一个走法：官方 `Button` 是 forwardRef，`variant` 挂在外面那层元素上，
 * 要先认组件那一层再下穿。假原语把变体写在渲染出来的 `data-variant` 上（缺省就是 `ghost`），所以认的
 * 是那个属性——**没写 `variant` 的按钮也算进来**，它们正是要抓的"裸着"那一类。
 *
 * `where` 为 `any` 时检查页面上的按钮，为 `bulkActions` 时只检查会话列表底部的批量操作。
 */
function variantsOf(node, where, path = [], out = []) {
  if (Array.isArray(node)) {
    for (const item of node) variantsOf(item, where, path, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const classes = String(node.props?.className ?? '').split(/\s+/).filter(Boolean)
  const next = [...path, ...classes]
  if (isComponentType(node.type)) return variantsOf(renderType(node.type, node.props), where, path, out)
  if (node.type === 'button' && node.props?.['data-variant'] !== undefined) {
    // 页头次要操作和项目栏开合使用透明按钮，单独核对页头主动作。
    if (next.includes('dsm-headActions') || classes.includes('dsm-treeToggle') || classes.includes('dsm-paneClose')) return out
    const hit =
      where === 'any'
        ? true
        : next.includes('dsm-bulkActions')
    if (hit) out.push(String(node.props['data-variant']))
  }
  return variantsOf(node.props?.children, where, next, out)
}







test('客户端产物：页面组件在初始状态下能渲染成元素（不抛）', { skip }, () => {
  const { registrations, recorded } = mount()
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  // 假 react 的钩子返回初始值，因此走的是「还没读到数据」那一支渲染；
  // 它照样会把整个函数体跑一遍（文案、格式化、表格外壳），是产物层面最便宜的渲染冒烟。
  const element = component(inject())
  assert.equal(typeof element, 'object')
  assert.notEqual(element, null)
  // 注意首帧只渲染当前那一页（默认「传输」），迁移页要点了页签才在树上：
  // 目录字段的两种分支因此不在这个冒烟用例的射程内，别把断言写在这里骗自己。
})







/**
 * 树里每一枚"选行工具按钮"所在的容器（`cardHead` / `options` / `controls` / `root`）与禁用态。
 *
 * 与 `primaryPlacements()` 同一个走法（一次下探里记下来，不分成两趟）：函数组件每被调用一次都新建
 * 一批元素，两趟比对身份是对不上的。
 *
 * 这两枚现在是官方 `Button`（forwardRef）：`disabled` 挂在外层那个元素上，`render()` 出来的内层
 * `<button>` 不带它。所以认按钮时**在外层就把容器、文案与禁用态一起记下来**（文案从 props.children
 * 取，就是那枚 `list.selectAll` / `list.clear` 键），再往下走。
 */
function pickPlacements(node, inside = 'root', out = []) {
  if (Array.isArray(node)) {
    for (const item of node) pickPlacements(item, inside, out)
    return out
  }
  if (node === null || typeof node !== 'object') return out
  const classes = String(node.props?.className ?? '').split(/\s+/)
  const nested = classes.includes('dsm-cardHead')
    ? 'cardHead'
    : classes.includes('dsm-options')
      ? 'options'
      : classes.includes('dsm-controls')
        ? 'controls'
        : inside
  // 官方 `Button` 是组件：下穿到它的渲染结果（假对象画出来的是一个真的 `<button>`，文案与禁用态
  // 都在那个元素上）。**不能在这里也记一笔**——否则同一枚按钮会被记两次（一次按组件、一次按它画出来
  // 的 button），"一对选行工具"就成了两对。判据只有一处：那个真的 `button`。
  if (isComponentType(node.type)) return pickPlacements(renderType(node.type, node.props), nested, out)
  if (node.type === 'button') {
    const text = strings(node)[0]
    if (text === 'list.selectAll' || text === 'list.clear') {
      out.push({ text, where: nested, disabled: node.props?.['disabled'] === true })
    }
    return pickPlacements(node.props?.children, nested, out)
  }
  return pickPlacements(node.props?.children, nested, out)
}










/** 候选面板里列出来的行：每一行都是一枚 `dsm-dirEntry dsm-candidate` 按钮。 */
function candidateRows(recorded) {
  return recorded.filter((node) => node.type === 'button' && String(node.props?.className ?? '') === 'dsm-dirEntry dsm-candidate')
}

/** 某个目录字段的值控件（候选面板的开关）。 */
function valueControl(recorded) {
  return recorded.find((node) => String(node.props?.className ?? '') === 'dsm-select dsm-selectPath dsm-pathValue')
}

/** 两个工作区、两条会话：目标候选是这两条，够看清"筛的是哪一份列表"。 */
const MIGRATE_FIELD_STATE = {
  sessionsRoot: '/home/u/.dsh/sessions',
  registryPath: '/home/u/.dsh/registry.json',
  problems: [],
  pickerKind: 'browse',
  sessions: [
    { id: 'a-1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 100, files: [] },
    { id: 'b-1', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 300, files: [] },
  ],
  workspaces: [
    { id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['a-1'] },
    { id: 'w2', path: '/home/u/dev/beta', title: '工作区乙', sessionIds: ['b-1'] },
  ],
}

/**
 * 「会话」页（迁移并进来之后）的 null 状态顺序（页面外壳的 `state` 由 mount 的 `firstNull` 种，这里
 * 从它自己那个 `error` 开始）：外壳 error → `busy` → `error` → `notice` → 删除弹窗 → `progress` →
 * `retitle` → `inspecting` → 目标字段 open → 目标字段 manual → **迁移弹窗** → **迁移结论**。
 *
 * 迁移那一路的状态**声明在原有状态之后**（见 ManagePanel.tsx 的注释），所以既有用例的种子位置不变；
 * 迁移的用例在这个函数里按名字挑位置，而不是数一串 `null`。
 */
const manageNulls = ({
  busy = null,
  progress = null,
  migrate = null,
  fields = null,
  inspecting = null,
  notice = null,
} = {}) => [
  null, // 页面外壳自己的 error（它排在分页之前，分页的 `state` 由 mount 的 firstNull 种）
  busy,
  null, // error
  notice, // 提示那一行（归档 / 导出之后那句）
  null, // 删除弹窗
  progress,
  inspecting,
  ...(fields ?? [null, null]), // 目标字段：候选面板 / 手输路径
  migrate, // 迁移弹窗
]

/**
 * 「会话」页的空串状态顺序：筛选条的搜索词 → **迁移的目标目录** → 新建工作区名称 →
 * （候选面板自己那个筛选框，开着时才是下一个）。
 */
const manageStrings = ({ query = '', to = '', title = '' } = {}) => [query, to, title]

/**
 * 一份只读的迁移计划（种进弹窗的 `migratePending` 状态里）。
 *
 * 「迁移」弹窗是点了按钮之后才在树上的——冒烟里给不出点击，所以要走弹窗那一段的用例都把它种进去。
 * 它配 `migratePlanNulls()` 用：那个函数按「会话」页的 null 状态顺序把它种进 `migratePending` 那一格
 * （顺序见 ManagePanel.tsx 里钩子的调用次序）。
 */
const MIGRATE_PLAN = {
  response: {
    mode: 'plan',
    ok: true,
    preview: {
      ok: true,
      problems: [],
      sessionIds: ['a-1'],
      to: '/home/u/dev/beta',
      sourceProjectDirs: ['/home/u/.dsh/sessions/alpha'],
      targetProjectDir: '/home/u/.dsh/sessions/beta',
      sessions: [],
      cascaded: 0,
      liveSkipped: [],
      strandedSources: [],
      files: 0,
      bytes: 0,
      artifacts: null,
      registryChange: null,
      summary: 'plan summary',
    },
    applied: false,
    rewritten: 0,
    moved: 0,
    artifactsMoved: 0,
    verified: false,
    problems: [],
    summary: 'plan summary',
    takesEffect: 'immediate',
  },
  error: null,
}
/**
 * 见 `MIGRATE_PLAN` 上面那段说明。
 *
 * `open` 给 `{field:'to', mode:…}` 时，同一次渲染里那个字段的面板就是开着的（装在 `fields.open`
 * 那个位置上）。
 */
const migratePlanNulls = (open = null) => manageNulls({ fields: [open, null], migrate: MIGRATE_PLAN })
























// ---- 确认弹窗：一个动作一个入口 ----
//
// 这次改动把"先点预览、看页面上的结果、再点确认"换成了"点动作 → 弹窗里看清单 → 确认或取消"。
// 下面几条钉住三件事：① 每个会写入磁盘的动作只有一个入口（页面上不再有独立的预览按钮）；② 弹窗里摆的
// 是宿主那份计划（清单、问题、备份位置），主按钮在计划不 ok 时真的禁用；③ 级联进来的行有出处标签。

/** 页面上开着的那几个弹窗（官方 `Modal` 渲染出来的 `role="dialog"` 元素，标题在 `aria-label` 上）。 */
function dialogsOf(recorded) {
  return recorded.filter((node) => node.props?.role === 'dialog')
}

/**
 * 弹窗里 footer 那两个按钮。
 *
 * 识别方式：手写 `<button className="dsm-button dsm-primary">` 换成了官方 `Button variant="…"`，
 * 假对象把 `variant` 落在 `data-variant` 上（见上面假 require 里 `Button` 的说明），所以判据换成
 * 看 `data-variant`。判的东西没变：footer 里哪一枚是主动作、哪一枚是取消。
 */
function footerButtonsOf(recorded) {
  return elementsOf(recorded.find((node) => String(node.props?.className) === 'dsm-fakeDialogFooter')).filter(
    (node) => node.type === 'button',
  )
}

/** 弹窗里的主按钮（footer 里 `variant="primary"` 的那个）。 */
function primaryOf(recorded) {
  return footerButtonsOf(recorded).find((node) => node.props?.['data-variant'] === 'primary')
}

/** 弹窗里的取消按钮（footer 里不是 primary 的那一枚）。 */
function cancelOf(recorded) {
  return footerButtonsOf(recorded).find((node) => node.props?.['data-variant'] !== 'primary')
}









// ---- 「要不要重启」怎么摆 ----
//
// 这一句曾经跟「已拉取 N 条…」拼成同一个字符串、画在**绿色**成功横幅里，于是"需要重启"与"不需要重启"
// 共用一块绿底，读的人分不出哪句是坏消息；文案本身也长到要分两行。现在的标准是：
//   - **只在坏消息时说话**：宿主自己接住时一个字都不说；
//   - 结论单独一条 warn 横幅，不跟绿色横幅同层；
//   - 真要重启时，预览弹窗里就提前说（判据由宿主随响应给，见 test/plugin/web.test.ts 与 src/web.ts）。


// ---- 同步的进度 ----
//
// 同步是这个插件里唯一"按条走网络"的长动作：整库同步可能是几百次往返、几十秒。宿主按条推事件
// （见 src/web.ts 的 sendEventStream），界面把弹窗正文换成进度条。下面两条分别钉住"进度怎么画"与
// "确认按钮真的接在那条事件流上"。


// ---- 其它长动作的进度 ----
//
// 进度块原先只有同步有（见上面那两条）。现在迁移 / 删除 / 回滚 / 导入 / 整理远端 / 重算名称 / 归档 /
// 扫库共用同一套地基：宿主那一侧一个 `streamResult()`（见 src/web.ts），界面这一侧一个
// `ProgressBlock`（见 ProgressBlock.tsx），写入磁盘的六个动作把它画在状态窗里（`RunDialog`）。
// 下面几条钉住三件事：宿主报的进度真的走到了界面上（照着点击走一遍事件流）、进度块的段名是一份共用
// 词汇、分母为 0 的段不画条、认不出来的段名有兜底。

/** 一条进度事件（形状见 src/shared/types.ts 的 `ProgressEvent`）。 */
const progressOf = (phase, done, total, label) => ({ phase, done, total, id: 's-1', ...(label === undefined ? {} : { label }) })

/**
 * 走一遍「确认迁移 → 宿主报进度 → 跑完」，每一步都能看当时的树。
 *
 * 为什么必须真点一下按钮：迁移应用之后，进度与结果画在**状态窗**里（`RunDialog`；状态在模块级
 * `logic/runJob.ts`，结果页由发起它的面板当场给的 `render(done)` 拼出来）。冒烟测试的示例数据没有口子把一份结论
 * 种进那个状态——只能照着用户的动作走：点「确认迁移」→ 喂一条进度 → 喂结果。
 *
 * 事件流由用例推着走（`push()` 一条分帧、`end()` 收尾），所以中途可以随时 `render()` 看那一刻的界面。
 * `render()` 返回的 `el` 是**这一次**渲染新造出来的元素（`recorded` 会累积，不切一段会把前后几次混在
 * 一起数）。
 *
 * @returns 渲染、推帧与点按钮要用的那几样。
 */
function migrationRun({ restart = false, sessions, picked = ['s-1'], applied: overrides = {} } = {}) {
  const pending = []
  const calls = []
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: sessions ?? [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [] },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const preview = {
    ok: true,
    problems: [],
    sessionIds: ['s-1'],
    to: '/home/u/dev/beta',
    sourceProjectDirs: ['/home/u/.dsh/sessions/alpha'],
    targetProjectDir: '/home/u/.dsh/sessions/beta',
    sessions: [{ id: 's-1', createdAt: 5, registered: true, alreadyAtTarget: false, sourceDir: '/x', targetDir: '/y', files: 1, bytes: 10 }],
    cascaded: 0,
    liveSkipped: [],
    strandedSources: [],
    files: 1,
    bytes: 10,
    artifacts: null,
    registryChange: null,
    summary: 'plan summary',
  }
  const plan = { mode: 'plan', ok: true, preview, applied: false, rewritten: 0, moved: 0, artifactsMoved: 0, verified: false, problems: [], summary: 'plan summary', takesEffect: 'immediate' }
  const applied = {
    mode: 'apply',
    ok: true,
    preview,
    applied: true,
    rewritten: 1,
    moved: 1,
    artifactsMoved: 0,
    verified: true,
    problems: ['s-2：这条还在跑，没搬'],
    summary: '已迁移 1 条会话。',
    backupDir: '/home/u/.dsh/dsh-session-manager/backups/2026-11-15T00-00-00',
    takesEffect: restart ? 'restart-required' : 'immediate',
    ...overrides,
  }
  const mounted = mount({
    state,
    panel: 'manage',
    strings: manageStrings({ to: '/home/u/dev/beta' }),
    arrays: [picked],
    nulls: manageNulls({ migrate: { response: plan, error: null } }),
    /*
      请求长什么样也归这条核：URL、方法、要不要事件流、请求体（侧边栏看不见的那条不该被送进去）。
      所以假 fetch 边收边记，用例事后按端点翻。
    */
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, accept: init?.headers?.accept, body: init?.body })
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
        body: { getReader: () => ({ read: () => new Promise((resolve) => pending.push(resolve)) }) },
        text: async () => {
          throw new Error('应用走的是事件流，不该读一次性 text()')
        },
      }
    },
  })
  /** 等几轮微任务 / 事件循环：让 fetch、读流、`startRun` 的 `.then` 依次应用。 */
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  const render = () => {
    const start = mounted.recorded.length
    const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    return { text, el: mounted.recorded.slice(start) }
  }
  return {
    mounted,
    render,
    flush,
    calls,
    push: (chunk) => pending.shift()({ done: false, value: new TextEncoder().encode(chunk) }),
    end: () => pending.shift()({ done: true }),
    applied,
  }
}





test('客户端产物：确认同步打的是应用端点，读的是一条事件流而不是等一次性 JSON', { skip }, async () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const calls = []
  // 收尾那条给一份**完整**的 SyncResponse：界面接着会读 `pulled` / `pushed` / `plan` 它们（缺一个就是
  // "真实宿主不会这么回，但界面不该当场崩"这件事的反面教材）。
  const result = {
    mode: 'apply',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [],
      push: [],
      pullIds: [],
      pushIds: [],
      bytesIn: 0,
      bytesOut: 0,
      localCount: 0,
      remoteCount: 0,
      machines: [],
    },
    applied: true,
    pulled: [],
    pushed: [],
    bytesIn: 0,
    bytesOut: 0,
    registryWritten: false,
    indexWritten: true,
    problems: [],
    takesEffect: 'immediate',
  }
  const chunks = [
    'data: {"type":"progress","progress":{"phase":"push","total":2,"done":0,"id":"s-1","label":"一"}}\n\n',
    `data: {"type":"result","result":${JSON.stringify(result)}}\n\n`,
  ]
  let index = 0
  let reads = 0
  // 弹窗开着（dialog='apply'）、还没点确认（busy=null）：主按钮就是那个入口。
  const mounted = mount({
    state,
    panel: 'sync',
    // 弹窗种成"计划"那一段：合并之后「确认同步」在计划段的底栏里（'apply' 那一段底栏只有「转到后台」）。
    nulls: [null, null, 'plan'],
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, accept: init?.headers?.accept })
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) => {
            calls.push({ header: name })
            return 'text/event-stream; charset=utf-8'
          },
        },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1
              return index < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[index++]) } : { done: true }
            },
          }),
        },
        // 一次性那条路必须**没被走到**：走错的话这里会被调用，用例当场红。
        text: async () => {
          calls.push({ text: true })
          return ''
        },
      }
    },
  })

  // 没有渲染器：得自己把页面组件调一次，还得**走一遍树**（`strings` 遇到函数组件会带着 props 调它），
  // 否则 SyncPanel 只是个没被展开的元素，里面的按钮压根没进 `recorded`。
  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  primaryOf(mounted.recorded).props.onClick()
  for (let tries = 0; tries < 50 && index < chunks.length; tries += 1) await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(calls.filter((call) => call.url !== undefined), [
    { url: '/dsh-session-manager/api/sync?mode=apply', method: 'POST', accept: 'text/event-stream' },
  ])
  assert.ok(
    calls.some((call) => call.header === 'content-type'),
    '先问 content-type：流还没开始就被挡下时（没配置同步）回的是一次性 JSON',
  )
  assert.equal(calls.some((call) => call.text === true), false, '事件流不走一次性 text()')
  assert.equal(index, chunks.length, '两块事件都被读出来了')
  assert.ok(reads >= chunks.length + 1, '一直读到 done（不是读一块就收手）')
})


test('客户端产物：同步预览读的也是一条事件流（不是等一次性 JSON）', { skip }, async () => {
  // 预览也要进度：它得先扫本机、再读远端索引、最后逐条比对内容，冷启动时那几秒界面原来只有一句
  // "正在预览…"。宿主两条路回的是同一个形状，所以这里钉的就是"点「同步」打的是那个端点、读的是流"。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const calls = []
  // 收尾那条给一份**完整**的 SyncResponse：界面接着会读 `plan` 它们。
  const result = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [],
      push: [],
      pullIds: [],
      pushIds: [],
      bytesIn: 0,
      bytesOut: 0,
      localCount: 0,
      remoteCount: 0,
      machines: [],
    },
    applied: false,
    pulled: [],
    pushed: [],
    bytesIn: 0,
    bytesOut: 0,
    registryWritten: false,
    indexWritten: false,
    problems: [],
    takesEffect: 'immediate',
  }
  const chunks = [
    'data: {"type":"progress","progress":{"phase":"scan","total":3,"done":0}}\n\n',
    'data: {"type":"progress","progress":{"phase":"remote","total":1,"done":1}}\n\n',
    `data: {"type":"result","result":${JSON.stringify(result)}}\n\n`,
  ]
  let index = 0
  let reads = 0
  const mounted = mount({
    state,
    panel: 'sync',
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, accept: init?.headers?.accept })
      return {
        ok: true,
        status: 200,
        headers: {
          get: (name) => {
            calls.push({ header: name })
            return 'text/event-stream; charset=utf-8'
          },
        },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1
              return index < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[index++]) } : { done: true }
            },
          }),
        },
        // 一次性那条路必须**没被走到**：走错的话这里会被调用，用例当场红。
        text: async () => {
          calls.push({ text: true })
          return ''
        },
      }
    },
  })

  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  const open = mounted.recorded.find((node) => node.type === 'button' && node.props?.children === 'sync.action')
  assert.ok(open !== undefined, '卡片头上那个「同步」就是预览的入口')
  open.props.onClick()
  for (let tries = 0; tries < 50 && index < chunks.length; tries += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.deepEqual(calls.filter((call) => call.url !== undefined), [
    { url: '/dsh-session-manager/api/sync', method: 'GET', accept: 'text/event-stream' },
  ])
  assert.equal(calls.some((call) => call.text === true), false, '预览也不走一次性 text()')
  assert.equal(index, chunks.length, '三条事件都读出来了（含算计划的那两条）')
  assert.ok(reads >= chunks.length + 1, '一直读到 done（不是读一块就收手）')
})


/** 同步设置表单的读写面：给定 `sync` 那一节的值，写入一律接受。 */
function syncForms(sync, user) {
  const snapshot = { status: 'ready', writable: true, value: { sync }, user }
  return { get: () => ({ getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async () => true }) }
}

test('同步设置：「不同步的工作区」用候选面板挑，不用浏览器画的 datalist', { skip }, () => {
  const configForms = syncForms({ url: 'https://dav.example.com/dsh', excludeWorkspaces: ['/a', '/b'] })
  const base = { sessionsRoot: '/s', registryPath: '/r' }
  const picks = (nodes) =>
    nodes.filter((node) => node.type === 'button' && node.props.children === 'sync.exclude.pick')

  const mounted = mount({ configForms, meta: { ...base, workspaceDirs: [{ path: '/a', title: '项目 A' }] } })
  const nodes = elementsOf(settingsOf(mounted))
  assert.equal(nodes.some((node) => node.type === 'datalist'), false, '不摆原生 datalist')
  assert.equal(nodes.some((node) => node.type === 'input' && node.props.list !== undefined), false)
  const buttons = picks(nodes)
  assert.equal(buttons.length, 2, '每一行各有一枚「选择…」')
  assert.deepEqual(buttons.map((node) => node.props['aria-expanded']), [false, false], '缺省都收着')
  buttons[1].props.onClick()
  assert.equal(mounted.sets.at(-1)?.value, 1, '点第二行的「选择…」展开的是第二行')

  // 一个工作区都没登记（或旧宿主没这一栏）：没有可挑的，不摆那枚按钮，输入框照旧能填。
  const bare = elementsOf(settingsOf(mount({ configForms, meta: base })))
  assert.equal(picks(bare).length, 0)
  assert.equal(bare.filter((node) => node.type === 'input' && node.props.placeholder === '/opt/work/scratch').length, 2)
})

test('同步设置：外框与单值字段都是官方的设置表单组件', { skip }, () => {
  const configForms = syncForms({ url: 'https://dav.example.com/dsh', timeoutMs: 30000 }, { sync: { url: 'https://dav.example.com/dsh' } })
  const nodes = elementsOf(settingsOf(mount({ configForms, meta: { sessionsRoot: '/s', registryPath: '/r' } })))
  assert.equal(nodes.filter((node) => node.props['data-settings-form'] === 'true').length, 1, '外框是官方 SettingsForm')
  const fields = nodes.filter((node) => node.props['data-settings-field'] === 'value')
  assert.deepEqual(
    fields.map((node) => [node.props['aria-label'], node.props['data-overridden']]),
    [
      ['sync.field.url', true],
      ['sync.field.machine', false],
      ['sync.field.timeout', false],
      ['sync.field.user', false],
    ],
    '四栏都走官方字段，徽标只亮在用户层写过的那一栏',
  )
  const save = nodes.filter((node) => node.type === 'button' && node.props.children === 'save')
  assert.equal(save.length, 1, '「保存」只有外框自带的那一枚')
  assert.equal(save[0].props.disabled, true, '没有改动时按不动')
})

test('样式源码：CSS 正文里没有反引号（模板字面量会被提前截断）', () => {
  // 现象：CSS 正文里写一个反引号，模板字面量就在那里断开，后面的 CSS 被当成 JS——报错落在很远的地方
  // （实测：产物报 "transcriptFilters is not defined"，而真凶是几百行之前的一对反引号）。
  // 这条写在读文件的这个文件里，不放进 styles.test.mjs：那个文件 import 样式模块，模块求值一炸就先抛了，
  // 人话根本没机会说。
  const source = readFileSync(join(root, 'src/client/styles.ts'), 'utf8')
  const openAt = source.indexOf('export const CSS = `')
  assert.notEqual(openAt, -1, '找不到 CSS 模板字面量')
  const head = 'export const CSS = `'
  const body = source.slice(openAt + head.length, source.indexOf('\n`', openAt))
  const at = body.indexOf('`')
  assert.equal(at, -1, `CSS 正文第 ${body.slice(0, Math.max(at, 0)).split('\n').length} 行附近出现了反引号`)
})

test('组件源码：一处 variant="ghost" 都不许有（官方缺省的那个变体就是裸的）', () => {
  // 渲染树那条判据只能盖到示例数据里**真渲染出来**的那些：横幅上的关闭、picker 展开之后的工具、备份页
  // 每一行上的恢复 / 回滚都是按需渲染的，示例数据里没有对应的数据就一个都不出现（实测：把横幅那枚改回
  // ghost，渲染树那条断言仍然是绿的）。所以这一条直接扫源码——`ghost` 是官方 `Button` 的缺省变体，
  // 用上它就等于"无边框无底色、鼠标放上去才看得出是按钮"。
  //
  // 唯一一枚**手写**的文字按钮不在此列：每行标题那一格（`.dsm-rowOpen`），它不是官方 `Button`。
  const sources = clientSourceFiles()
  assert.ok(
    sources.filter((file) => file.name.endsWith('.tsx')).length >= 20,
    '递归遍历要真扫到组件：按目录名写死路径时，目录一搬这里会静默漏扫',
  )
  const hits = []
  for (const { name, path, source } of sources) {
    if (!name.endsWith('.tsx')) continue
    source.split('\n').forEach((line, index) => {
      if (line.includes('variant="ghost"')) hits.push(`${relative(root, path)}:${index + 1}`)
    })
  }
  assert.deepEqual(hits, [], `这些地方还在用官方缺省的 ghost（按钮看着像一段文字）：${hits.join('、')}`)
})


test('会话库读取失败在弹窗中显示，已有操作窗口时先等它关掉', { skip }, () => {
  const state = { sessionsRoot: "/sessions", registryPath: "/registry", problems: [], sessions: [], workspaces: [] }
  const cause = '无法读取会话目录'
  for (const panel of ['manage', 'backup']) {
    const mounted = mount({ state, panel, nulls: [cause], renderList: true })
    const page = mounted.registrations[0]
    const text = strings(page.component(page.registration.inject()))
    const dialogs = dialogsOf(mounted.recorded)
    assert.deepEqual(dialogs.map((dialog) => dialog.props['aria-label']), [panel === 'manage' ? 'feedback.error' : 'backup.title'])
    assert.equal(text.includes(cause), panel === 'manage')
  }
})

test('凭据服务按冒号键名声明：0.4 里点号写法只是暂时兼容', { skip }, () => {
  const { injectedServices } = mount()
  const names = injectedServices.flatMap(({ dependencies }) => [...dependencies])
  assert.ok(names.includes('remote:credentials'), JSON.stringify(names))
  assert.deepEqual(names.filter((name) => name.includes('.')), [])
})
