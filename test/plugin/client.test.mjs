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

test('客户端产物：apply 把「会话管理」注册到设置里的一页，并带上字典与注入面', { skip }, async () => {
  const { nodes, registrations, dictionaries, effects, injectedSlots, injectedServices, bound, seat } = mount()

  // Slot 用 inject 等声明到位，而不是直接 register——声明可能晚于本插件 apply。
  // 三条：设置里那一页、侧栏那一行、主栏那一页（后两条是同一个页面的第二个落点）。
  assert.deepEqual(injectedSlots, ['main', 'sidebar.panellist', 'plugins.bundle.config'])
  assert.equal(registrations.length, 3)
  const byName = (slotName) => {
    const hit = registrations.find((item) => item.registration.name === slotName)
    assert.ok(hit !== undefined, `要注册 ${slotName}`)
    return hit
  }
  // 配置那一格挂在**插件页**上（`plugins.bundle.config`），键是包名：设置页里不再有本包的一页。
  const config = byName('plugins.bundle.config').registration
  assert.equal(config.key, '@he0119/dsh-session-manager', '按包名作键')
  assert.equal(config.locale, 'dsh-session-manager')
  assert.equal(typeof byName('plugins.bundle.config').component, 'function', '注册的必须是一个组件')
  // 配置表单不需要目录选择器：这一格的注入面里只有框架补进来的 `t`。
  assert.deepEqual(Object.keys(config.inject()), ['t'])
  // 主栏那一页与侧栏那一行用同一个 id 配对。
  const page = byName('main').registration
  assert.equal(page.key, 'session-manager')
  assert.equal(typeof byName('main').component, 'function')
  const sidebarEntry = byName('sidebar.panellist').registration
  assert.equal(sidebarEntry.id, page.key)
  assert.equal(typeof sidebarEntry.label(), 'string')
  // bind 是惰性的（label 与 inject 都是 thunk）：侧栏那一行与设置那一行各投影一次，于是各绑过一次。
  assert.ok(bound.length > 0 && bound.every((namespace) => namespace === 'dsh-session-manager'))

  // 翻译函数是**框架 props**，不是插件自己 inject 的：注册选项声明 `locale: NS`，框架据此把 `t`
  // 送进组件（本文件在 register 那里照同一条合成顺序补上）。插件自己 inject 的注入面里因此只剩
  // 目录选择器那一项——多 inject 一个 `t` 会把框架那一个盖掉，那正是这条断言要拦的事。
  assert.deepEqual(Object.keys(byName('main').injected() ?? {}), ['directory'])
  assert.equal(page.inject().t, seat)

  // 目录选择器与凭据服务：都作为**可选**依赖收（由别的客户端插件提供，不写进顶层 inject），
  // 服务不在时整页照装——只是对应那一块要自己说明。凭据那两个名字都声明：命名空间服务挂在
  // `remote` 下面，官方的客户端插件（网页搜索那张卡）也是这么写的。
  // 跨 realm：产物在另一个 vm 里，它的数组原型与本文件的不是同一个，先摊成宿主数组再比。
  assert.deepEqual(
    injectedServices.map((entry) => [...entry.dependencies]),
    [['configForms'], ['uiWorkspace'], ['remote', 'remote.credentials'], ['pluginNavigation']],
  )
  // 两个调用面都要接上：宿主只给其中一个（`native` 给 pick、`browse` 给 list），
  // 界面按 /state 里的 pickerKind 选一种用，所以这里两个都得能取到。
  const picker = page.inject().directory
  assert.equal(typeof picker, 'function', '界面要能取到宿主目录选择器')
  const api = picker()
  assert.equal(typeof api.pick, 'function', '界面要能取到宿主的系统对话框调用')
  assert.equal(typeof api.list, 'function', '界面要能取到宿主的目录浏览调用')
  assert.equal(await api.pick(), '/tmp/picked', '取到的就是宿主 uiWorkspace 的 pickDirectory')
  const listing = await api.list('/home/tester')
  assert.equal(listing.path, '/home/tester', 'listDirectory 的返回原样透出（路径由宿主说了算）')

  // 字典：两份语言、同一个命名空间
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0].namespace, 'dsh-session-manager')
  const { zh, en } = dictionaries[0].dicts
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), '两份字典的键集必须一致')
  assert.ok(Object.keys(zh).length > 20, '字典不该是空壳')
  // 取消 / 关闭 / 保存走宿主 `common` 命名空间（查找链在本命名空间缺席时落到它）：这两处必须
  // 一边缺席、一边存在——本字典里留一份就不会用宿主那份，两种语言各写一遍正是要避免的事。
  for (const key of REUSED_COMMON) {
    assert.ok(!Object.hasOwn(zh, key) && !Object.hasOwn(en, key), `${key} 该由宿主 common 提供`)
  }

  // 界面文案是纯文本渲染（`dd` / 提示里写什么就显示什么），所以字典里不能有 Markdown 记号：
  // 说明页原来那两条 `**…**` 就是原样露在页面上的（用户截图报的）。
  for (const [language, dictionary] of [['zh', zh], ['en', en]]) {
    const marked = Object.keys(dictionary).filter((key) => String(dictionary[key]).includes('**'))
    assert.deepEqual(marked, [], `${language} 字典里摆着 Markdown 星号（会原样显示）`)
  }

  /*
   * 「活动中的会话删不掉」这句必须连**出路**一起给：Web 端没有「关闭这条会话」这个动作，会话被点开或跑过
   * 之后一直攥在宿主手里，唯一让它放手的办法是重启 DSH（ACP 客户端另有 session/close）。原来那句"先关掉
   * 它再删"在 Web 端做不到——照着做的人找不到那个动作。行上的悬浮提示与说明页的问答里都得点名重启；动作页
   * 那条有"每段最多两行"的预算（见下面 PAGE_PROSE），只留一句"做法见「说明」"指过来，所以这里单独核它指向
   * 了说明页。
   */
  for (const [language, dictionary] of [['zh', zh], ['en', en]]) {
    const remedy = language === 'zh' ? /重启 DSH/ : /restart(?:ing)? DSH/i
    for (const key of ['tag.liveTip', 'help.faq.liveA']) {
      assert.match(String(dictionary[key]), remedy, `${language}：${key} 要说清怎么让宿主放手（重启 DSH）`)
    }
    assert.match(
      String(dictionary['manage.delete.hint']),
      language === 'zh' ? /说明/ : /Help/,
      `${language}：删除卡片那条说明要指到「说明」页，做法写在那里`,
    )
  }

  /*
   * 拉取 / 推送两张表的动作标签：那一列是 88px（单元格左右各 8px padding → 标签可用 70px），标签自己
   * 还有左右各 6px padding 与 1px 边框。真机（dev GUI）在这一列上量到：zh「分叉·重推」75px、en
   * 'Replace local' 88px、'No mapping' 83px、'目标目录缺失' 87px —— 都超过 70px，画出来是「分叉…」
   * 这种省略号（用户截图报过），而装得下的那些是 49~63px（「分叉重推」「覆盖本机」「重推刷新」
   * 'Re-push' 'Replace' 'Forked' 'No map' 'No dir'）。
   *
   * 这里用同一把尺子钉住：非 ASCII 字符（汉字、间隔号）按 12px、其余按 6.5px，加上标签自己的
   * 14px（padding + 边框），超过 70px 就是"会被截断"。估算式对上面那批实测值最多高估 11px、最多
   * 低估 5px，所以它抓的是差得远的那种（实测 75px 以上），而不是一两个像素的边界。「这次不动」那张
   * 表是 122px 的列，装的是「两边各自写过」这种更长的短语，不在这条里。
   */
  const SYNC_ACTION_LABELS = [
    'sync.tag.pull',
    'sync.tag.push',
    'sync.tag.repush',
    'sync.tag.localNewer',
    'sync.tag.replace',
    'sync.tag.noMapping',
    'sync.tag.missingTarget',
  ]
  const labelWidth = (text) =>
    [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x7f ? 12 : 6.5), 14)
  for (const [language, dictionary] of [
    ['zh', zh],
    ['en', en],
  ]) {
    const tooWide = SYNC_ACTION_LABELS.map((key) => ({ key, text: String(dictionary[key]) }))
      .filter((entry) => labelWidth(entry.text) > 70)
      .map((entry) => `${entry.key}="${entry.text}"`)
    assert.deepEqual(tooWide, [], `${language}：拉取/推送两张表的动作标签要装得进 88px 那一列`)
  }

  // 说明文字的分工：动作页只写"当下要做的决定"，词条与边界条件（分类含义、谁判的、删完侧边栏为什么
  // 还在、回滚与恢复的差别…）集中到「说明」页。这条分工靠自觉会漂回去——每加一个功能都想在按钮边上
  // 多解释一句，攒起来就是读者每次都要扫过去的散文（实测动作页正文曾经 187 / 382 / 144 字，最长一段
  // 192 字）。这里钉它的机械面：**动作页上的每一段说明都不超过两行**。
  // 两行的容量按实测的排版算：卡片正文宽 534px、说明句 12px（内建描述那一档），一行约 44 个汉字、
  // 英文约 87 个字符，所以两行的上限在 88 / 174 上下。精简之后下面这两个数收到一半多一点（最长的一条：
  // 中文 50 字、英文 128 字符，都在「会话」页那两条 hint 上，在 dev GUI 里量下来都是两行）。超过上限
  // 不是"字太多"，是"这段该搬去「说明」页"。
  const PAGE_PROSE = {
    zh: 56,
    en: 130,
  }
  const actionKeys = [
    'transfer.export.hint',
    'transfer.import.hint',
    'manage.hint',
    'manage.delete.hint',
    'backup.hint',
    'list.filter.hint',
  ]
  for (const [language, cap] of Object.entries(PAGE_PROSE)) {
    const dictionary = language === 'zh' ? zh : en
    const over = actionKeys
      .filter((key) => String(dictionary[key]).length > cap)
      .map((key) => `${key}=${String(dictionary[key]).length}`)
    assert.deepEqual(over, [], `${language}：动作页上的说明每段最多两行（更长的就该进「说明」页）`)
  }

  // 样式随 effect 注入
  assert.ok(nodes.length >= 1, 'installStyles 应当往 head 里放一个 <style>')
  assert.ok(effects.some((label) => String(label).includes('stylesheet')))
})

test('客户端产物：侧栏里挂上了「会话管理」——同一个 id 连着主栏那一页，图标跟侧栏给的尺寸', { skip }, () => {
  const mounted = mount()
  const entry = mounted.registrations.find((item) => item.registration.name === 'sidebar.panellist')
  const panel = mounted.registrations.find((item) => item.registration.name === 'main')
  assert.ok(entry !== undefined, '侧栏那一条要注册')
  assert.ok(panel !== undefined, '主栏那一页要注册')
  // 宿主按 id 把两者配起来：`main` 的 key 与侧栏那一条的 id 必须是同一个值。
  assert.equal(panel.registration.key, entry.registration.id)
  assert.equal(entry.registration.id, 'session-manager')
  assert.equal(entry.registration.locale, 'dsh-session-manager')
  // 排在自动化任务（10）之后、上下文洞察（20）之前，不抢第一个。
  assert.equal(entry.registration.order, 12)
  assert.equal(typeof entry.registration.label(), 'string', '侧栏那行的名字要由 label 投影出来')

  // 图标吃侧栏给的边长，颜色走 currentColor（不写死色值，选中/悬停/深浅主题都跟着那一行走）。
  const icon = entry.component({ size: 18, active: true })
  assert.equal(icon.props.width, 18)
  assert.equal(icon.props.height, 18)
  assert.equal(icon.props['aria-hidden'], 'true')

  // 主栏那一页自己带滚动视口：宿主的 .mainPanel 是定高 flex 列 + overflow: hidden，不给就看不到下面。
  const page = panel.component({ ...panel.registration.inject(), t: mounted.t })
  assert.equal(page.props.className, 'dsm-globalPage')
  const scroll = mounted.recorded.find((node) => node.props?.className === 'dsm-globalScroll')
  assert.ok(scroll !== undefined, '要有滚动视口')
  const content = mounted.recorded.find((node) => node.props?.className === 'dsm-globalContent')
  assert.ok(content !== undefined, '内容列要限宽居中')
})

test('客户端产物：导航行的文案跟着语言走（同一个 thunk 每次投影重新取）', { skip }, () => {
  // 设置外壳投影导航行时走 resolveSlotLabel（是函数就调用），并且订阅了 locale 快照：
  // 因此这里必须能在不重新注册的前提下换一份文案，否则切语言后导航行会停在旧语言。
  let active = 'zh'
  const { registrations } = mount({
    translate: () => (active === 'zh' ? '会话管理' : 'Session management'),
  })
  // 侧栏那一行有一份 label（插件页那一格挂在插件页自己的标题下，不带 label）。
  const entry = registrations.find((item) => item.registration.name === 'sidebar.panellist')
  assert.ok(entry !== undefined)
  active = 'zh'
  assert.equal(entry.registration.label(), '会话管理')
  active = 'en'
  assert.equal(entry.registration.label(), 'Session management')
})

test('客户端产物：页面上没有页签，四件事各是一处入口', { skip }, () => {
  // 现象（用户截图报的）：页头那排「会话 / 传输 / 同步 / 备份」把四件事摆成同级，切一次就丢一次勾选。
  // 现在页面只剩列表：导出跟着勾选走（动作行），导入跟勾选无关（状态栏），同步与备份各一处。
  const { registrations } = mount()
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  // 用注入面给的 t（键回显）渲染，于是文案就等于字典键，断言不依赖任何一种语言。
  const tree = component(inject())
  const text = strings(tree)
  const tabs = elementsOf(tree).filter((node) => node.props?.role === 'tablist')
  assert.equal(tabs.length, 0, '页签整层删掉了：不再有 role=tablist，也没有 aria-selected 那一排')
  /*
   * 页签那一层用的是官方 `SegmentedControl`（`role="tablist"` + `aria-selected`），所以这里核的是
   * **页面上**那套东西不见了。整份产物里不能完全不提它：设置表单里"自动那一档"的三选一正是同一个
   * 原语，那是表单控件、不是页签——判据落在页面外壳那几个文件上。
   */
  const pageFiles = ['ManagerPanel.tsx', 'SyncPanel.tsx', 'ManagePanel.tsx']
  const byName = new Map(clientSourceFiles().map((file) => [file.name, file.source]))
  for (const name of pageFiles) {
    const source = byName.get(name)
    assert.ok(source !== undefined, `${name} 应该在 src/client 下`)
    assert.equal(source.includes('SegmentedControl'), false, `${name} 里不该再出现分段控件`)
  }
  // 四处入口：动作行上的导出、状态栏上的导入与备份、页头上的同步。
  assert.ok(text.includes('export.action'), '动作行里有「导出所选」')
  assert.ok(text.includes('import.entry'), '状态栏里有「导入…」')
  assert.ok(text.includes('place.sync'), '页头那枚同步状态（没读到配置时说的是「同步」）')
  assert.ok(text.includes('backup.entryShort'), '页头有备份入口')
  assert.ok(text.includes('transfer.dialogTitle') === false, '不该再有一个把两件事并在一起的弹窗')
  // 四件事的名字还在字典里：说明页「哪里做什么」那一节与按钮上的字共用同一份。
  const { zh: zhDict, en: enDict } = mount().dictionaries[0].dicts
  for (const key of ['page.tab.manage', 'page.tab.transfer', 'page.tab.sync', 'page.tab.backup', 'page.tab.help']) {
    assert.ok(!Object.hasOwn(zhDict, key) && !Object.hasOwn(enDict, key), `${key} 该删掉：页签没有了`)
  }
  // 导出与导入是两处入口，所以「哪里做什么」那一节给它们各一个词条（原来是一个 `place.transfer`）。
  for (const key of ['place.sessions', 'place.export', 'place.import', 'place.sync', 'place.backup']) {
    assert.ok(Object.hasOwn(zhDict, key) && Object.hasOwn(enDict, key), `${key} 要两份字典都有`)
  }
  assert.ok(text.includes('page.title'), '页面标题走同一份字典')
})

test('客户端产物：页头那枚同步状态说"多久以前、成没成"', { skip }, () => {
  // 同步是这一页唯一不点也会自己跑的事：状态只说本地知道的事实——这一进程里刚跑完、或者磁盘上记着
  // 上一次的结论。它**不联网**，所以"待拉几条"不在这枚按钮上。
  const metaOf = (lastRun) => ({
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    sync: { url: 'https://dav.example/dsh', machineId: 'robot-a', mappings: 0, lastRun },
  })
  const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()

  const ok = mount({ meta: metaOf({ at: hoursAgo(3), ok: true, pulled: 2, pushed: 1 }) })
  const okText = strings(ok.registrations[0].component(ok.registrations[0].registration.inject()))
  assert.ok(okText.some((item) => String(item).startsWith('sync.chip.at')), '成功那一趟说的是"同步 · 多久以前"')
  assert.ok(okText.some((item) => String(item).includes('time.hours')), '三小时前按小时说')

  const failed = mount({ meta: metaOf({ at: hoursAgo(3), ok: false, pulled: 0, pushed: 0, error: '401' }) })
  const failedText = strings(failed.registrations[0].component(failed.registrations[0].registration.inject()))
  assert.ok(failedText.some((item) => String(item).startsWith('sync.chip.failedAt')), '失败那趟要明说失败')

  // 从没同步过：退到"配没配"那一句，不编一个时间出来。
  const never = mount({ meta: metaOf(undefined) })
  const neverText = strings(never.registrations[0].component(never.registrations[0].registration.inject()))
  assert.equal(neverText.some((item) => String(item).includes('sync.chip.at')), false, '没有记录就不说时间')
})

test('客户端产物：同步应用之后不回面板，换成结果页（一句结论、没做到的清单、撤销、完成）', { skip }, async () => {
  /*
   * 这条照着用户的动作走一遍：计划那一段按「确认同步」→ 宿主推一条进度、再推收尾 → 界面换成结果页。
   * 为什么不能像别的用例那样把结果"种"进状态里：这一趟的结论在 `logic/syncJob.ts` 的模块级 store 里
   * （跑到哪、完了没有都得等事件流），冒烟测试的示例数据没有种它的口子；换成点击 + 假 `fetch` 才真的走那条线。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  // 收尾那条给一份完整结果，并且故意集齐"结果页要说的四件事"：搬了、覆盖了、跟着删了、还有没做到的。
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
    pulled: ['s-1'],
    replaced: ['s-2'],
    pushed: [{ id: 's-1', action: 'upload' }],
    bytesIn: 10,
    bytesOut: 20,
    deleted: { ids: ['s-3'], bytes: 5 },
    registryWritten: false,
    indexWritten: true,
    problems: ['s-4：远端那份读不出来'],
    takesEffect: 'restart-required',
  }
  const pending = []
  let ended = 0
  const mounted = mount({
    state,
    panel: 'sync',
    // 弹窗种成"计划"那一段（`busy='plan'`）：那一截底栏里才是「确认同步」。
    nulls: [null, null, 'plan'],
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream; charset=utf-8' },
      body: { getReader: () => ({ read: () => new Promise((resolve) => pending.push(resolve)) }) },
      text: async () => '',
    }),
  })
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  /**
   * 重新画**同步那一面**（不是整页）。
   *
   * 为什么要单独挑出这一面：假钩子不改状态，整页重画时"开的是哪一面"会退回默认的列表（那一个
   * `useState('none')` 的种子只在第一次渲染时生效），同步那一面就不在树上了。这一面自己的状态位
   * 同样只剩初始值——可结果页根本不靠它们：`syncStage()` 看的是模块级的 `syncJob`（跑没跑、完了没有），
   * 所以这里刚好顺带钉住"跑完就摆结果段，不看这一页手上还记着什么"。
   */
  const renderPage = () => {
    const start = mounted.recorded.length
    const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    return { text, el: mounted.recorded.slice(start) }
  }
  const renderPanel = () => {
    const start = mounted.recorded.length
    const panel = mounted.recorded.find((node) => isComponentType(node.type) && typeNameOf(node.type) === 'SyncPanel')
    const text = strings(renderType(panel.type, panel.props))
    return { text, el: mounted.recorded.slice(start) }
  }
  const push = (chunk) => pending.shift()({ done: false, value: new TextEncoder().encode(chunk) })
  const end = () => {
    ended += 1
    pending.shift()({ done: true })
  }

  const planned = renderPage()
  assert.equal(dialogsOf(planned.el)[0].props['aria-label'], 'sync.dialogTitle', '先是计划那一段')
  primaryOf(planned.el).props.onClick()
  await flush()

  // 跑着：标题「正在同步」，正文是进度块。
  push('data: {"type":"progress","progress":{"phase":"push","total":2,"done":0,"id":"s-1","label":"一"}}\n\n')
  await flush()
  const running = renderPanel()
  assert.equal(dialogsOf(running.el)[0].props['aria-label'], 'sync.running', '跑着时标题是「正在同步」')
  assert.ok(running.text.includes('progress.push:{"current":1,"total":2}'), '进度块画出宿主报的那一条')

  // 跑完：同一扇窗换成结果页。
  push(`data: {"type":"result","result":${JSON.stringify(result)}}\n\n`)
  await flush()
  end()
  await flush()
  const done = renderPanel()
  assert.equal(dialogsOf(done.el)[0].props['aria-label'], 'sync.done.title', '标题换成「同步完成」')
  assert.ok(
    done.text.some((item) => String(item).includes('sync.applied:{"pulled":1,"pushed":1}')),
    '一句结论：拉了几条、推了几条',
  )
  assert.ok(
    done.text.some((item) => String(item).includes('sync.appliedReplaced:{"count":1}')),
    '覆盖本机那份折进"另有：…"那一句',
  )
  assert.ok(done.text.includes('sync.leftovers.title:{"count":1}'), '没做到的逐条列出来（与「上次同步」那张同一个抬头）')
  assert.ok(done.text.includes('s-4：远端那份读不出来'), '原话照搬，不吞掉是哪一条')
  assert.ok(done.text.includes('effect.restart'), '要重启才生效时在结果页上说')
  assert.equal(primaryOf(done.el).props.children, 'run.finish', '底栏只剩「完成」')
  assert.equal(cancelOf(done.el), undefined, '结果页上没有第二枚按钮')
  // 结论只说这一处：原先面板顶上还有一条绿色横幅（带一枚「知道了」），和结果页说的是同一件事。
  assert.equal(done.text.includes('error.dismiss'), false, '面板顶上不再摆那条绿色提示（没有「知道了」）')

  // 「撤销」：先收掉结果页，再开「备份与回滚」（两扇窗不叠）。
  const undo = done.el.find((node) => node.type === 'button' && node.props?.children === 'undo.action')
  assert.ok(undo !== undefined, '覆盖过本机内容，就给「撤销」')
  undo.props.onClick()
  const setValues = mounted.sets.map((entry) => entry.value)
  assert.ok(setValues.includes('backup'), '点它打开的是「备份与回滚」')
  assert.ok(ended >= 1, '事件流读到收尾才停（不是读一块就收手）')
})

test('客户端产物：提示行只说结果，不再挂「撤销」（撤销在结果窗里）', { skip }, () => {
  // 旧做法：删除 / 迁移之后，页面那条提示行里挂一枚「撤销」，点它开备份与回滚。
  // 现在结论、没做到的清单与那枚「撤销」都在状态窗的结果页上（见 RunDialog.tsx 与 logic/runJob.ts），
  // 提示行只管"按下去就做完"的动作（归档、导出）——同一个动作的后悔面只在一处，用户不用猜哪枚才算数。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const mounted = mount({ state, panel: 'manage', nulls: manageNulls({ notice: '已归档 2 条会话' }) })
  const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  assert.ok(text.includes('已归档 2 条会话'), '提示那一句还在（它是"刚做完什么"）')
  const labels = mounted.recorded.filter((node) => node.type === 'button').map((node) => node.props?.children)
  assert.equal(labels.includes('undo.action'), false, '提示行里不再有「撤销」：那枚跟着结果页走')
})

test('客户端产物：点哪个入口就开哪一面，列表一直挂在后面', { skip }, () => {
  // 同步与备份是 1080 宽的弹窗（`.dsm-workDialog`），导入是 640 的窄弹窗（它只有两个字段，没有清单要摆）。
  // 列表**不卸载**——勾选与滚动位置要跟着留下来；这里的示例数据不往下渲染它（见 loadBundle 里那条说明），
  // 但元素还在。
  for (const [surface, title, wide] of [
    ['import', 'import.dialogTitle', false],
    // 同步那一面从头到尾 1080（计划段那三张表要这个宽度，面板段与结果段跟着它，不在中途忽宽忽窄）。
    ['sync', 'sync.title', true],
    ['backup', 'backup.title', true],
  ]) {
    const { registrations, recorded } = mount({ panel: surface })
    strings(registrations[0].component(registrations[0].registration.inject()))
    const dialogs = dialogsOf(recorded)
    assert.equal(dialogs.length, 1, `${surface}：开一个弹窗`)
    assert.equal(dialogs[0].props['aria-label'], title, `${surface}：标题说的是那件事`)
    assert.equal(
      String(dialogs[0].props.className).includes('dsm-workDialog'),
      wide,
      `${surface}：宽度落在${wide ? '宽弹窗' : '窄弹窗'}那一档`,
    )
    assert.ok(
      recorded.some((node) => isComponentType(node.type) && typeNameOf(node.type) === 'ManagePanel'),
      `${surface}：列表还在页面上（只是没有跟着弹窗一起重画）`,
    )
  }
})

test('客户端产物：备份清单只在「恢复」那一面里，动作页上没有它', { skip }, () => {
  // 这张清单里躺的不只是迁移留下的备份：删除与同步覆盖本机那份也各留一份（`kind` 三种）。它原先挂在
  // 「迁移」卡片下面时，界面得在三处替它引路（删除成功的横幅、同步的结果与进度说明、说明页的 FAQ）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const pageText = (panel) => {
    const mounted = mount({ state, panel })
    return strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  }
  const sessions = pageText('manage')
  const backup = pageText('backup')
  for (const key of ['backup.title', 'backup.hint', 'backup.empty']) {
    assert.ok(!sessions.includes(key), `列表上没有备份清单的那部分（${key}）`)
    assert.ok(backup.includes(key), `「恢复」那一面里要有清单的那部分（${key}）`)
  }
  // 列表与同步那几处的成功文案都指向「恢复」，不再指向「迁移」页的某张卡、也不再指向一个
  // 已经不存在的「备份」页：那句话只在弹窗或流式进度里出现，渲染路径上取不到，所以按字典的值核。
  const { zh } = mount().dictionaries[0].dicts
  // 入口这一面叫「恢复」，不叫「备份」：那一面是"把动过的东西还原回去"那扇门，写「备份」读起来像
  // "要备份了"。这条钉的是**产品用语**（不是译文对不对），所以只能核字典里那个值。
  assert.equal(zh['backup.entryShort'], '恢复', '页头入口叫「恢复」')
  assert.equal(zh['backup.title'], '恢复', '那一面的标题也叫「恢复」')
  for (const key of ['manage.delete.backupTo', 'sync.progress.note', 'sync.appliedRestoreHint', 'help.faq.backupA']) {
    assert.ok(zh[key].includes('「恢复」'), `${key} 要把人指到「恢复」`)
    assert.ok(!zh[key].includes('迁移」页'), `${key} 不该再指「迁移」页`)
    assert.ok(!zh[key].includes('「备份」页'), `${key} 不该再指已经不存在的「备份」页`)
  }
  assert.ok(
    zh['sync.progress.note'].includes('「恢复」'),
    '同步的进度说明里那句"去哪恢复"要指到「恢复」',
  )
})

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

test('客户端产物：卡片级的主动作长在卡片底部的动作行里，不长在卡头', { skip }, () => {
  // 同一页上几张卡片的形状不同（列表 / 字段），主动作的位置是同一条规矩：头部只放不动数据的工具
  // （刷新、全选 / 清空、收起 / 展开），会写入磁盘的那枚在卡片底部的动作行里。判据见
  // .agents/notes/implemented/architecture/2026-10-07-card-actions-live-in-a-footer-row.md。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 1, files: [] }],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  // 「会话」页那一行放的是归档 / 取消归档 / 重新生成名称 / 迁移 / 导出所选 / 删除，六枚都没有
  // `dsm-primary`（删除是破坏性动作、靠 spacer 顶到右端）；导入那面一枚「导入」、同步那面一枚「同步」
  // （那张设置表单自己的「保存」只在宿主有设置接入点时才画，归表单那条用例钉）。
  const expected = {
    manage: ['root'],
    import: ['root', 'dialogFooter'],
    // 同步那一面自己就是弹窗（计划与应用都并进去了），主动作与导入一样在底栏。
    sync: ['root', 'dialogFooter'],
  }
  for (const [panel, places] of Object.entries(expected)) {
    const mounted = mount({ state, panel })
    const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    assert.deepEqual(primaryPlacements(tree), places, `${panel} 页的主动作位置`)
  }
})

test('客户端产物：表单和操作行的官方按钮带底色或边框', { skip }, () => {
  // 现象：动作行与卡头 / 工具行里并排的按钮全走官方 `Button` 的**缺省**变体 `ghost`——无边框无底色，
  // 真实 dev GUI 里量到 `border-width: 0px`，鼠标放上去才认得出来是按钮（禁用态还叠加 `opacity: 0.4`，
  // 更像一段灰字）；旁边内建设置页那枚只读的「打开配置文件」反倒是带边框的 `outline`（量到
  // `border: rgba(0, 0, 0, 0.12) 1px`）。
  //
  // 主动作使用 primary，其余动作按钮使用 outline。项目列表开关的外观另由项目栏用例检查。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 1, files: [] }],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  for (const panel of ['manage', 'import', 'sync', 'backup']) {
    const mounted = mount({ state, panel })
    const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    const all = variantsOf(tree, 'any')
    assert.ok(all.length > 0, `${panel} 页应当有官方 Button`)
    assert.ok(
      all.every((variant) => variant !== 'ghost'),
      `${panel} 页还有裸着的按钮（缺省 ghost）：${all.join(', ')}`,
    )
  }
  const mounted = mount({ state, panel: 'manage' })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  assert.ok(variantsOf(tree, 'bulkActions').length > 0, '会话列表底部有批量操作按钮')
})

test('客户端产物：页头直接显示同步、导入、备份、刷新、设置和说明', { skip }, () => {
  // 这一页从侧栏进来，占的是整块主栏，不是设置弹窗里的一格。所以页头不再是「标题一行 + 说明一行」，
  // 而是一条工具条：标题、页内分页、刷新与「插件设置」都排在同一行；库路径与条数挪到底部状态栏。
  // 结构层面的差别得在产物里钉住，不然改样式时很容易又退回两行。
  const { registrations } = mount()
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  const tree = elements(component(inject()))

  const heading = tree.find((node) => node.props?.className === 'dsm-title')
  assert.equal(heading?.type, 'h2', '页面标题必须是 h2（内建页就是 h2）')
  assert.ok(strings(heading).includes('page.title'), '标题文案走字典')

  const head = tree.find((node) => node.props?.className === 'dsm-head')
  assert.equal(head?.type, 'header', '页头是 header')
  const headKids = Array.isArray(head?.props?.children) ? head.props.children : [head?.props?.children]
  assert.ok(headKids.includes(heading), '标题是页头的直接子节点')
  // 页头里两枚页面级动作：「刷新」重读整页状态、「插件设置」跳插件页。两者都不属于任何一面。
  const headButtons = elementsOf(head).filter((node) => node.type === 'button')
  // 页签的位置换成了那枚同步状态：它是官方 Button（带一枚 StateDot），点开才是同步那一面。
  const chip = headButtons.find((node) => String(node.props?.className ?? '').includes('dsm-headChip'))
  assert.ok(chip, '页头有同步状态（标题右边那枚）')
  assert.equal(chip.props['aria-haspopup'], 'dialog', '它开的是一个弹窗')
  assert.equal(chip.props.children[0]?.props?.className, 'dsm-dotSlot', '状态点不占官方按钮的前置图标位')
  assert.ok(
    headButtons.some((node) => node.props?.['aria-label'] === 'sync.settings.action'),
    '页头有「插件设置」',
  )
  assert.ok(
    strings(head).some((text) => text.includes('page.refresh')),
    '页头有「刷新」',
  )
  // 说明从页头那枚「?」进：不再是第五枚页签，但入口与无障碍名字要在。
  const helpButton = headButtons.find((node) => node.props?.['aria-label'] === 'page.help.open')
  assert.ok(helpButton, '页头有说明入口')
  assert.equal(helpButton.props['aria-haspopup'], 'dialog', '它开的是一个弹窗')
  // 「刷新」压在**最右**：别的几枚各自开一面，它不打开任何东西、只把当前这一页重读一遍，放在末位
  // 与那些「门」分开。判据看页头里最后一枚按钮是谁，不看中间顺序——那几枚以后怎么排不关它的事。
  assert.equal(
    headButtons.at(-1)?.props?.['aria-label'],
    'page.refresh',
    '「刷新」是页头最后一枚按钮',
  )

  // 入口叫「恢复」：这一面是"把动过的东西还原回去"那扇门，写「备份」读起来像要备份了。
  const backupButton = headButtons.find((node) => node.props?.['aria-label'] === 'backup.entryShort')
  assert.ok(backupButton, '页头有「恢复」入口')
  // 份数不上按钮：按钮的文案就是那一枚键，不带任何参数。份数只在悬浮提示里说。
  assert.ok(
    headButtons.every((node) => !String(node.props?.children ?? '').includes('"count"')),
    '入口上不带份数',
  )
  assert.equal(headButtons.find((node) => node.props?.['aria-label'] === 'import.entry')?.props['data-variant'], 'primary')
  assert.equal(headButtons.length, 6)
  assert.ok(headButtons.every((node) => node.props['aria-label'] && elementsOf(node).some(
    (child) => child.props?.className === 'dsm-headIcon' && child.props['aria-hidden'] === 'true',
  )), '六个图标按钮都有可朗读的名字，装饰图标不重复朗读')
  assert.ok(headButtons.every((node) => node.props.popoverTarget === undefined), '页头操作可以直接点击')

  // 说明行不在了：库在哪、多少条收进底部状态栏，纵向空间留给列表。
  assert.equal(tree.some((node) => node.props?.className === 'dsm-intro'), false, '旧的说明行不该再出现')
  const status = tree.find((node) => node.props?.className === 'dsm-statusBar')
  assert.equal(status?.type, 'footer', '状态栏是页脚')
  assert.ok(
    strings(status).some((text) => text.includes('page.library')),
    '状态栏里带着会话库信息（路径与条数）',
  )
  const root = tree.find((node) => String(node.props?.className).includes('dsm-root'))
  const rootKids = Array.isArray(root?.props?.children) ? root.props.children : [root?.props?.children]
  assert.equal(rootKids.at(-1), status, '状态栏是这一页的最后一个直接子节点（不随分页切换消失）')
})

test('客户端产物：清单还没到时，底部状态栏说库在哪与「读取中…」，不说 0 条', { skip }, () => {
  /**
   * 渲染一整页（`strings` 会走进函数组件，包括分页那个 Fragment），并返回状态栏里那段文字。
   *
   * 走 `strings` 而不是 `elements`：分页本体包在 Fragment 里，`elements` 不下穿 Fragment。
   */
  const libOf = (mounted) => {
    strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    return strings(mounted.recorded.find((node) => node.props?.className === 'dsm-statusLib'))
  }

  // 只给 `/meta`：它就是"先回来的那一份"（不扫库），`/state` 还在扫，state 保持 null。
  const meta = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    archiveAvailable: true,
  }
  const withMeta = mount({ meta })
  const line = libOf(withMeta)
  assert.ok(line.includes('page.library'), '状态栏还是"会话库：…"这一句')
  assert.ok(
    line.some((text) => text.includes('/home/u/.dsh/sessions')),
    '库的位置来自 /meta，不必等扫完整库',
  )
  assert.ok(line.some((text) => text.includes('loading')), '条数那一段说"读取中…"')
  assert.ok(
    !line.some((text) => text.includes('page.count.sessions')),
    '"还不知道"不能画成"0 个会话"：条数是结论，不是默认值',
  )
  // 列表那一格同理：清单没到说"读取中…"，不说"这个会话库里还没有会话"（默认页就是「会话」）
  const empties = withMeta.recorded.filter((node) => String(node.props?.className) === 'dsm-empty')
  assert.deepEqual(strings(empties[0]), ['loading'], '空列表那一格说"读取中…"')
  // 左栏同样不能把"还没读到"画成"0 个项目"：那一刻一个项目行、一枚筛选芯片都不该有
  const tree = withMeta.recorded.find((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-tree'))
  assert.ok(strings(tree).includes('loading'), '项目栏在清单没到时说"读取中…"')
  assert.equal(strings(tree).includes('list.project.all'), false, '不画"全部项目 0"')
  assert.equal(
    withMeta.recorded.filter((node) => String(node.props?.className) === 'dsm-filterTrigger').length,
    0,
    '筛选芯片也不画（每类都是 0 会读成"这个库没有会话"）',
  )

  // 两份都还没到（首帧）：整行只有一句"读取中…"，不是"会话库： · 0 个会话 · 0 个工作区"
  const bare = libOf(mount())
  assert.ok(bare.includes('loading'), '位置也还不知道时，整行说"读取中…"')
  assert.ok(!bare.some((text) => text.includes('page.count')), '首帧一个数字都不报')
})

test('客户端产物：能力位按 /meta 或 /state 说的来，两份都没到时不先报结论', { skip }, () => {
  const read = (mounted) => strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  const base = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }

  // `/meta` 说这个宿主有归档能力：清单还在读，但"这个宿主没有 workspaceRegistry"绝不能先出现
  const withArchive = read(mount({ meta: { ...base, archiveAvailable: true } }))
  assert.ok(!withArchive.includes('manage.archive.unavailable'), '宿主有这个能力（/meta 说的），不能先报"没有"')

  // 两份都还没到：那一刻的真相是"还不知道"，一句结论都不下
  const bare = read(mount())
  assert.ok(!bare.includes('manage.archive.unavailable'), '能力位还不知道时不说结论')
  assert.ok(!bare.includes('list.empty'), '清单没到不能说"这个会话库里还没有会话"')
  const bareSync = read(mount({ panel: 'sync' }))
  assert.ok(!bareSync.includes('sync.offHint'), '同步配置没读到不能说"这台机器没配同步"')
  assert.ok(bareSync.includes('loading'), '那一刻说的是"读取中…"')

  // 读到了、宿主确实没有 / 确实没配：照旧把话说出来（不是一律不说）
  assert.ok(
    read(mount({ state: { ...base, archiveAvailable: false } })).includes('manage.archive.unavailable'),
    '读到了确实没有归档能力，就要说明并禁用那两个按钮',
  )
  assert.ok(read(mount({ panel: 'sync', state: base })).includes('sync.offHint'), '读到了确实没配同步，就要说明')
})

test('客户端产物：底部状态栏那枚版本徽标说得出这是哪个构建', { skip }, () => {
  // 徽标是「这一页是哪个构建」的自述：版本号永远在，直接从 git build 的产物再多一个短 commit
  // （发布构建只有版本号——标签与版本号本来就是同一件事）。三个常量由 `tsdown.config.ts` 的
  // `define` 在编译期写进产物，判据在 scripts/build-identity.ts；没注入的话源码里那三个标识符是
  // ReferenceError，页面当场崩成占位——所以这一条同时是"注入链真的通了"的证据。
  const identity = readBuildIdentity(root)
  const mounted = mount()
  const { registrations } = mounted
  const { component, registration } = registrations[0]
  const tree = elements(component(registration.inject()))

  const status = tree.find((node) => node.props?.className === 'dsm-statusBar')
  const badge = elementsOf(status).find((node) => node.props?.className === 'dsm-statusVersion')
  assert.equal(badge?.type, 'span', '徽标是状态栏里的一段文字')

  const label = String(badge?.props?.children ?? '')
  assert.ok(label.startsWith(`v${pkg.version}`), `徽标要报出版本号：${label}`)
  if (identity.dirty) {
    // 工作区脏时产物可能比源码新（刚 build 完又改了两行）也可能比源码旧（改完还没 build），
    // 这时只核形状；干净的检出上必须逐字对上这个构建。
    assert.match(label, /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?: · [0-9a-f]{7,}(?:-dirty)?)?$/)
  } else {
    assert.equal(
      label,
      versionLabel(identity.version, identity.commit ?? '', identity.dirty),
      '徽标与当前检出的构建对不上——先 pnpm run build 再跑测试',
    )
  }

  // 悬浮提示说清是发布版还是直接 build 的（`v0.3.1` / 本地构建 git 3c9f1ab）：两个键都在字典里，
  // 由上面那条"页面问到的键不在字典里"的断言兜住；这里核的是**问的是哪一个**。
  const tip = String(hintOfClass(mounted.recorded, 'dsm-statusVersion') ?? '')
  const buildKey = 'page.version.tipBuild'
  assert.ok(
    tip.startsWith(identity.commit === undefined ? 'page.version.tip' : buildKey),
    `悬浮提示要按有没有 commit 选键：${tip}`,
  )
})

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

test('客户端产物：迁移并进了「会话」页——同一张列表，动作行上多一枚「迁移」', { skip }, () => {
  // 迁移原先单独占一个分页（"选一个源目录、再选目标"那套）。源改成**勾中的那些会话**之后，那一页剩下
  // 的只有一张与「会话」页逐字同形的列表 + 一枚按钮 + 一个弹窗，于是并进了这一页的动作行（见
  // ManagePanel.tsx 的模块说明）。
  //
  // 并进来之后**行不再有"迁移专用"的锁**：侧边栏看不见的那几类在这一页照样能勾（这一页正是用来收拾
  // 它们的：取消归档、删掉空白）；迁移那一侧靠"只把看得见的送进计划 + 弹窗里说清少带了哪几条"来兜。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    pickerKind: 'browse',
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 2048, files: [], ungrouped: false, version: 4 },
      { id: 's-2', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 1024, files: [], ungrouped: true, version: 3 },
      { id: 's-3', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 512, files: [], ungrouped: true, version: 4 },
      { id: 's-4', cwd: '/home/u/dev/beta', createdAt: 0, dir: '/home/u/dev/beta', bytes: 256, files: [], blank: true, ungrouped: false, hidden: 'blank', version: 4 },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  // 一次 `mount` 只够走**一遍**（假钩子不会自动重跑，状态种子喂给第一次下探），所以每种状态各 mount 一次。
  // 另外：走一遍树（`strings()`）才会把行 / 组头这些**共用组件**的元素记进 `recorded`（假 createElement 只
  // 记录调用方自己造的那些元素），所以同一个 `tree` 只走一遍——走两遍会把同一行记两次。
  const render = (extra = {}) => {
    const mounted = mount({ state, panel: 'manage', ...extra })
    return { mounted, tree: mounted.registrations[0].component(mounted.registrations[0].registration.inject()) }
  }
  /** 动作行上那几枚按钮（文案就是字典键）。 */
  const actionRow = (mounted) => {
    const controls = mounted.recorded.find((el) => String(el.props?.className).split(/\s+/).includes('dsm-bulkActions'))
    return elementsOf(controls).filter((el) => el.type === 'button')
  }

  const fresh = render()
  const text = strings(fresh.tree)
  assert.ok(text.includes('list.sort.title') && text.includes('manage.hint'), '会话页本体渲染出来了')
  assert.ok(text.includes('migrate.action'), '动作行上多了一枚「迁移」')

  // 平铺表格：组头不在了，每一行自己带「项目」那一格；表头三列可排。
  const heads = fresh.mounted.recorded.filter((el) => String(el.props?.className) === 'dsm-groupHead')
  assert.equal(heads.length, 0, '平铺之后没有组头')
  const rows = fresh.mounted.recorded.filter(
    (el) => typeof el.type === 'string' && String(el.props?.className).includes('dsm-rowManage'),
  )
  assert.equal(rows.length, 4, '四条会话都在列表里')
  assert.ok(text.includes('工作区甲'), '在册项目用工作区标题填「项目」那一格')
  // 表头：标题 / 项目 / 大小 / 时间；后三列各有自己的排序按钮（标题那一列也是按钮）
  const tableHead = fresh.mounted.recorded.find((el) => String(el.props?.className) === 'dsm-tableHead')
  assert.ok(tableHead, '平铺的表有一个表头')
  const sortButtons = elementsOf(tableHead).filter((el) =>
    String(el.props?.className ?? '').split(/\s+/).includes('dsm-sort'),
  )
  assert.equal(sortButtons.length, 3, '标题 / 大小 / 时间三列都能点着排')
  assert.ok(strings(tableHead).includes('list.project.column'), '表头里有一列叫「项目」')
  // 项目树：平铺之后整组处理走"在左栏选一个项目 → 全选"，它代替了组头
  const tree = fresh.mounted.recorded.find((el) => String(el.props?.className ?? '').split(/\s+/).includes('dsm-tree'))
  assert.ok(tree, '左边有项目栏')
  assert.ok(strings(tree).some((item) => item.includes('list.project.all')), '树上有「全部项目」')
  assert.ok(fresh.mounted.recorded.some((node) => node.props?.className === 'dsm-filterTrigger'), '会话列表提供类别筛选')

  // 标签与「会话」页同一套：没被认领的那几条挂「未分组」，空白那条挂它自己的标签
  assert.ok(text.includes('list.ungrouped'), '「未分组」是行上的标签（不是第二种来源）')
  assert.ok(rowParts(rows.find((row) => strings(row).includes('s-4'))).tags.includes('tag.blank'), '空白那条在行上标出来')
  // 每一行都标着这条会话的日志代次（`/state` 的 `version`）：v3 与 v4 各是各的标签，不能一律写死。
  const versionTagOf = (id) =>
    rowParts(rows.find((row) => strings(row).includes(id))).tags.find((tag) => String(tag).startsWith('tag.version'))
  assert.ok(versionTagOf('s-1') !== undefined, '每一行都有版本标签')
  assert.notEqual(versionTagOf('s-1'), versionTagOf('s-2'), 'v4 与 v3 两条的标签说的是各自的代次')
  // 这一页没有勾不动的行（锁只给子智能体，这一份里没有）：隐藏的那条也能勾——归档 / 删除要它，
  // 迁移那一侧不许它，靠"不进计划 + 弹窗里说明"表达。
  const labels = fresh.mounted.recorded.filter(
    (el) => String(el.props?.className).includes('dsm-rowManage'),
  )
  assert.equal(
    labels.filter((label) => elementsOf(label).find((el) => el.type === 'input')?.props?.disabled === true).length,
    0,
    '这一页没有勾不动的行',
  )

  // 动作行：归档 / 取消归档 / 重新生成名称 / 迁移 / 导出·导入 ┃ 删除；没有 `dsm-primary`（破坏性的
  // 删除靠 spacer 顶到右端，这一页的主动作是"一批会话做同一件事"，不是某一枚按钮）
  assert.deepEqual(primaryPlacements(fresh.tree), ['root'], '导入是页面级主动作')
  assert.deepEqual(
    actionRow(fresh.mounted).map((el) => strings(el)[0]),
    [
      'list.selection.archive',
      'manage.archive.action',
      'manage.archive.undo',
      'migrate.action',
      'export.action',
      'manage.retitle.action',
      'manage.delete.action',
    ],
    '动作行上六枚，迁移与导出排在破坏性的「删除」之前',
  )
  // 这一行上每一枚都要勾选：导出导的是勾中的那些，导入压根不在这条行上（它在状态栏，见入口那条用例）。
  for (const label of ['manage.archive.action', 'migrate.action', 'export.action', 'manage.delete.action']) {
    const button = actionRow(fresh.mounted).find((el) => strings(el)[0] === label)
    assert.equal(button.props.disabled, true, `一条都没勾时「${label}」是禁用的`)
  }

  // 勾上一条（种进第一个空数组状态＝勾选集）：按钮就能按了，那一行也画成勾上的
  const picked = render({ arrays: [['s-2']] })
  const pickedText = strings(picked.tree)
  const pickedAction = actionRow(picked.mounted).find((el) => strings(el)[0] === 'migrate.action')
  assert.equal(pickedAction.props.disabled, false, '勾了一条就能按「迁移」')
  assert.ok(pickedText.includes('list.selected:{"count":1}'), '卡头报出勾了几条')
  const pickedRow = picked.mounted.recorded
    .filter((el) => String(el.props?.className).includes('dsm-rowManage'))
    .find((label) => rowParts(label).label === 's-2')
  assert.equal(
    elementsOf(pickedRow).find((el) => el.type === 'input')?.props?.checked,
    true,
    '勾中的那一行是勾上的',
  )
})

test('客户端产物：导出导的就是列表里勾的那些，中间不再多一个"再勾一遍"', { skip }, () => {
  // 去页签的核心收益：勾中的那几条就是要带走的那几条。原来导出还有一个自己的清单（筛选条、分组、
  // 勾选框），用户得在弹窗里再勾一遍；现在那枚按钮读的就是列表这一个勾选集。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 100, files: [] },
      { id: 's-2', cwd: '/home/u/dev/beta', createdAt: 2, dir: '/home/u/dev/beta', bytes: 200, files: [] },
    ],
    workspaces: [],
  }
  const requests = []
  const mounted = mount({ state, panel: 'manage', arrays: [['s-1', 's-2']], fetch: (...args) => { requests.push(args) } })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)
  assert.ok(text.includes('list.selected:{"count":2}'), '列表自己报出勾了两条')
  const actionRow = mounted.recorded.find((el) => String(el.props?.className).split(/\s+/).includes('dsm-bulkActions'))
  const exportButton = elementsOf(actionRow).find((el) => el.type === 'button' && strings(el)[0] === 'export.action')
  assert.ok(exportButton !== undefined, '动作行上有「导出所选」')
  assert.equal(exportButton.props.disabled, false, '勾上就能按')
  assert.equal(exportButton.props['aria-haspopup'], 'dialog', '导出按钮打开确认窗口')
  mounted.sets.length = 0
  exportButton.props.onClick()
  assert.deepEqual([...mounted.sets[0].value], ['s-1', 's-2'], '保存当前勾选供确认')
  assert.equal(requests.length, 0, '打开确认窗口不发出导出请求')
})

test('客户端产物：「会话」页把侧边栏看不见的那三类标出来，并给出归档与删除入口', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [], ungrouped: false },
      // 子智能体会话在 /state 里带**三个**字段：origin 是 header 里的事实，hidden 是宿主先判的理由，
      // ungrouped 是"侧边栏会不会把它放进「未分组」"——子智能体嵌在父会话下面，答案是否。
      { id: 's-2', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 1024, files: [], origin: 'subagent', hidden: 'subagent', ungrouped: false },
      { id: 's-3', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 900, files: [], blank: true, hidden: 'blank', ungrouped: false },
      { id: 's-4', cwd: '/home/u/dev/beta', createdAt: 2, dir: '/home/u/dev/beta', bytes: 512, files: [], archived: true, hidden: 'archived', ungrouped: false },
      // 谁都没认领、又看得见的那条：侧边栏的「未分组」里就是它
      { id: 's-5', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 256, files: [], live: true, ungrouped: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  // 勾一条（假钩子给不出点击，只能把勾选集种进去）：否则"按钮是否禁用"永远撞在"一条都没勾"上
  const { registrations, recorded } = mount({ state, panel: 'manage', arrays: [['s-1']] })
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  const text = strings(component(inject()))

  assert.ok(text.includes('list.sort.title') && text.includes('manage.hint'), '列表本体就画在页面上（不再是"四个里选一个"）')
  // 三类隐藏理由各挂各的标签：**标签文字**是子节点，**为什么不显示**在悬浮提示里，两处都核。
  //
  // 识别方式：标签换成了官方 `Tag`，而它不收 `title`——悬浮提示挂在外面那一层 `<span title>` 上，
  // 里面包着官方 `Tag`。所以判据读 `recordedTagPairs()` 那一组三元组（提示在 span、文字与 tone 在 Tag）。
  // 判的东西没变：三类理由各挂一枚中性标签、提示里说清为什么不显示。
  const tagged = (key, tip) => {
    const pair = recordedTagPairs(recorded).find((item) => item.title === tip && item.text === key)
    assert.ok(pair, `缺少「${key}」这枚标签`)
    assert.equal(pair.tone, 'neutral', `「${key}」是中性事实，该用官方 Tag 的 neutral 档`)
  }
  tagged('tag.subagent', 'tag.subagentTip')
  tagged('tag.blank', 'tag.blankTip')
  tagged('tag.archived', 'tag.archivedTip')
  tagged('tag.live', 'tag.liveTip')
  // 平铺之后归属进了一枚自己的格子（组头没了）：在册项目写工作区标题，没登记的写路径。
  const heads = recorded.filter((node) => String(node.props?.className) === 'dsm-groupHead')
  assert.equal(heads.length, 0, '平铺之后没有组头')
  assert.ok(text.includes('工作区甲'), '在册项目的那一格写工作区标题')
  assert.ok(text.includes('/home/u/dev/beta'), '没登记的项目写着路径')
  const manageRows = recorded.filter(
    (node) => String(node.props?.className).includes('dsm-rowManage'),
  )
  // 七个格子：勾选框 / 标记 / 折叠标记 / 标题 / 项目 / 字节 / 时间。
  // 数的是**元素**：JSX 里条件为假时会留一个 false 在 children 里。
  const cells = (Array.isArray(manageRows[0].props.children) ? manageRows[0].props.children : []).filter(
    (child) => child !== null && typeof child === 'object',
  )
  assert.equal(
    cells.length,
    7,
    '行里七个格子（勾选框 / 标记 / 折叠标记 / 标题 / 项目 / 字节 / 时间）：折叠标记那一列留着，父行与普通行的标题才落在同一个左缘上',
  )
  // 子智能体**不是**「未分组」：它确实没在册，但侧边栏把它嵌在父会话下面，从来不放进那一组。
  // 这条以前是反的（判据只看"有没有认领"），所以两行都钉住。
  assert.deepEqual(
    rowParts(manageRows.find((row) => strings(row).includes('s-2'))).tags,
    ['tag.subagent'],
    '子智能体只挂「子智能体」——它不在侧边栏的「未分组」那一组里',
  )
  assert.deepEqual(
    rowParts(manageRows.find((row) => strings(row).includes('s-5'))).tags,
    ['tag.live', 'list.ungrouped'],
    '真正落在侧边栏「未分组」里的那条才挂「未分组」',
  )
  // 归档与删除两组入口都在，且宿主给出归档能力时不显示那句"改不了"
  assert.ok(text.includes('manage.archive.action') && text.includes('manage.archive.undo'), '归档 / 取消归档入口在')
  const actionButton = (key) =>
    recorded.find((element) => element.type === 'button' && strings(element).includes(key))
  assert.equal(actionButton('manage.archive.action')?.props?.['disabled'], false, '宿主有归档能力时按钮可用')
  assert.ok(actionButton('manage.delete.action') !== undefined && text.includes('manage.delete.hint'), '删除入口与说明在')
  assert.ok(!text.includes('manage.archive.unavailable'), '宿主有归档能力时不该显示"改不了归档"那句')
})

test('客户端产物：每一枚官方 Tag 都挂上本页的布局挂钩类（dsm-tag）', { skip }, () => {
  // 为什么钉它：官方 `Tag` 的几何与配色归官方，但本页另有几条"这一页怎么摆它"的规格——窄列里
  // nowrap、组头里与名字同高、计划表里限宽截断、段头药丸不跟着加粗——那些选择器**全挂在 `.dsm-tag`
  // 上**（见 styles.ts 那段注释）。类名漏传时这些规格会**静默失效**：样式表里规则还在、
  // `test/plugin/styles.test.mjs` 照样绿，只是 DOM 里根本没有带这个类的元素。真实踩到过：换成官方 Tag 之后
  // 一处 className 都没传，五条布局规则一条都没生效，两处测试却全绿。
  //
  // 类名按那一枚标签有没有悬浮提示分两层挂（官方 `Tag` 不收 `title`）：
  //   - 有提示的那些挂在包着它的 `<span title className="dsm-tag">` 上；
  //   - 没提示的那些挂在官方 `Tag` 自己身上。
  // 这条判据就是"每枚 Tag 至少落进其中一种"，不看具体挂在哪一层。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [], ungrouped: false },
      { id: 's-2', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 1024, files: [], origin: 'subagent', hidden: 'subagent', ungrouped: false },
      { id: 's-3', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 900, files: [], blank: true, hidden: 'blank', ungrouped: false },
      { id: 's-4', cwd: '/home/u/dev/beta', createdAt: 2, dir: '/home/u/dev/beta', bytes: 512, files: [], archived: true, hidden: 'archived', ungrouped: false },
    ],
    // 平铺之后组头没有了，「未加入工作区」那枚标签跟着组头一起消失；剩下的三类标签都挂在行上。
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const { registrations, recorded } = mount({ state, panel: 'manage', arrays: [['s-1']] })
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  strings(component(inject())) // 走一遍才把各组件里的元素记进 recorded

  const classesOf = (node) => String(node.props?.className ?? '').split(/\s+/)
  // 被"带 dsm-tag 的 span"直接包着的那几枚 Tag
  const covered = new Set()
  for (const node of recorded) {
    if (node?.type !== 'span' || !classesOf(node).includes('dsm-tag')) continue
    const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]
    for (const child of children) {
      if (isComponentType(child?.type) && typeNameOf(child.type) === 'Tag') covered.add(child)
    }
  }
  const tags = recorded.filter((node) => isComponentType(node.type) && typeNameOf(node.type) === 'Tag')
  assert.ok(tags.length >= 3, `这一页该有多枚标签（子智能体 / 空白 / 已归档），只数到 ${tags.length} 枚`)
  const naked = tags.filter((tag) => !covered.has(tag) && !classesOf(tag).includes('dsm-tag'))
  assert.deepEqual(
    naked.length,
    0,
    `有 ${naked.length} 枚官方 Tag 没挂 dsm-tag（也没被带这个类的 span 包着）：那几条布局规格会静默失效`,
  )
})

test('客户端产物：「会话」页把子智能体折在父会话下面，父行带枚折叠标记（默认收起）', { skip }, () => {
  // 子智能体不该在列表里跟主会话平起平坐：它折在父会话下面，父行挂一枚"展开 N 条"的标记，默认收起。
  // 父会话在**别的项目**里时折不过去（父不在这份清单里），它自己当顶层，并挂一枚「父在别处」——
  // 它回答"删了这条会带走谁"，这条信息不能丢。分叉（`sessions.fork()`：有父指针、没有 origin）
  // 是自洽的普通会话，不挂标签也不挂备注。
  const sessions = [
    { id: 'p1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 100, files: [], archived: true },
    { id: 'c1', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 200, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 'p1' },
    { id: 'c2', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 300, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 'c1' },
    { id: 'lone', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 400, files: [] },
    { id: 'f1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 400, files: [], parentSession: 'p1' },
    // beta 项目里的子智能体：父会话在 alpha（父被单独迁走过一次就会长成这样）
    { id: 'x1', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 500, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 'p1' },
  ]
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions,
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: [] }],
  }
  const mounted = mount({ state, panel: 'manage' })
  const { component, registration } = mounted.registrations[0]
  const body = strings(component(registration.inject()))

  const rows = mounted.recorded
    .filter((node) => String(node.props?.className).includes('dsm-rowManage'))
    .map((row) => ({
      label: rowParts(row).label,
      tags: rowParts(row).tags,
      nest: (String(row.props.className).match(/dsm-rowNest(\d)/) ?? [])[1] ?? '0',
    }))

  // 默认按时间从新到旧：c1 / c2 折在 p1 下面收着，x1 的父不在这一份里，自己当顶层
  assert.deepEqual(rows, [
    { label: 'p1', tags: ['tag.archived'], nest: '0' },
    { label: 'lone', tags: [], nest: '0' },
    { label: 'f1', tags: [], nest: '0' },
    { label: 'x1', tags: ['tag.subagent', 'manage.tag.parentElsewhere'], nest: '0' },
  ])
  // 父行上那枚折叠标记：说得出有几条挂在它下面，且默认是收起的（子行不在树上）
  const parent = mounted.recorded.find(
    (node) => String(node.props?.className).includes('dsm-rowManage') && strings(node).includes('p1'),
  )
  const disclosure = elementsOf(parent).find(
    (node) => String(node.props?.className) === 'dsm-rowDisclosure',
  )
  assert.ok(disclosure !== undefined, 'p1 下面挂着两条子智能体，父行要有折叠标记')
  assert.equal(disclosure.props['aria-expanded'], false, '默认收起')
  // p1 的直接子只有 c1（c2 挂在 c1 下面，展开 c1 之后才轮到它）
  assert.equal(disclosure.props['aria-label'], 'list.expandSubagents:{"count":1}', '标记上写着展开几条')
  assert.ok(!strings(disclosure).includes('c1'), '收起的子行不在树上')
  // 卡头不为此多写一句：条数少一条就少一条，折起来的那几条挂在父行上，不靠一句说明去解释
  assert.ok(!body.includes('list.foldedSubagents'), '卡头不为折叠单独写说明')
  // 左栏的项目条数也按顶层会话数：alpha 里 c1 / c2 折在 p1 下面（3 行），beta 只有 x1（它的父在
  // 另一个项目，自己当顶层，算一条），「全部项目」是两张清单加起来的那 4 行。
  assert.deepEqual(
    mounted.recorded
      .filter((node) => String(node.props?.className) === 'dsm-treeCount')
      .map((node) => String(node.props.children)),
    ['4', '3', '1'],
    '项目树上的条数不含折起来的子智能体',
  )
  // 状态栏那句「N 个会话」同理：子智能体不能单独操作，不算进"库里有几条"
  const statusLine = mounted.recorded.find((node) => String(node.props?.className) === 'dsm-statusLib')
  assert.ok(
    strings(statusLine).some((text) => text.includes('page.count.sessions:{"count":4}')),
    '状态栏数的是顶层会话（p1 / lone / f1 / x1 四条），不是六条',
  )
  // 平铺之后没有组头
  assert.equal(
    mounted.recorded.filter((node) => String(node.props?.className) === 'dsm-groupHead').length,
    0,
    '会话页不再画组头',
  )
})

test('客户端产物：子智能体行的勾选框禁用（跟着父会话走），全选也只勾能单独勾的那些', { skip }, () => {
  // 能勾的集合必须与"单独操作不会被拒的集合"一致（宿主那几条路的判据见 family.ts 的 loneSubagents）：
  // 否则用户只能靠"点下去被拒"发现自己点错了。分叉与孤儿都能单独勾——分叉不是子智能体，孤儿没有可跟随的会话。
  const sessions = [
    { id: 'p1', title: '父会话', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 100, files: [] },
    { id: 'c1', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 200, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 'p1' },
    { id: 'f1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 300, files: [], parentSession: 'p1' },
    { id: 'o1', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 400, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 'gone' },
  ]
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions,
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: [] }],
  }
  const render = (mounted) => {
    const { component, registration } = mounted.registrations[0]
    return { recorded: mounted.recorded, text: strings(component(registration.inject())) }
  }

  // 空数组状态按调用顺序种：勾选集、筛选条、失败清单、「展开了哪几条父会话」。最后一格种上 p1，
  // c1 才会出现在树上（默认它折在父会话下面）。
  const first = render(mount({ state, panel: 'manage', arrays: [[], [], [], ['p1']] }))
  const rows = first.recorded.filter(
    (node) => String(node.props?.className).includes('dsm-rowManage'),
  )
  const inputOf = (label) => {
    const row = rows.find((node) => rowParts(node).label === label)
    assert.ok(row !== undefined, `${label} 这一行要在`)
    return elementsOf(row).find((element) => element.type === 'input')?.props ?? {}
  }
  assert.equal(inputOf('c1').disabled, true, '子智能体不能单独勾')
  assert.equal(inputOf('c1').title, 'list.lockedSubagentTip:{"name":"父会话"}', '提示里写明该勾哪一条')
  assert.notEqual(inputOf('父会话').disabled, true, '父会话能勾（它就是那个"上面那条"）')
  assert.notEqual(inputOf('f1').disabled, true, '分叉不是子智能体，照旧能单独勾')
  assert.notEqual(inputOf('o1').disabled, true, '孤儿没有可跟随的会话，照旧能单独勾')

  // 筛到只剩"不能单独勾"的那些：一个能勾的都没有，「全选」要真的禁用（把孤儿摘掉，它能单独勾）
  const lockedOnly = { ...state, sessions: sessions.filter((session) => session.id !== 'o1') }
  const second = render(mount({ state: lockedOnly, panel: 'manage', arrays: [[], ['subagent']] }))
  const selectAll = second.recorded.find(
    (element) => element.type === 'button' && strings(element).includes('list.selectAll'),
  )
  assert.equal(selectAll?.props?.['disabled'], true, '列出来的全是不能单独勾的子智能体时，「全选」禁用')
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

test('客户端产物：全选与取消全选在列表工具栏并排出现', { skip }, () => {
  // 现象（用户报的）：这一对原来在两个分页各写一遍，且传输页那枚会**变脸**（全勾上了才显示「清空」）。
  // 现在只剩这一张列表，判据见 .agents/notes/implemented/bug-fix/2026-10-08-one-pair-of-pick-tools.md。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-alpha', title: '甲', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 's-beta', title: '乙', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 200, files: [], ungrouped: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-alpha'] }],
  }
  /**
   * 渲染一页（一次 `mount` 只够走**一遍**：假钩子的状态种子喂给第一次下探，再走一遍就退回初始值了，
   * 所以"位置"与"文字"各 mount 一次）。
   */
  const render = (extra = {}) => {
    const mounted = mount({ state, panel: 'manage', ...extra })
    const { component, registration } = mounted.registrations[0]
    return { mounted, tree: component(registration.inject()) }
  }

  // ① 常驻的两枚，顺序固定（全选在前）：一条都没勾时只有「清空」禁用。
  assert.deepEqual(
    pickPlacements(render().tree),
    [
      { text: 'list.selectAll', where: 'cardHead', disabled: false },
      { text: 'list.clear', where: 'cardHead', disabled: true },
    ],
    '一对常驻的「全选 / 清空」，只有「清空」在没勾东西时禁用',
  )

  // ② 勾了几条：两枚都能点。
  assert.deepEqual(
    pickPlacements(render({ arrays: [['s-alpha']] }).tree).map((entry) => entry.disabled),
    [false, false],
    '勾了一部分时「全选」与「清空」同时可点',
  )

  // ③ 「全选」的作用面是**眼下列出来的那些**：筛到一行都不剩时它禁用（否则会悄悄选上屏幕上看不见的会话），
  // 而「清空」照旧可点——工具不随清单空掉而消失。
  assert.deepEqual(
    pickPlacements(render({ arrays: [['s-alpha'], ['blank']] }).tree),
    [
      { text: 'list.selectAll', where: 'cardHead', disabled: true },
      { text: 'list.clear', where: 'cardHead', disabled: false },
    ],
    '筛空之后「全选」禁用（作用面是列出来的那些），工具不消失',
  )

  // ④ 一枚变脸的按钮、几份各写一遍的文案都不该再回来。
  const { zh, en } = render().mounted.dictionaries[0].dicts
  for (const key of ['transfer.export.selectAll', 'migrate.scope.selectAll', 'migrate.scope.clear']) {
    assert.ok(!Object.hasOwn(zh, key) && !Object.hasOwn(en, key), `${key} 该删掉：同一件事只留一个词`)
  }

  // ⑤ 行勾选只反映勾了什么：种一条勾选，那一行就必须是勾上的。
  const pickedView = mount({ state, panel: 'manage', arrays: [['s-alpha']] })
  strings(pickedView.registrations[0].component(pickedView.registrations[0].registration.inject()))
  const pickedRows = pickedView.recorded.filter(
    (node) => String(node.props?.className).includes('dsm-rowManage'),
  )
  assert.equal(pickedRows.length, 2, '两条会话都画出来了')
  assert.deepEqual(
    pickedRows.map((row) => elementsOf(row).find((element) => element.type === 'input')?.props?.['checked']),
    [true, false],
    '勾中的那条是勾上的（勾选集是这一页唯一的判据）',
  )
})

test('客户端产物：长列表只创建首屏附近的行，全选仍包含整份筛选结果', { skip }, (t) => {
  const sessions = Array.from({ length: 1200 }, (_, index) => ({
    id: `s-${index}`, cwd: '/home/u/dev/alpha', createdAt: 1200 - index,
    dir: '/home/u/dev/alpha', bytes: 1, files: [], title: `会话 ${index + 1}`,
  }))
  const state = { sessionsRoot: '/home/u/.dsh/sessions', problems: [], sessions, workspaces: [] }
  const { registrations, recorded, sets } = mount({ state, panel: 'manage' })
  const { component, registration } = registrations[0]
  strings(component(registration.inject()))
  const rows = recorded.filter((node) => String(node.props?.className).includes('dsm-rowManage'))
  assert.ok(rows.length > 1 && rows.length < 60, `首屏只应创建少量行，实际创建了 ${rows.length} 行`)
  t.diagnostic(`${sessions.length} 条样例会话，初次创建 ${rows.length} 个行组件`)
  const listItems = recorded.filter((node) => node.props?.role === 'listitem')
  assert.equal(listItems[0]?.props?.['aria-posinset'], 1)
  assert.equal(listItems.at(-1)?.props?.['aria-posinset'], sessions.length)
  assert.ok(listItems.every((node) => node.props['aria-setsize'] === sessions.length))
  const selectAll = recorded.find((node) => node.type === 'button' && strings(node).includes('list.selectAll'))
  assert.equal(selectAll?.props?.disabled, false)
  selectAll.props.onClick()
  assert.deepEqual(Array.from(sets.at(-1)?.value ?? []), sessions.map(({ id }) => id))
})

test('客户端产物：「会话」页在宿主没有归档能力时禁用入口并说明原因', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: false,
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 1, files: [] }],
    workspaces: [],
  }
  // 勾上一条：这样"归档按钮禁用"就只可能来自宿主没有那个能力，而不是"一条都没勾"
  const { registrations, recorded } = mount({ state, panel: 'manage', arrays: [['s-1']] })
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  const text = strings(component(inject()))
  assert.ok(text.includes('manage.archive.unavailable'), '要说清为什么归档按钮不可用')

  const button = (key) =>
    recorded.find((element) => element.type === 'button' && strings(element).includes(key))
  assert.equal(button('manage.archive.action')?.props?.['disabled'], true, '没有归档能力时归档按钮要真的禁用')
  assert.equal(button('manage.archive.undo')?.props?.['disabled'], true, '取消归档同理')
  // 删除不依赖宿主的归档服务，所以入口照旧在（空选择下它也禁用，但那是另一条理由，界面上另有说明）
  assert.ok(button('manage.delete.action') !== undefined, '删除入口照旧在')
})

test('客户端产物：会话类别菜单反映选中态并筛掉不匹配的行', { skip }, () => {
  // 假钩子点不出 setState（见上面那个用例的注释），所以筛选条也靠"种"：第一个空数组是勾选集、
  // 第二个是筛选条（ManagePanel 里两个 useState([]) 的顺序），这里把它种成「空白」。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-owned', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 's-sub', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 200, files: [], origin: 'subagent', ungrouped: false },
      { id: 's-blank', cwd: '/home/u/dev/beta', createdAt: 3, dir: '/home/u/dev/beta', bytes: 300, files: [], blank: true, ungrouped: false },
      { id: 's-both', cwd: '/home/u/dev/beta', createdAt: 2, dir: '/home/u/dev/beta', bytes: 400, files: [], blank: true, archived: true, ungrouped: false },
      { id: 's-live', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 500, files: [], live: true, ungrouped: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-owned'] }],
  }
  const { registrations, recorded } = mount({ state, panel: 'manage', arrays: [[], ['blank']] })
  const { component } = registrations[0]
  const { inject } = registrations[0].registration
  const element = component(inject())
  const text = strings(element)

  const menu = recorded.find((node) => String(node.props?.className) === 'dsm-filterMenu')
  const optionRows = recorded.filter((node) => node.props?.className === 'dsm-filterOption')
  assert.equal(optionRows.length, 5)
  for (const row of optionRows) {
    assert.equal(hintAround(recorded, (child) => child === row), undefined, '类别选项不在页面主体弹出提示')
  }
  const options = elementsOf(menu).filter((node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.deepEqual(options.map((node) => node.props['aria-label']), [
    'tag.subagent',
    'tag.blank',
    'tag.archived',
    'list.ungrouped',
    'tag.live',
  ])
  // 每类各有多少条（对整个库数）：数字是 React 直接渲染的数字节点，strings() 只收字符串，所以单看这里
  const counts = recorded
    .filter((node) => String(node.props?.className) === 'dsm-filterCount')
    .map((node) => String(node.props.children))
  // 「未分组」只有 1 条（s-live）：s-sub（子智能体）与两条空白都不在侧边栏那一组里——这正是这次的改动
  assert.deepEqual(counts, ['1', '2', '1', '1', '1'], '子智能体 1 / 空白 2 / 已归档 1 / 未分组 1 / 活动中 1')
  assert.deepEqual(options.map((node) => node.props.checked), [false, true, false, false, false])
  const summary = recorded.find((node) => String(node.props?.className) === 'dsm-filterSummary')
  assert.deepEqual(strings(summary), ['list.filter.selected', 'tag.blank', 'list.filter.clear'])

  // 列表：只剩空白那两条（筛选＝任一命中），其余三类不在树上
  const rows = recorded.filter(
    (node) => String(node.props?.className).includes('dsm-rowManage'),
  )
  // 每行开头那串字现在是勾选框的无障碍名字（manage.rowPick），id 在 `.dsm-rowId` 那一格
  const listed = rows.map(
    (row) => elementsOf(row).find((node) => String(node.props?.className).includes('dsm-rowId'))?.props?.children,
  )
  assert.deepEqual(listed, ['s-blank', 's-both'])
  assert.ok(!text.includes('s-owned') && !text.includes('s-sub') && !text.includes('s-live'), '不匹配的行不在树上')
  // "空白 + 已归档"那条要挂两枚标签：只挂宿主先判的那一枚，筛选就没法自证了。
  // 它**不**挂「未分组」：侧边栏默认视图里压根不显示它，更不会把它放进「未分组」那一组。
  const both = rows.find((row) => strings(row).includes('s-both'))
  assert.deepEqual(rowParts(both).tags, ['tag.blank', 'tag.archived'], '既是空白又已归档的那条挂两枚，且都不是「未分组」')
  // 筛过之后头部报"显示了其中几条"，别让人以为库里的会话变少了
  // 分母是"顶层会话"：这里 5 条都算（s-sub 虽然是子智能体，但它没有父会话，谁也折不了，自己占一行）
  assert.ok(text.includes('list.shown:{"shown":2,"total":5}'), '筛过之后报出 显示 N / M 条（顶层会话）')

  assert.ok(strings(menu).includes('list.filter.hint'))
  // 搜索框本身：值的来源是筛选状态，占位符与无障碍名字走字典（它们是 props，strings() 看不见）。
  // 它现在在卡头（筛选芯片搬进左栏之后，卡头只留这一个列表工具）。
  const search = recorded.find((node) => String(node.props?.className) === 'dsm-search')
  assert.equal(search?.props?.type, 'search', '搜索框是 input[type=search]（自带清空按钮）')
  // 走的是官方 `Input`：`recorded` 里那个元素是组件本身（不是字符串 'input'），官方那层壳渲染出来的
  // 内部 input 带 data-primitive-input。裸 `<input className="dsm-search">` 会让这两个判据同时不成立。
  assert.equal(typeof search?.type, 'function', '搜索框走官方 Input，不是裸 input')
  assert.ok(
    recorded.some(
      (node) => node.props?.['data-primitive-input'] === 'true' && node.props?.className === 'dsm-search',
    ),
    '官方那层壳渲染出来的内部 input 还在（同一个类名，两处一个控件）',
  )
  assert.equal(search?.props?.placeholder, 'list.filter.search', '占位符说明它搜什么')
  assert.equal(search?.props?.['aria-label'], 'list.filter.search', '搜索框要有无障碍名字')
  const cardHead = recorded.find((node) => String(node.props?.className) === 'dsm-cardHead')
  const trigger = elementsOf(cardHead).find((node) => node.type === 'button' && node.props.className === 'dsm-filterTrigger')
  assert.deepEqual(strings(trigger), ['list.filter.active:{"count":1}'])
  assert.equal(trigger.props.popoverTarget, menu.props.id, '列表卡头的按钮打开对应的浮层')
  assert.ok(
    elementsOf(cardHead).some((node) => String(node.props?.className) === 'dsm-search'),
    '搜索框在卡头里',
  )
  // 卡头不再有项目选择器：项目与筛选都在左栏
  assert.equal(recorded.some((node) => String(node.props?.className ?? '').includes('dsm-projectValue')), false, '卡头没有项目选择器')
})

test('客户端产物：「会话」页一条都没筛出来时，那个吃满高度的列表框还在（表头不跟着消失）', { skip }, () => {
  // 主栏那一版列表吃满卡片剩下的高度、自己滚（styles.ts 的 .dsm-listFill）。筛空时如果把框换成一句
  // <p>，表头与那片区域就一起收掉了：表头是列的说明，不该因为"这一筛没命中"而消失。所以空态必须画在
  // 框**里面**。这里种一个库里没有的类别（示例数据里没有"活动中"的会话）来走到那个分支。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-owned', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 's-blank', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 200, files: [], blank: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-owned'] }],
  }
  const { registrations, recorded } = mount({ state, panel: 'manage', arrays: [[], ['live']] })
  const { component, registration } = registrations[0]
  const text = strings(component(registration.inject()))

  const lists = recorded.filter((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-list'))
  assert.equal(lists.length, 1, '列表框还在（高度固定的那个框）')
  const empties = recorded.filter((node) => String(node.props?.className) === 'dsm-empty')
  assert.equal(empties.length, 1, '空态的说明只有一条')
  assert.ok(strings(empties[0]).includes('list.noMatch'), '空态说的是"没有符合筛选条件的会话"')
  // 空态必须是框的子节点，不能是它的兄弟（换成兄弟就等于把框撤了）
  assert.ok(
    String(lists[0].props.className).includes('dsm-listFill'),
    '「会话」页那个框是吃满高度、自己滚的那一款（其余两页的列表照旧按内容长）',
  )
  // 空态是共用组件（sessionList.tsx 的 SessionListEmpty），所以要看的是**它渲染出来**的 .dsm-empty
   // 是不是落在这个框里面——函数组件得带着 props 调一次才看得见（同本文件其它遍历）。
  const walk = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, out)
      return out
    }
    if (node === null || typeof node !== 'object') return out
    if (isComponentType(node.type)) return walk(renderType(node.type, node.props), out)
    out.push(node)
    return walk(node.props?.children, out)
  }
  const inside = walk(lists[0].props.children)
  assert.ok(
    inside.some((node) => String(node.props?.className) === 'dsm-empty'),
    '空态画在列表框里面',
  )
  assert.ok(!text.includes('s-owned') && !text.includes('s-blank'), '没有匹配的行被列出来')
  assert.ok(text.includes('list.shown:{"shown":0,"total":2}'), '头部照样报 显示 0 / 2 条')
})

test('客户端产物：迁移弹窗——计划逐条列出会话，跟着父会话进来的那些挂「随父迁」', { skip }, () => {
  // 弹窗是点了「迁移」之后才在树上的，冒烟里走不到（假钩子给不出点击），所以把 `migratePending` 种进去
  // （`manageNulls({ migrate })`，顺序见 ManagePanel.tsx 的注释）。种错位置表现为"弹窗没渲染出来"，当场红。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    pickerKind: 'browse',
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 2048, files: [], ungrouped: false },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const previewOf = (cascaded, live = 0, stranded = 0, ok = true) => ({
    ok,
    problems: ok ? [] : ['every ticked session is live in the host (1) — restart DSH, then migrate them'],
    sessionIds: ['s-1'],
    to: '/home/u/dev/beta',
    sourceProjectDirs: ['/home/u/.dsh/sessions/alpha'],
    targetProjectDir: '/home/u/.dsh/sessions/beta',
    sessions: [
      // 点名的父会话 + 跟着走的子智能体：`via` 指回点名的那个祖先
      { id: 's-1', createdAt: 3, registered: true, alreadyAtTarget: false, sourceDir: '/a/s-1', targetDir: '/b/s-1', files: 1, bytes: 100 },
      { id: 's-9', createdAt: 2, registered: false, alreadyAtTarget: false, sourceDir: '/a/s-9', targetDir: '/b/s-9', files: 1, bytes: 100, via: { id: 's-1' } },
    ].slice(0, cascaded === 0 ? 1 : 2),
    cascaded,
    // 宿主持在内存里、这次不搬的那几条（宿主字段 `liveSkipped`）。
    liveSkipped: Array.from({ length: live }, (_, index) => ({ id: `s-live-${index}`, createdAt: 1 })),
    // 侧边栏不显示、这次也不搬的那几条（宿主字段 `strandedSources`）：它们让源工作区删不掉。
    strandedSources:
      stranded === 0
        ? []
        : [
            {
              workspaceId: 'w1',
              path: '/home/u/dev/alpha',
              title: '工作区甲',
              members: Array.from({ length: stranded }, (_, index) => ({ id: `s-hidden-${index}`, reason: 'blank' })),
            },
          ],
    files: 2,
    bytes: 200,
    artifacts: null,
    registryChange: null,
    summary: 'plan summary',
  })
  const outcomeOf = (cascaded, live = 0, stranded = 0, ok = true) => ({
    mode: 'plan',
    ok,
    preview: previewOf(cascaded, live, stranded, ok),
    applied: false,
    rewritten: 0,
    moved: 0,
    artifactsMoved: 0,
    verified: false,
    problems: [],
    summary: 'plan summary',
    takesEffect: 'restart-required',
  })
  /** 种一份计划进弹窗（`migratePending` 的位置由 `manageNulls` 给）。 */
  const withPlan = (cascaded, live = 0, stranded = 0, ok = true) => {
    const mounted = mount({
      state,
      panel: 'manage',
      strings: manageStrings({ to: '/home/u/dev/beta' }),
      nulls: manageNulls({ migrate: { response: outcomeOf(cascaded, live, stranded, ok), error: null } }),
    })
    const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    return { mounted, tree, text: strings(tree) }
  }

  const withFamily = withPlan(1)
  assert.ok(withFamily.text.includes('list.sort.title'), '「会话」页本体渲染出来了（弹窗开在它上面）')
  assert.ok(
    withFamily.text.some((item) => String(item) === 'migrate.family:{"count":1}'),
    '有一条子智能体跟着走时，弹窗里要说明它是跟着父会话进来的',
  )
  // 弹窗本体：标题、逐条清单（含"随父迁"那枚标签）、底部那对按钮
  const dialogs = withFamily.mounted.recorded.filter((node) => node.props?.role === 'dialog')
  assert.equal(dialogs.length, 1, '迁移页上只有一个弹窗')
  assert.equal(dialogs[0].props['aria-label'], 'migrate.dialogTitle', '标题说的是那个动作')
  const rows = withFamily.mounted.recorded.filter(
    (node) => typeof node.type === 'string' && String(node.props?.className).includes('dsm-rowPlan'),
  )
  assert.deepEqual(rows.map((row) => rowParts(row).label), ['s-1', 's-9'], '清单里逐条列出会搬走的会话')
  assert.deepEqual(rowParts(rows[0]).tags, [], '点名的那些没有出处标签')
  assert.deepEqual(rowParts(rows[1]).tags, ['migrate.via'], '级联进来的挂「随父迁」（不是「随父删」）')
  assert.equal(
    (String(rows[1].props.className).match(/dsm-rowNest(\d)/) ?? [])[1],
    '1',
    '级联进来的缩进一级（与上面那条父会话的关系一眼看得出）',
  )
  const footer = withFamily.mounted.recorded.find((node) => String(node.props?.className) === 'dsm-fakeDialogFooter')
  assert.deepEqual(
    // 底部那对按钮在 ConfirmDialog 里是一个 Fragment，得摊平了看（elementsOf 会下探 children）。
    elementsOf(footer)
      .filter((node) => node.type === 'button')
      .map((button) => strings(button)[0]),
    ['cancel', 'migrate.apply'],
    '底部是「取消 / 确认迁移」，确认那个是唯一的应用入口',
  )

  // 没有子智能体跟随时那句话不该出现（否则每次迁移都多一行噪音）
  const plain = withPlan(0)
  assert.ok(plain.text.some((item) => String(item).startsWith('migrate.summary')), '弹窗正文照旧渲染')
  assert.equal(plain.text.some((item) => String(item).startsWith('migrate.family')), false)
  // 宿主持在内存里那几条：不在下面的清单里，所以必须单独说明"这次没搬、重启后再迁一次"。
  assert.equal(plain.text.some((item) => String(item).startsWith('migrate.liveSkipped')), false, '没有少搬时不多话')
  const withLive = withPlan(0, 2)
  assert.ok(
    withLive.text.some((item) => String(item) === 'migrate.liveSkipped:{"count":2}'),
    '少搬了 2 条要说出来，否则"勾了 N 条、搬走 M 条"没人解释',
  )
  // 侧边栏不显示、这次也不搬的那几条：源工作区因此不会被删——不说的话用户看到的就是一块空工作区。
  assert.equal(
    plain.text.some((item) => String(item).startsWith('migrate.stranded')),
    false,
    '没有这类残留时不多话',
  )
  const withStranded = withPlan(0, 0, 2)
  assert.ok(
    withStranded.text.some((item) => String(item) === 'migrate.stranded:{"count":2,"reasons":"tag.blank 2"}'),
    '留下 2 条搬不走的要说出来，并说明源工作区因此不会被删',
  )
  assert.equal(
    withStranded.text.some((item) => String(item).startsWith('migrate.liveSkipped')),
    false,
    '这两类是两回事，别互相冒充（这一份里没有活会话）',
  )

  // 计划本身过不去（一条都搬不动）时不说"将迁移 N 条会话"：那句话是承诺，而确认按钮这时是禁用的。
  const blocked = withPlan(0, 1, 0, false)
  assert.ok(
    blocked.text.some((item) => String(item) === 'migrate.blocked'),
    '过不去的计划摆一句"这次不会搬任何会话"',
  )
  assert.equal(
    blocked.text.some((item) => String(item).startsWith('migrate.summary')),
    false,
    '不再说"将迁移 0 条"',
  )
  assert.ok(blocked.text.some((item) => String(item).startsWith('problems.title')), '问题清单照旧摆出来')
  assert.ok(
    blocked.mounted.recorded.some((node) => String(node.props?.className) === 'dsm-fakeDialogFooter'),
    '弹窗还开着（用户看得到问题）',
  )
})

test('客户端产物：勾中的会话都搬不走时，迁移弹窗不再停在「正在预览…」', { skip }, () => {
  // 侧边栏不显示的会话（已归档 / 空白 / 子智能体）不进迁移计划（见 ManagePanel 的 `migratable`）。
  // 勾中的只有这种时，`runPreview()` 在空集合上直接返回，一份计划都不会去取——弹窗原来会一直停在
  // 「正在预览…」，而那句话等的是一个永远不会发出的请求。这里种的就是那一刻：picked = 一条已归档，
  // `migratePending` 是"还没结果"（response 与 error 都是 null）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    pickerKind: 'browse',
    sessions: [
      {
        id: 's-h',
        cwd: '/home/u/dev/alpha',
        createdAt: 3,
        dir: '/home/u/dev/alpha',
        bytes: 2048,
        files: [],
        ungrouped: true,
        archived: true,
        hidden: 'archived',
      },
    ],
    workspaces: [],
  }
  const mounted = mount({
    state,
    panel: 'manage',
    arrays: [['s-h']],
    strings: manageStrings({ to: '/home/u/dev/beta' }),
    nulls: manageNulls({ migrate: { response: null, error: null } }),
  })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)

  assert.ok(text.includes('migrate.nothingVisible'), '要说清"这次没有可迁移的会话"，而不是干等着')
  assert.equal(text.includes('dialog.previewing'), false, '不该再摆一个永远等不到结果的「正在预览…」')

  const footer = mounted.recorded.find((node) => String(node.props?.className) === 'dsm-fakeDialogFooter')
  const apply = elementsOf(footer)
    .filter((node) => node.type === 'button')
    .find((button) => strings(button)[0] === 'migrate.apply')
  assert.equal(apply?.props?.disabled, true, '一条都搬不走时确认按钮是禁用的')
})

test('客户端产物：迁移的「要不要重启」——确认前先说一句，应用后只在需要重启时留一句', { skip }, () => {
  // 与同步页同一标准（见下面那条同步用例）：「需要重启」是坏消息，既不跟"复核通过"那条绿色结论共用
  // 一块底，也不在没事的时候说一句"无需重启"；而且要在按「确认迁移」**之前**说出来，事后才说等于没提醒
  // （预览那次的标准由宿主给，见 src/web.ts 与 test/plugin/web.test.ts）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    pickerKind: 'browse',
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 2048, files: [], ungrouped: false },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  /** 一份真的会改注册表的计划：新建目标工作区、把 s-1 从 w1 搬过去、w1 空掉之后删掉。 */
  const change = {
    targetId: 'w2',
    targetPath: '/home/u/dev/beta',
    targetTitle: '工作区乙',
    createdTarget: true,
    added: ['s-1'],
    adoptedFromUnowned: [],
    movedFrom: [{ workspaceId: 'w1', path: '/home/u/dev/alpha', sessionIds: ['s-1'] }],
    removedSources: [{ workspaceId: 'w1', path: '/home/u/dev/alpha' }],
    // 顺带摘掉的悬空登记（宿主本来就不认它们，见宿主 `RegistryChange.droppedStale`）。
    droppedStale: [],
    unchanged: false,
  }
  const previewOf = (registryChange) => ({
    ok: true,
    problems: [],
    sessionIds: ['s-1'],
    to: '/home/u/dev/beta',
    sourceProjectDirs: ['/home/u/.dsh/sessions/alpha'],
    targetProjectDir: '/home/u/.dsh/sessions/beta',
    sessions: [
      {
        id: 's-1',
        createdAt: 3,
        registered: true,
        alreadyAtTarget: false,
        sourceDir: '/a/s-1',
        targetDir: '/b/s-1',
        files: 1,
        bytes: 100,
      },
    ],
    cascaded: 0,
    liveSkipped: [],
    strandedSources: [],
    files: 1,
    bytes: 100,
    artifacts: null,
    registryChange,
    summary: 'plan summary',
  })
  /** 弹窗那一格由 `manageNulls({ migrate })` 种，顺序种错就表现为弹窗没渲染出来。 */
  const dialog = (registryChange, takesEffect) => {
    const mounted = mount({
      state,
      panel: 'manage',
      strings: manageStrings({ to: '/home/u/dev/beta' }),
      nulls: manageNulls({
        migrate: {
          response: {
            mode: 'plan',
            ok: true,
            preview: previewOf(registryChange),
            applied: false,
            rewritten: 0,
            moved: 0,
            artifactsMoved: 0,
            verified: false,
            problems: [],
            summary: 'plan summary',
            takesEffect,
          },
          error: null,
        },
      }),
    })
    const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    return { mounted, text: strings(tree) }
  }

  const warned = dialog(change, 'restart-required')
  assert.ok(warned.text.includes('effect.plannedRestart'), '真要改注册表、宿主又接不住时，确认之前就先说')
  assert.ok(
    warned.mounted.recorded.some(
      (node) => node.props?.children === 'effect.plannedRestart' && node.props?.className === 'dsm-warn',
    ),
    '这句是警告色',
  )
  assert.equal(
    dialog(change, 'immediate').text.includes('effect.plannedRestart'),
    false,
    '宿主自己接得住时不提前警告（只在坏消息时说话）',
  )
  assert.equal(
    dialog({ ...change, unchanged: true }, 'restart-required').text.includes('effect.plannedRestart'),
    false,
    '注册表本来就不用改时没有"生效"可谈，不摆这一句',
  )

  // 顺带摘掉的悬空登记也要在"注册表变更"那张清单里报出来：它同样是一次改动，不能只在摘要那句里提。
  assert.equal(dialog(change, 'immediate').text.includes('registry.stale'), false, '没摘任何登记时不多话')
  const withStale = dialog(
    {
      ...change,
      removedSources: [],
      droppedStale: [
        { workspaceId: 'w1', path: '/home/u/dev/alpha', sessionIds: ['s-ghost'] },
        { workspaceId: 'w3', path: '/home/u/dev/gamma', sessionIds: ['s-gone'] },
      ],
    },
    'immediate',
  )
  assert.ok(
    withStale.text.some((item) => String(item) === 'registry.stale:{"count":2}'),
    '摘掉 2 条悬空登记要在清单里说一句',
  )

  /*
   * 应用之后那一句（需要重启才生效）不在这条里：它跟着结果页走，见上面
   * 「迁移应用之后进度在状态窗里，跑完换成结果页」那条——那里点完「确认迁移」再看结果页。
   * 原先这里核的是页面上一份 `effect` 状态（复核通过 + 那句警告），那份状态已经没有了：结论、复核、
   * 「要不要重启」与「撤销」都在同一扇结果窗里说。
   */
})

test('客户端产物：会话类别菜单显示整库的类别数量', { skip }, () => {
  // 迁移那一页原来只给一个搜索框：它列的是"某个源目录下的候选"，隐藏会话不进候选、五类芯片永远是 0。
  // 源改成"勾中的那些会话"、列表就是整库之后，芯片没有理由少一格——并进会话页的今天，这条核的就是
  // 那一页的筛选条（芯片能筛、行的标签也照旧）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [
      { id: 'a-1', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 'a-2', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 200, files: [], origin: 'subagent', hidden: 'subagent' },
      { id: 'b-1', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 300, files: [], ungrouped: true },
    ],
    workspaces: [],
  }
  const { registrations, recorded } = mount({ state, panel: 'manage' })
  const { component, registration } = registrations[0]
  strings(component(registration.inject()))

  // 芯片就是「会话」页那五类（判据同一份 FILTER_KEYS）：五枚都在，且都带着条数那枚小字
  // 第一枚是「全部」（＝清空筛选），后面五枚才是类别：与「会话」页同一份 FILTER_KEYS
  const trigger = recorded.find((node) => node.type === 'button' && node.props.className === 'dsm-filterTrigger')
  assert.deepEqual(strings(trigger), ['list.filter.label'])
  assert.deepEqual(
    recorded.filter((node) => String(node.props?.className) === 'dsm-filterCount').map((node) => node.props.children),
    [1, 0, 0, 1, 0],
    '条数照实报（子智能体 1、未分组 1，其余 0）',
  )
  assert.ok(
    recorded.some((node) => String(node.props?.className) === 'dsm-search'),
    '搜索框也在（同一套筛选条）',
  )

  // 整库都列出来：侧边栏看不见的那条（子智能体）也在，只是勾不动（会话页那一款行，多一格归属）
  const rowEls = namedElements(recorded, 'SessionRow')
  assert.deepEqual(rowEls.map((node) => node.props.session.id), ['a-1', 'a-2', 'b-1'])
  assert.ok(
    rowEls.every((node) => node.props.variant === 'manage'),
    '三行都是会话页那一款（子智能体那行勾不动，但照样画出来）',
  )
  // 并进会话页之后，这一款行的锁只来自"父会话也在库里"（父子关系，见 sessionList.lockedParentOf）：这
  // 一份里的 a-2 是子智能体但没有父会话，所以它照样能勾——迁移那一侧靠 `hidden` 把它挡在计划外，不靠锁。
  assert.equal(
    rowEls.every((node) => node.props.locked === undefined),
    true,
    '这一份里没有该锁的行（锁按父子关系给，不按"侧边栏看不看得见"）',
  )
  assert.equal(rowEls[0].props.locked, undefined, '看得见的那行不锁')
})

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

test('客户端产物：迁移弹窗里的目标目录是那枚值控件，点开的是候选面板（没有原生下拉框了）', { skip }, () => {
  // 目标目录字段现在住在弹窗里（见 MigrationPanel.tsx 的说明），所以种进去的不只是字段面板，还有那份
  // 计划：那一格由 `migratePlanNulls()` 按「会话」页的状态顺序种。
  const mounted = mount({
    state: MIGRATE_FIELD_STATE,
    panel: 'manage',
    strings: manageStrings({ to: '/home/u/dev/alpha' }),
    nulls: migratePlanNulls({ field: 'to', mode: 'candidates' }),
  })
  const { component, registration } = mounted.registrations[0]
  strings(component(registration.inject()))

  assert.equal(mounted.recorded.filter((node) => node.type === 'select').length, 0, '目录字段里再没有原生下拉框')

  const value = valueControl(mounted.recorded)
  assert.ok(value, '值控件是一枚按钮')
  assert.equal(value.props['aria-expanded'], true, '面板开着时它是 expanded')
  assert.equal(
    hintOfClass(mounted.recorded, 'dsm-pathValue'),
    '/home/u/dev/alpha',
    '完整值在悬浮提示里（框里放不下会截断）',
  )
  assert.equal(
    value.props['aria-label'],
    'migrate.to.label：工作区甲 — /home/u/dev/alpha',
    '无障碍名字里既有字段也有当前值（屏幕阅读器与语音控制都要）',
  )
  assert.deepEqual(strings(value), ['工作区甲 — /home/u/dev/alpha'], '框里显示的是当前值，且认得出的名字在前')

  assert.ok(
    mounted.recorded.some((node) => String(node.props?.className ?? '').includes('dsm-candidatePicker')),
    '候选面板开在这个字段下面',
  )
  // 目标候选＝已登记的工作区（与传输页的目标目录同一份构造）：目录这里不数会话条数。
  const rows = candidateRows(mounted.recorded)
  assert.deepEqual(rows.map((row) => strings(row)[0]), ['工作区甲', '工作区乙'], '一行一个候选，名字在第一行')
  assert.deepEqual(strings(rows[0]), ['工作区甲', '/home/u/dev/alpha'], '第二行是本机路径')
  assert.equal(rows[0].props['aria-current'], 'true', '当前值那一行认得出来')
  assert.equal(rows[1].props['aria-current'], undefined, '别的行没有这个记号')

  const filter = mounted.recorded.find((node) => node.props?.['aria-label'] === 'pathField.filter')
  assert.equal(filter.props.className, 'dsm-search dsm-candidateFilter', '筛选框在面板里、撑满一行')
  assert.ok(
    mounted.recorded.some((node) => node.props?.children === 'dirPicker.filesystem'),
    '宿主那条路在面板头里（这台宿主有目录选择器）',
  )
})

test('客户端产物：候选里盘上已经没有的目录挂一枚标签，并且点不动', { skip }, () => {
  // 注册表里的登记不保证盘上还有（项目文件夹被删掉、目录改了名之后那条登记照旧在）：这种候选照旧
  // **列出来**（"我登记过的那块工作区还在名单里"），但点下去只会撞上宿主那句「目标工作区目录不存在」
  // （`assertTargetCwd()`）——所以在点之前就把它标出来、置灰。`exists` 缺席（旧宿主 / 测试数据）按"还在"
  // 处理，不在界面上替宿主猜（见 planRows.directoryTargetRows）。
  const state = {
    ...MIGRATE_FIELD_STATE,
    workspaces: [
      { id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['a-1'], exists: true },
      { id: 'w2', path: '/home/u/dev/gone', title: '删掉的工作区', sessionIds: [], exists: false },
    ],
  }
  const mounted = mount({
    state,
    panel: 'manage',
    strings: manageStrings({ to: '/home/u/dev/alpha' }),
    nulls: migratePlanNulls({ field: 'to', mode: 'candidates' }),
  })
  const { component, registration } = mounted.registrations[0]
  strings(component(registration.inject()))

  const rows = candidateRows(mounted.recorded)
  assert.deepEqual(rows.map((row) => strings(row)[0]), ['工作区甲', '删掉的工作区'], '两条都列出来（不把登记过的藏起来）')
  assert.equal(rows[0].props.disabled, false, '盘上还在的那条点得动')
  assert.equal(rows[1].props.disabled, true, '盘上没有了的那条点不动')
  assert.ok(strings(rows[1]).includes('pathField.missing'), '它挂着那枚标签')
  assert.equal(strings(rows[0]).includes('pathField.missing'), false, '别的那条没有这枚标签')
  assert.ok(
    String(hintAround(mounted.recorded, (kid) => strings(kid).includes('pathField.missing')) ?? '').includes(
      'pathField.missingTip',
    ),
    '悬浮提示说清为什么点不动',
  )
})

test('客户端产物：候选面板的筛选只收窄自己那份列表，没命中时给一句说法', { skip }, () => {
  // 空串状态按渲染顺序种：to（迁移页第一个）→ title → 会话搜索词 → **面板里的筛选词**。
  const openPanel = (query) =>
    mount({
      state: MIGRATE_FIELD_STATE,
      panel: 'manage',
      // 空串状态：筛选条的搜索词 → 目标目录 → 新建工作区名称 → **候选面板自己的筛选框**。
      strings: [...manageStrings({ to: '/home/u/dev/alpha' }), query],
      nulls: migratePlanNulls({ field: 'to', mode: 'candidates' }),
    })
  const render = (mounted) => strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))

  const hit = openPanel('beta')
  const hitText = render(hit)
  assert.deepEqual(candidateRows(hit.recorded).map((row) => strings(row)[0]), ['工作区乙'], '命中一条就只列那一条')
  assert.equal(hitText.includes('pathField.noMatch'), false, '有命中就不说"没有匹配"')

  const miss = openPanel('zzz-没有这个')
  const missText = render(miss)
  assert.deepEqual(candidateRows(miss.recorded), [], '一条都不列')
  assert.ok(missText.includes('pathField.noMatch'), '给一句说法，别让人以为筛选坏了')
  assert.deepEqual(strings(valueControl(miss.recorded)), ['工作区甲 — /home/u/dev/alpha'], '值不受筛选影响')
})

test('客户端产物：面板头那枚「浏览文件系统…」把同一处切成宿主的目录浏览框', { skip }, () => {
  const mounted = mount({
    state: MIGRATE_FIELD_STATE,
    panel: 'manage',
    strings: manageStrings({ to: '/home/u/dev/alpha' }),
    nulls: migratePlanNulls({ field: 'to', mode: 'filesystem' }),
  })
  const { component, registration } = mounted.registrations[0]
  const text = strings(component(registration.inject()))

  assert.ok(text.includes('dirPicker.title'), '切成宿主的目录浏览框')
  assert.ok(text.includes('dirPicker.candidates'), '那头有切回候选的按钮')
  assert.equal(
    mounted.recorded.some((node) => String(node.props?.className ?? '').includes('dsm-candidatePicker')),
    false,
    '候选面板不同时开着（同一处只有一份列表）',
  )
  assert.equal(valueControl(mounted.recorded).props['aria-expanded'], false, '候选面板没开：值控件是收起的')
})

test('客户端产物：宿主没有目录选择器时，候选面板里不摆「浏览文件系统…」', { skip }, () => {
  const { pickerKind, ...withoutPicker } = MIGRATE_FIELD_STATE
  assert.equal(pickerKind, 'browse', '示例数据本来是"有选择器"那一档')
  const mounted = mount({
    state: withoutPicker,
    panel: 'manage',
    strings: manageStrings({ to: '/home/u/dev/alpha' }),
    nulls: migratePlanNulls({ field: 'to', mode: 'candidates' }),
  })
  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))

  assert.ok(
    mounted.recorded.some((node) => String(node.props?.className ?? '').includes('dsm-candidatePicker')),
    '候选面板照旧开着',
  )
  assert.equal(
    mounted.recorded.some((node) => node.props?.children === 'dirPicker.filesystem'),
    false,
    '不摆一个点了必然报错的按钮',
  )
})

test('客户端产物：导入那面的目标目录是同一枚值控件，候选与迁移页的目标目录同一份', { skip }, () => {
  // null 状态按渲染顺序种：外壳的 error / 导入面的 file / payload / pending / busy / error / progress /
  // **目录字段的面板**（种成"目标目录的候选面板开着"——候选就住在面板里）。
  const mounted = mount({
    state: MIGRATE_FIELD_STATE,
    panel: 'import',
    strings: ['/home/u/dev/alpha'],
    nulls: [null, null, null, null, null, null, null, { field: 'target', mode: 'candidates' }],
  })
  const { component, registration } = mounted.registrations[0]
  const text = strings(component(registration.inject()))

  // 目录字段不再有原生下拉框：值控件是那枚按钮（这条与迁移页那份是同一个组件的行为）。
  assert.equal(mounted.recorded.filter((node) => node.type === 'select').length, 0, '不再有原生下拉框')
  assert.equal(mounted.recorded.filter((node) => node.type === 'option').length, 0, '也就没有 <option> 了')
  const value = valueControl(mounted.recorded)
  assert.ok(value, '目标目录是那枚值控件')
  assert.equal(value.props['aria-expanded'], true, '面板开着时它是 expanded')
  assert.equal(
    value.props['aria-label'],
    'import.targetLabel：工作区甲 — /home/u/dev/alpha',
    '无障碍名字里既有字段也有当前值',
  )
  assert.deepEqual(
    candidateRows(mounted.recorded).map((row) => strings(row)),
    [
      ['工作区甲', '/home/u/dev/alpha'],
      ['工作区乙', '/home/u/dev/beta'],
    ],
    '候选＝已登记的工作区（与迁移页目标目录同一份构造：不带条数、没有「未分组」）',
  )
  const filter = mounted.recorded.find((node) => node.props?.['aria-label'] === 'pathField.filter')
  assert.equal(filter?.props?.className, 'dsm-search dsm-candidateFilter', '面板里还是那个筛选框')
  assert.ok(text.includes('pathField.type'), '字段里还是那枚「手输路径」')
  assert.ok(
    mounted.recorded.some((node) => node.props?.children === 'dirPicker.filesystem'),
    '宿主那条路也在面板头里（这台宿主报的是 browse 能力）',
  )
  // 包那一个字段也带标签了（原来它光秃秃地摆在动作行里）
  assert.ok(text.includes('import.fileLabel'), '包那一个字段有标签')
})

test('客户端产物：导入那面的目标目录也能手输（候选之外的路径）', { skip }, () => {
  // null 顺序同上，最后一个是「手输路径」展开着的那个字段。
  const mounted = mount({
    state: MIGRATE_FIELD_STATE,
    panel: 'import',
    strings: ['/home/u/dev/alpha'],
    nulls: [null, null, null, null, null, null, null, null, 'target'],
  })
  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))

  const manual = mounted.recorded.find(
    (node) => node.type === 'input' && node.props?.['aria-label'] === 'import.targetLabel',
  )
  assert.ok(manual, '「手输路径」展开时是一个输入框')
  assert.equal(manual.props.value, '/home/u/dev/alpha', '框里就是当前值')
  assert.equal(manual.props.placeholder, 'pathField.placeholder')
  assert.equal(valueControl(mounted.recorded).props['aria-expanded'], false, '候选面板没开（同一时刻只有一个）')
})

test('客户端产物：整页一个原生下拉框都没有（目录一律走那枚值控件）', { skip }, () => {
  // 每一面各渲染一遍：目录字段只有「会话」（迁移那一路的弹窗里）与「导入」两处用，
  // 「同步」那张映射表里只有文本框（远端路径靠 datalist 提示，那一侧在别的机器上、本机给不出候选）。
  for (const panel of ['manage', 'import', 'sync', 'backup', 'help']) {
    const mounted = mount({ state: MIGRATE_FIELD_STATE, panel })
    strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    assert.deepEqual(
      mounted.recorded.filter((node) => node.type === 'select').map((node) => node.props?.className),
      [],
      `${panel} 页里不该有原生下拉框`,
    )
  }
})

test('客户端产物：「会话」页的搜索框按标题或 id 筛，筛空时空态还是画在同一个框里', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-1', title: '重构迁移编排', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 's-2', title: '别的东西', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 200, files: [], ungrouped: false },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1', 's-2'] }],
  }
  // 会话页第一个空串状态就是搜索词（勾选集是第一个空数组，useSessionFilter 紧跟着它）
  const hit = mount({ state, panel: 'manage', strings: ['迁移'] })
  const hitText = strings(hit.registrations[0].component(hit.registrations[0].registration.inject()))
  assert.ok(hitText.includes('list.shown:{"shown":1,"total":2}'), '按标题搜到了那一条')
  assert.deepEqual(
    namedElements(hit.recorded, 'SessionRow').map((node) => node.props.session.id),
    ['s-1'],
  )

  // 搜不到时：空态照样画在那个高度固定的框里，头部报 显示 0 / 2（框还在，整页高度就不变）
  const miss = mount({ state, panel: 'manage', strings: ['zzz-没有这条'] })
  const missText = strings(miss.registrations[0].component(miss.registrations[0].registration.inject()))
  assert.ok(missText.includes('list.shown:{"shown":0,"total":2}'), '搜不到也照样报条数')
  const lists = miss.recorded.filter((node) =>
    String(node.props?.className ?? '').split(/\s+/).includes('dsm-list'),
  )
  assert.equal(lists.length, 1, '列表框还在')
  assert.ok(
    miss.recorded.some(
      (node) => String(node.props?.className) === 'dsm-empty' && strings(node).includes('list.noMatch'),
    ),
    '空态画在框里',
  )
})

test('客户端产物：JSX 里的注释都包在花括号里，别把注释当文字画到页面上', { skip }, () => {
  /*
   * 真实事故：给页头那枚同步按钮加注释时写成了 `/* … *\/`（没有外面那对花括号），React 就把它当成
   * 一段文字画在页面上——首屏标题下面多出两行注释。类型检查、构建、既有断言全绿，只有眼睛能发现。
   *
   * 判据：`src/client` 下（递归）凡是单独一行的 `/* … *\/`，其下最近的一行以 `<` 开头，就是在
   * JSX 子节点位置裸写注释（JS 里的注释后面跟的是语句，不会紧跟一个标签）。
   */
  const offenders = []
  for (const { name, source } of clientSourceFiles()) {
    if (!name.endsWith('.tsx')) continue
    const lines = source.split('\n')
    lines.forEach((line, index) => {
      if (line.trim() !== '/*') return
      // 上一行以 `(` 收尾时这里是表达式位置（`{cond && ( … )}`），`/* … */` 本来就是 JS 注释
      let before = index - 1
      while (before >= 0 && lines[before].trim() === '') before -= 1
      if (before >= 0 && lines[before].trim().endsWith('(')) return
      let close = index + 1
      while (close < lines.length && lines[close].trim() !== '*/') close += 1
      let after = close + 1
      while (after < lines.length && lines[after].trim() === '') after += 1
      if (after < lines.length && lines[after].trim().startsWith('<')) {
        offenders.push(`${name}:${index + 1}`)
      }
    })
  }
  assert.deepEqual(offenders, [], '这一段注释前面少了一对花括号，它会被当成文字画在页面上')
})

test('客户端产物：悬浮提示一律走官方 Tooltip，不再出现原生 title', { skip }, () => {
  /*
   * 原生 `title` 是浏览器画的：延迟两三秒、字体与配色不受控、长提示被窗口边裁掉、触屏上出不来。
   * 所以提示统一走 `Hint`（官方 `Tooltip`）。剩下还能写 `title` 的只有**组件的标题属性**——弹窗的
   * 标题、说明页的分节标题、计划表的分节头——它们不是悬浮提示，别混进来。
   */
  const allowed = ['Modal', 'WorkDialog', 'HelpSection', 'PlanSectionHead', 'ConfirmDialog', 'FeedbackDialog']
  const offenders = []
  for (const { name, source } of clientSourceFiles()) {
    if (!name.endsWith('.tsx')) continue
    const lines = source.split('\n')
    lines.forEach((line, index) => {
      if (!line.includes('title={')) return
      // 往上找最近的组件开标签：`<Modal` 那几行的 `title` 常常单独占一行
      let owner = null
      for (let up = index; up >= Math.max(0, index - 8) && owner === null; up -= 1) {
        const match = /<([A-Z][A-Za-z0-9]*)/.exec(lines[up])
        if (match !== null) owner = match[1]
      }
      if (owner === null || !allowed.includes(owner)) {
        offenders.push(`${name}:${index + 1} ${owner ?? '?'} ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(offenders, [], '悬浮提示要走 Hint（官方 Tooltip），原生 title 只留给组件的标题属性')
})

test('客户端产物：会话页的行——点哪儿都看详情，标题是按得开的按钮', { skip }, () => {
  // 与 styles.test.mjs 的「行这一格是按钮，不是第二枚动作」那条配对：整行的主动作落在标题那一格，
  // 键盘 Tab 到它、回车就打开右栏；行尾没有动作，最后一格仍是时刻（时刻与按钮叠格子那一套已经删了）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-1', title: '重构迁移编排', cwd: '/home/u/dev/alpha', createdAt: 2, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 's-2', title: '别的东西', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 200, files: [], ungrouped: false },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1', 's-2'] }],
  }
  const mounted = mount({ state, panel: 'manage' })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const classesOf = (node) => String(node.props?.className ?? '').split(/\s+/)
  const rows = elementsOf(tree).filter((node) => classesOf(node).includes('dsm-rowManage'))
  assert.equal(rows.length, 2, '会话页两行都在')

  for (const row of rows) {
    const parts = elementsOf(row)
    const pick = (name) => parts.filter((node) => classesOf(node).includes(name))
    assert.equal(row.type, 'div', '这一行是 div：点的落点是"看详情"，不是"勾选"')
    assert.equal(pick('dsm-rowInspect').length, 0, '「内容」不再画在行上')
    assert.equal(pick('dsm-rowDetail').length, 0, '行尾不再有「详情」')
    assert.equal(pick('dsm-slot').length, 0, '叠格子那一套跟着一起删了')

    // 标题那一格是按钮：外观靠 .dsm-rowOpen，名字就是标题本身
    const title = pick('dsm-rowLabel') 
    assert.equal(title.length, 1, '标题与标签同占一格')
    assert.equal(title[0].type, 'button', '标题那一格是按钮')
    assert.ok(classesOf(title[0]).includes('dsm-rowOpen'), '按钮挂 .dsm-rowOpen（去掉盒子与默认字号）')
    assert.equal(title[0].props.type, 'button', 'type=button：回车 / 空格才按按钮算')
    // 名字从行里现取：列表按时间排，不要假设哪一行在前
    const name = strings(pick('dsm-rowTitle')[0])[0]
    assert.ok(
      String(hintAround(mounted.recorded, (kid) => kid === title[0])).startsWith(name),
      '悬浮提示跟着标题走（标题 + id 两行）',
    )
    assert.ok(strings(title[0]).includes(name), '按钮里就是那个标题')

    // 勾选框有自己的 label 与一句只给读屏软件的名字
    const cell = pick('dsm-rowPick')
    assert.equal(cell.length, 1, '勾选框外面套着自己的一层 label')
    assert.ok(
      elementsOf(cell[0]).some((node) => classesOf(node).includes('dsm-srOnly')),
      '那层 label 里有给读屏软件的名字（行不再是 label，名字得自己给）',
    )
    assert.equal(
      strings(cell[0]).some((item) => String(item).includes('manage.rowPick')),
      true,
      '名字走 manage.rowPick 这个键',
    )

    // 行尾最后一格只有时刻
    const metas = pick('dsm-meta')
    assert.ok(metas.length >= 2, '字节与时刻各一格')
    assert.equal(pick('dsm-time').length, 0, '时刻不再与按钮叠格子，就是一格普通的元信息')
  }

  /*
   * 点整行 = 看详情：整行挂上了点击；点在勾选框 / 标题按钮那一类控件上时让出去（它们各自处理）；
   * 点在别处只写一处状态——把这一条交给右栏。行已经是 div，不再需要挡 label 的默认动作。
   */
  const first = rows.find((row) => strings(row).includes('重构迁移编排'))
  assert.equal(typeof first.props.onClick, 'function', '整行要能点开详情')
  let prevented = 0
  const clickOn = (target) => ({
    target,
    preventDefault: () => {
      prevented += 1
    },
  })
  mounted.sets.length = 0
  first.props.onClick(clickOn({ closest: () => ({}) }))
  assert.equal(prevented, 0, '点在勾选框或标题按钮上时，这一下归它们')
  assert.equal(mounted.sets.length, 0, '也不该顺手打开详情')
  first.props.onClick(clickOn({ closest: () => null }))
  assert.deepEqual(
    mounted.sets.map((entry) => entry.value?.id),
    ['s-1'],
    '点整行只写一处状态：把这一条交给右栏',
  )

  // 标题那枚按钮自己也能开：它 stopPropagation，行上的点击不会再跑一遍
  mounted.sets.length = 0
  const onTitle = elementsOf(first).find((node) => classesOf(node).includes('dsm-rowOpen'))
  let stopped = 0
  onTitle.props.onClick({ stopPropagation: () => { stopped += 1 } })
  assert.equal(stopped, 1, '标题按钮要挡掉冒泡，免得同一行再算一次点击')
  assert.deepEqual(
    mounted.sets.map((entry) => entry.value?.id),
    ['s-1'],
    '标题按钮也把这一条交给右栏',
  )
})

test('客户端产物：「会话」页平铺——项目树代替组头，整组处理走「选项目 → 全选」', { skip }, () => {
  // 平铺之后组头与折叠工具栏都不画了：组的边界由「项目」那一列与左侧项目树表达，排序才能跨项目。
  // "把这个旧项目的会话都归档"因此变成两步：在树上点一个项目，再按那对「全选 / 清空」。树上的整组
  // 勾选框是同一个动作的快捷入口（作用面同样是筛出来的那些）。点一下不会重新渲染，所以这里只核结构。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 'a-1', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 100, files: [], ungrouped: false },
      { id: 'a-2', cwd: '/home/u/dev/alpha', createdAt: 3, dir: '/home/u/dev/alpha', bytes: 200, files: [], blank: true },
      { id: 'b-1', cwd: '/home/u/dev/beta', createdAt: 2, dir: '/home/u/dev/beta', bytes: 300, files: [], blank: true },
      { id: 'b-2', cwd: '/home/u/dev/beta', createdAt: 1, dir: '/home/u/dev/beta', bytes: 400, files: [], archived: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['a-1'] }],
  }
  const { registrations, recorded, sets } = mount({ state, panel: 'manage', arrays: [[], ['blank']] })
  const text = strings(registrations[0].component(registrations[0].registration.inject()))

  const rowIds = namedElements(recorded, 'SessionRow').map((node) => node.props.session.id)
  assert.deepEqual(rowIds, ['a-2', 'b-1'], '筛「空白」之后跨两个项目的两条都在')
  assert.equal(
    recorded.filter((node) => String(node.props?.className) === 'dsm-groupHead').length,
    0,
    '组头不画了',
  )
  assert.equal(
    recorded.filter((node) => String(node.props?.className) === 'dsm-groupTools').length,
    0,
    '折叠工具栏也不在会话页上了（它仍然属于导出页）',
  )

  // 左栏：全部项目 + 两个项目，各带条数；默认选中「全部项目」
  const tree = recorded.find((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-tree'))
  assert.ok(tree, '左边有项目与筛选那一栏')
  assert.equal(tree.props['aria-label'], 'list.tree.label')
  assert.equal(tree.props.id, 'dsm-tree', '卡头那枚开关用 aria-controls 指着它')
  const treeRows = recorded.filter((node) => String(node.props?.className) === 'dsm-treeRow')
  assert.deepEqual(treeRows.map((node) => strings(node).join('|')), [
    'list.project.all',
    '工作区甲',
    '/home/u/dev/beta',
  ], '项目树按"全部 + 每个项目"排')
  assert.deepEqual(
    recorded
      .filter((node) => String(node.props?.className) === 'dsm-treeCount')
      .map((node) => String(node.props.children)),
    ['4', '2', '2'],
    '每一行右端的条数（全部 / 工作区甲 / 未登记目录）',
  )
  assert.equal(treeRows[0].props['data-selected'], 'true', '默认选中「全部项目」')
  // 每个项目行都有一枚整组勾选框（全部项目那一行没有：全选由卡头那一对负责）
  assert.equal(namedElements(recorded, 'GroupCheckbox').length, 2, '两个项目各一枚整组勾选框')
  assert.ok(
    namedElements(recorded, 'GroupCheckbox').every((node) => String(node.props.label).startsWith('list.selectGroup')),
    '勾选框的无障碍名字点名这个项目',
  )

  // 每一行的「项目」那一格：在册项目用工作区标题，没登记的目录用路径
  assert.ok(text.includes('工作区甲'), '在册项目那一格写工作区标题')
  assert.ok(text.includes('/home/u/dev/beta'), '没登记的目录那一格写路径')
  assert.ok(text.includes('list.shown:{"shown":2,"total":4}'), '筛过之后报"显示 2 / 4 条"')
  // 这枚按钮一直在会话列表工具栏上，控制项目栏占不占位置。
  const toggle = recorded.find((node) => String(node.props?.className) === 'dsm-treeToggle')
  assert.ok(toggle, '卡头有项目列表的开关')
  const toggleButton = recorded.find((node) => node.type === 'button' && node.props?.className === 'dsm-treeToggle')
  assert.equal(toggleButton?.props['data-variant'], 'ghost', '默认透明底色与官方隐藏列表按钮一致')
  const pane = recorded.find((node) => node.props?.className === 'dsm-treePane')
  assert.equal(pane.props['data-collapsed'], false, '默认展开项目栏')
  assert.equal(pane.props.inert, false)
  assert.equal(toggle.props['aria-expanded'], true)
  assert.equal(toggle.props['aria-label'], 'list.tree.close')
  assert.ok(elementsOf(tree).some((node) => node.props?.placeholder === 'list.project.search'), '项目列表可搜索')
  assert.equal(toggle.props['aria-controls'], 'dsm-tree', '开关点名它展开的是哪一栏')
  sets.length = 0
  toggle.props.onClick()
  assert.equal(sets.length, 1, '收起时只改显示状态')
  assert.equal(sets[0].value, false)
  const collapsed = mount({ state, panel: 'manage', arrays: [[], ['blank']], projectList: { open: false, slot: sets[0].slot, path: '/home/u/dev/alpha' } })
  strings(collapsed.registrations[0].component(collapsed.registrations[0].registration.inject()))
  const closedPane = collapsed.recorded.find((node) => node.props?.className === 'dsm-treePane')
  const hiddenTree = collapsed.recorded.find((node) => node.props?.id === 'dsm-tree')
  const reopen = collapsed.recorded.find((node) => node.props?.className === 'dsm-treeToggle')
  assert.equal(closedPane.props['data-collapsed'], true)
  assert.equal(closedPane.props.inert, true, '收起后不能聚焦项目栏里的控件')
  assert.ok(hiddenTree, '项目列表留在页面上，允许播放收起动画')
  assert.equal(hiddenTree.props.hidden, undefined)
  assert.equal(reopen.props['aria-expanded'], false)
  assert.equal(reopen.props['aria-label'], 'list.tree.open · 工作区甲')
  assert.ok(strings(reopen).includes('工作区甲'), '收起时仍显示当前项目名称')
  assert.deepEqual(namedElements(collapsed.recorded, 'SessionRow').map((node) => node.props.session.id), ['a-2'], '收起时继续按当前项目和类别筛选')
  collapsed.sets.length = 0
  reopen.props.onClick()
  assert.deepEqual(collapsed.sets.map(({ value }) => value), [true], '重新打开也只改显示状态')

  /*
   * 窄屏的详情与遮罩一起挂在主栏内，让项目列表仍可操作。点遮罩关闭详情。
   */
  const scrim = recorded.find((node) =>
    String(node.props?.className ?? '').split(/\s+/).includes('dsm-scrim'),
  )
  assert.ok(scrim, '主栏里要有一层接住"浮层外面"的点击')
  assert.equal(scrim.props['aria-hidden'], 'true', '它只是接点击的那层空白，不进无障碍树')
  const workbench = recorded.find((node) =>
    String(node.props?.className ?? '').split(/\s+/).includes('dsm-workbench'),
  )
  assert.ok(workbench, '工作台那一层要在')
  const main = recorded.find((node) =>
    String(node.props?.className ?? '').split(/\s+/).includes('dsm-workbenchMain'),
  )
  assert.ok(main, '工作台主栏要在')
  // `recorded` 是按"谁先被造出来"排的，浮层那一棵要等走树时才渲染，照数组下标核会读到一版与 DOM
  // 无关的顺序；所以这里读工作台自己的 children，与浏览器里那份 DOM 同序。
  const kidsOf = (node) =>
    (Array.isArray(node.props?.children) ? node.props.children : [node.props?.children]).filter(
      (child) => child !== null && child !== undefined,
    )
  assert.equal(
    kidsOf(workbench).indexOf(scrim),
    -1,
    '遮罩不盖住项目列表',
  )
  assert.ok(kidsOf(main).includes(scrim), '挂在主栏里（它铺的就是列表这块）')
  assert.equal(tree.props.className, 'dsm-tree', '项目列表没有卡片外框')
  assert.equal(kidsOf(main)[0].props.className, 'dsm-manageList', '会话列表没有卡片外框')
  assert.ok(kidsOf(workbench).indexOf(pane) < kidsOf(workbench).indexOf(main), '项目列表的外层在主栏之前')
  assert.ok(kidsOf(pane).some((child) => child?.type && typeNameOf(child.type) === 'SessionTree'))
  assert.equal(typeNameOf(kidsOf(main).at(-1).type), 'SessionInspector', '详情的定位范围也限在主栏')

  sets.length = 0
  scrim.props.onClick()
  assert.equal(sets.length, 1, '点击列表遮罩只关闭详情')
  assert.equal(sets[0].value?.id, null, '详情清成未打开')

  // 右栏详情：宽屏一直摆着，没选会话时是一句提示；每行标题那一格是右栏的入口（按钮）
  const inspector = recorded.find((node) =>
    String(node.props?.className ?? '').split(/\s+/).includes('dsm-inspector'),
  )
  assert.ok(inspector, '工作台里有右栏')
  assert.equal(inspector.props.id, 'dsm-inspector')
  assert.equal(inspector.props['data-empty'], 'true', '默认没选会话')
  assert.equal(inspector.props.inert, true, '详情关闭后无法聚焦其中的控件')
  assert.ok(strings(inspector).includes('manage.detail.empty.title'), '没选时给一句"选一条会话"')
  assert.equal(
    recorded.filter((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-rowOpen')).length,
    rowIds.length,
    '每一行的标题都是一枚能打开右栏的按钮（行尾不再有「详情」）',
  )
})

test('客户端产物：「说明」弹窗把分类词条、每页做什么与边界条件摆出来', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [],
    workspaces: [],
  }
  const { registrations, recorded } = mount({ state, panel: 'help' })
  const text = strings(registrations[0].component(registrations[0].registration.inject()))
  assert.ok(
    recorded.some((node) => String(node.props?.className ?? '').includes('dsm-helpDialog')),
    '说明从页头那枚「?」开成弹窗，不再占一枚页签',
  )

  for (const key of ['help.categories.title', 'help.entry.title', 'help.where.title', 'help.faq.title']) {
    assert.ok(text.includes(key), `缺少小节「${key}」`)
  }
  // 词条与解释成对，且词条就是行上那几枚标签的键
  const terms = recorded.filter((node) => node.type === 'dt').flatMap((node) => strings(node))
  for (const key of ['help.categories.visible', 'tag.subagent', 'tag.blank', 'tag.archived', 'tag.live', 'list.ungrouped']) {
    assert.ok(terms.includes(key), `分类词典缺少「${key}」`)
  }
  // 导出与导入拆成两条之后，「哪里做什么」那一节是 5 条（页面 + 导出 + 导入 + 同步 + 备份）。
  assert.equal(terms.length, 24, '词条数＝分类 6 + 五处入口 5 + 数据 2 + 疑问 11')
  assert.equal(recorded.filter((node) => node.type === 'dd').length, 24, '每条词条都有解释')
  assert.ok(terms.includes('place.sync'), '「哪里做什么」那一节要写到同步')
  assert.ok(terms.includes('place.backup'), '那一节也要写到备份与回滚')
  // 「数据从哪来」两条路径来自 /state，不是写死在文案里
  assert.ok(
    text.includes('/home/u/.dsh/sessions') && text.includes('/home/u/.dsh/registry.json'),
    '两条路径来自 /state',
  )
  for (const key of [
    'help.faq.unownedQ',
    'help.faq.transcriptQ',
    'help.faq.deletedQ',
    'help.faq.restartQ',
    'help.faq.liveQ',
    'help.faq.backupQ',
    'help.faq.familyQ',
    'help.faq.exportQ',
    'help.faq.forkQ',
    'help.faq.passwordQ',
  ]) {
    assert.ok(text.includes(key), `常见疑问缺少「${key}」`)
  }
  // 四张卡片：会碰什么盘那节撤了，独有那三条（备份与回滚、子智能体跟着父会话走、包里有什么）并入常见疑问
  assert.ok(!text.includes('helpDiskTitle'), '说明弹窗不该再有单独的一张"会碰什么盘"')
  // 文案本身是纯文本（不能摆 Markdown 星号）由上面那条字典检查盯着：这里渲染的是键名，看不出值
  // 说明弹窗不该长成一个"什么都往里塞"的垃圾桶：正文段落本身就是词条，没有额外的大段散文
  assert.ok(text.includes('help.hint'), '页首要有一句话说明这一页讲什么')
})

test('客户端产物：「同步设置」那枚按钮跳到插件页——宿主没装插件管理器时禁用', { skip }, () => {
  /*
   * 配置不在这一页了（它挂在插件页的 `plugins.bundle.config` 上），所以这一页要给一条跳过去的路：
   * 宿主插件管理器的 `pluginNavigation.openBundle(包名)`。按钮与那条服务之间隔着一次 `ctx.inject`，
   * 所以这一条同时钉住"注入到位"与"点了真的带着包名跳"。
   */
  const state = { sessionsRoot: '/home/u/.dsh/sessions', registryPath: '/home/u/.dsh/registry.json', problems: [], sync: null, sessions: [], workspaces: [] }
  const calls = []
  const mounted = mount({ state, panel: 'sync', pluginNavigation: { openBundle: (name) => calls.push(name) } })
  const page = mounted.registrations[0]
  strings(page.component(page.registration.inject()))
  const button = mounted.recorded.find(
    (node) => node.type === 'button' && node.props?.['aria-label'] === 'sync.settings.action',
  )
  assert.ok(button !== undefined, '同步那一页要有「同步设置」')
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  assert.deepEqual(calls, ['@he0119/dsh-session-manager'], '带着包名跳：插件页按包名定位这一包的页面')

  // 服务不在（宿主没装插件管理器）：按钮禁用，而不是点了一下什么都不发生。
  const bare = mount({ state, panel: 'sync' })
  const barePage = bare.registrations[0]
  strings(barePage.component(barePage.registration.inject()))
  const bareButton = bare.recorded.find(
    (node) => node.type === 'button' && node.props?.['aria-label'] === 'sync.settings.action',
  )
  assert.ok(bareButton !== undefined)
  assert.equal(bareButton.props.disabled, true)
})

test('客户端产物：同步页的同步块——没配置只说明，配置了才摆按钮', { skip }, () => {
  const base = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const text = (mounted) => strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  const buttonTexts = (mounted) =>
    mounted.recorded
      .filter((node) => node.type === 'button')
      .map((node) => strings(node).join(''))

  // 没配置：一句话说明怎么配，一个按钮都不摆（点了没反应的按钮比不摆更糟）
  const off = mount({ state: base, panel: 'sync' })
  assert.ok(text(off).includes('sync.offHint'), '没配置时要说明怎么配')
  assert.ok(!buttonTexts(off).includes('sync.action'), '没配置时不该出现同步按钮')

  // 配置了：远端与这台机器报出来，预览与确认两个按钮都在
  const on = mount({
    state: { ...base, sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 2 } },
    panel: 'sync',
  })
  const onText = text(on)
  assert.ok(
    onText.includes('sync.where:{"url":"https://dav.example.com/dsh"}'),
    '远端地址在弹窗标题下面那一行（不再是卡片自己的标题）',
  )
  // 这一面不许再套一张卡片：弹窗已经是容器，卡片只会在对话框里再画一圈边框，而它的标题与弹窗标题
  // 一字不差——同屏两遍，正是"看着套了两层"的来源。
  assert.equal(
    on.recorded.filter((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-card')).length,
    0,
    '同步那一面里没有卡片壳',
  )
  assert.ok(onText.includes('sync.hint:{"mappings":2}'), '要报出映射条数')
  // 机器名不再重复印在标题上：它挪到了机器名那一栏的**灰字**里（宿主解析出来的缺省值，没配就是
  // 主机名），与「超时」那一栏的 30000 同一个标准——留空不等于没有值。那一栏归表单那条用例钉。
  // 三个入口：「插件设置」在页头；「整理远端」（只删本机那一格里多余的包，不拉不推）在正文那行工具里；
  // 「同步」是这一面的主动作，与导入一样在**底栏**（footer 渲染在正文之后，所以它排在最后）。
  // 「确认同步」只有进了计划那一段才在树上。
  assert.deepEqual(buttonTexts(on).filter((label) => label.startsWith('sync')), [
    'sync.settings.action',
    'sync.tidy.action',
    'sync.action',
  ])
})

test('客户端产物：同步设置表单按 entry id 向设置接入点取控制器，宿主没提供时说实话', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [],
    workspaces: [],
  }
  const asked = []
  const controller = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 7,
      value: {
        sync: {
          // 机器名**没配过**（接入点里就没有这一项）：真实场景就是这个样子，缺省值由宿主解析。
          url: 'https://dav.example.com/dsh',
          timeoutMs: 30000,
          passwordRef: 'MY_DAV_PASSWORD',
          mapping: { '/home/alice/dev/proj': '/opt/work/proj' },
        },
      },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  // 宿主机凭据服务的形状（`remote.credentials`）：`describe` 只说"配没配、能不能写"，没有值。
  const credentials = {
    async describe(refs) {
      return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: true, writable: true, source: 'file' }])) }
    },
    async set() {
      return { ok: true, value: undefined }
    },
  }
  const mounted = mount({
    // 机器名那一栏的灰字读的是宿主事实（`/meta`，不扫库）。假钩子不会等 Promise，所以这里直接把
    // 那一份种进设置页唯一的 `useState(undefined)`（`meta`）——与浏览器里 `/meta` 回来的形状一致。
    meta: { sessionsRoot: state.sessionsRoot, registryPath: state.registryPath, sync: state.sync },
    configForms: {
      get(namespace) {
        asked.push(namespace)
        return controller
      },
    },
    credentials,
  })
  const text = strings(settingsOf(mounted))
  assert.deepEqual(asked, ['session-manager'], '按 profile 里那个 insert 的 id 取控制器')
  assert.ok(text.includes('sync.field.mapping'), '映射字段在场')
  assert.ok(
    mounted.recorded.some((node) => node.type === 'input' && node.props?.value === 'https://dav.example.com/dsh'),
    'URL 是从接入点里读出来的，不是页面自己存的',
  )
  // 机器名那一栏：接入点里没这一项（没配过），宿主状态里解析出来是 robot-a —— 框里应当是**空的**、
  // 灰字是那个名字。灰字不是值：它不会进草稿，保存时也不会被写成一条"等于缺省值"的覆盖
  // （覆盖会把这一栏从此顶上一个「已覆盖」徽标，见 syncForm.ts 的 draftOps）。
  const machineInput = mounted.recorded.find(
    (node) => node.type === 'input' && node.props?.placeholder === 'robot-a',
  )
  assert.ok(machineInput !== undefined, '机器名那一栏的灰字是宿主解析出来的缺省值')
  assert.equal(machineInput.props.value, '', '没配过就画成空的——灰字只是缺省，不是值')

  // 映射表是行：左右各一个输入框，值分别来自接入点里的那一对键值
  const mappingInputs = mounted.recorded.filter(
    (node) => node.type === 'input' && (node.props?.value === '/home/alice/dev/proj' || node.props?.value === '/opt/work/proj'),
  )
  assert.equal(mappingInputs.length, 2, '映射表按「远端 cwd → 本机目录」两个输入框画')
  assert.ok(!mounted.recorded.some((node) => node.type === 'textarea'), '映射表不再是一段文本')
  assert.ok(text.includes('sync.map.add'), '有「添加一行」')

  // 密码：与别的行同一个形状（标签 + 说明在左、控件在右），控件是 type=password 的官方 Input，
  // 标签旁边那枚官方 Tag 说明"配没配"。不再用控件库的 `SettingsSecretField`——那是个整块的字段
  // （标签 / 徽标 / 输入框 / 说明竖着四层），混进这张横排的卡里就是唯一一行长得不一样的东西。
  //
  // 假钩子不跑 useEffect，所以这里量的是首帧：`describe` 的答案还没回来之前按"未配置"画，
  // 并且输入框从空白开始——没有任何读路径会把值送回来（`describe` 只回 {configured, writable}）。
  const secret = mounted.recorded.find((node) => node.type === 'input' && node.props?.id === 'dsm-dav-password')?.props
  assert.ok(secret !== undefined, '宿主给了凭据服务就摆出密码控件')
  assert.equal(secret.type, 'password')
  assert.equal(secret.value, '', '只写控件从空白开始：值不会从宿主那边回来')
  assert.equal(secret.autoComplete, 'new-password', '让浏览器别拿已存的登录密码来填')
  assert.equal(secret.disabled, false)
  assert.ok(text.includes('sync.field.password'), '标签还在左边那一列')
  assert.ok(text.includes('sync.field.passwordHint'), '说明压在标签下面')
  assert.ok(text.includes('sync.password.unset'), '首帧按未配置画，describe 回来之后再改')
  assert.ok(!text.includes('sync.password.unavailable'), '有凭据服务时不摆那句"只能走环境变量"')

  // 引用名（`sync.passwordRef`）不在这张表单上：它是插件配置的事，卡片只问"密码是什么"。
  // 摆出来就等于给配置里那一项开第二个编辑口，而这两个口很容易悄悄分叉。
  assert.ok(!text.includes('syncFieldPassword'), '不该有「密码引用」那一栏')
  assert.ok(
    !mounted.recorded.some((node) => node.props?.value === 'MY_DAV_PASSWORD'),
    '接入点里的引用名原样出现在输入框里，就是那一栏又回来了',
  )

  // 宿主没提供设置接入点（例如只装了设置外壳）：这一块要自己说明，而不是画一张点了没用的表单
  const bare = mount({ state, panel: 'sync' })
  const bareText = strings(settingsOf(bare))
  assert.ok(bareText.includes('sync.form.unavailable'), '没接入点时说清只能在配置里改')
  assert.ok(!bareText.includes('sync.map.add'), '没接入点时不画表单')

  // 有接入点、没有凭据服务（宿主没装凭据提供方）：表单照画，只是密码那一块说清只能走环境变量，
  // 不摆一个按下去必然被拒的输入框。
  const noCredentials = mount({
    state,
    configForms: { get: () => controller },
  })
  const noCredentialsText = strings(settingsOf(noCredentials))
  assert.ok(noCredentialsText.includes('sync.password.unavailable'), '没凭据服务时说清密码只能走环境变量')
  assert.ok(!noCredentials.recorded.some((node) => node.props?.id === 'dsm-dav-password'), '也不摆那个控件')
  assert.ok(noCredentialsText.includes('sync.map.add'), '其余字段照旧能改')
})

test('客户端产物：同步设置里的「测试连接」——按钮、只读提示与三种结论', { skip }, async () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [],
    workspaces: [],
  }
  const controller = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 4,
      value: { sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000, mapping: {} } },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const credentials = {
    async describe(refs) {
      return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: false, writable: true }])) }
    },
    async set() {
      return { ok: true, value: undefined }
    },
  }
  const render = (extra = {}) => {
    const mounted = mount({ configForms: { get: () => controller }, credentials, ...extra })
    return { mounted, text: strings(settingsOf(mounted)) }
  }
  /*
   * 假钩子不会点按钮，所以"结论行"由 `nulls` 按顺序种进去。`nulls` 只发到**初始值是 null** 的那些
   * 状态位。设置页只渲染 `SettingsPanel` → `SyncConfigForm`，而这棵树上唯一一个 `useState(null)` 就是
   * 表单的测试结论（`testResult`）——所以种子只有一条。
   *
   * 页面（外壳 + 同步分页）那边也有一串 null 状态，但它们不在这一棵树上：这一条渲染的是设置页。
   */
  const outcomeOf = (outcome) =>
    render({ nulls: [outcome] })

  const fresh = render()
  assert.ok(fresh.text.some((item) => item === 'sync.test.action'), '有「测试连接」按钮')
  assert.ok(fresh.text.some((item) => item === 'sync.test.hint'), '旁边说明这次探测是只读的')
  assert.equal(fresh.text.includes('sync.test.dirty'), false, '没有草稿时不摆"先保存"那句')
  const testButton = fresh.mounted.recorded.find((node) => node.type === 'button' && node.props?.children === 'sync.test.action')
  assert.ok(testButton !== undefined, '按钮是个真的 button')
  assert.equal(testButton.props.disabled, false, '配了 url、又没有草稿：可以直接测')
  assert.equal(fresh.text.some((item) => String(item).startsWith('sync.test.ok')), false, '没测之前不摆结论')
  // 「放弃改动」在没有草稿时不该出现（理由与反事实见下面 `edited` 那一段）。
  assert.equal(fresh.text.includes('sync.form.discard'), false, '没有草稿时不摆「放弃改动」')

  // 401 且库里没有密码：这是最常见的那一次失败，说清"引用名里没有值"（而不是笼统的"认证失败"）。
  const denied = outcomeOf({
    mode: 'test',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    code: 'unauthenticated',
    status: 401,
    namespaceExists: false,
    machines: [],
    entries: 0,
    detail: 'PROPFIND https://dav.example.com/dsh/dsh-session-manager 返回 401 Unauthorized',
    username: 'webdav',
    hasPassword: false,
  })
  const deniedLine = 'sync.test.noPassword:{"ref":"DSH_DAV_PASSWORD"}'
  assert.ok(denied.text.some((item) => item === deniedLine), '没密码的 401 要说清是引用名里没有值')
  assert.ok(
    denied.mounted.recorded.some((node) => node.props?.className === 'dsm-warn' && node.props?.children === deniedLine),
    '失败那行用警示色',
  )

  const reachable = outcomeOf({
    mode: 'test',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    code: 'ok',
    status: 207,
    namespaceExists: true,
    machines: ['robot-a', 'robot-b'],
    entries: 2,
    username: 'webdav',
    hasPassword: true,
  })
  const okLine = 'sync.test.ok:{"machines":"robot-a, robot-b"}'
  assert.ok(reachable.text.some((item) => item === okLine), '连得上时把远端已有的机器格列出来')
  assert.ok(
    reachable.mounted.recorded.some((node) => node.props?.className === 'dsm-ok' && node.props?.children === okLine),
    '成功那行用成功色',
  )

  // 有未保存的改动时测的不是刚敲进去的那一份：按钮禁用，那句话也换成"先保存"。草稿本身种不进假
  // 钩子（它的初值是 `undefined`，只有 `null` 与 `''` 能被种），但"刚敲了密码还没保存"同样是脏的
  // ——密码框正好是这条渲染路径上第一个 `useState('')`，用它把表单弄脏。
  const edited = render({ strings: ['s3cret'] })
  assert.ok(edited.text.some((item) => item === 'sync.test.dirty'), '有草稿时那句改成"先保存"')
  assert.equal(edited.text.includes('sync.test.hint'), false, '脏的时候不再说"只读探测"')
  const editedButton = edited.mounted.recorded.find(
    (node) => node.type === 'button' && node.props?.children === 'sync.test.action',
  )
  assert.equal(editedButton.props.disabled, true, '测的是已保存的配置：有草稿就先别测')

  /*
   * 「放弃改动」只在真有草稿时出场：没改动时它是一枚永远按不动的按钮，占着主动作旁边那一格却什么
   * 都做不了（旁边的「未保存」已经把这个状态说出来了）。三枚同处一条动作行，读起来是同一件事的三个
   * 状态：能存（保存可点）、存了才能测（测试连接灰着）、不想存就退回去（放弃改动）。
   *
   * 反事实：去掉那个 `dirty &&`（无条件画），第一条立刻红。
   */
  assert.ok(edited.text.some((item) => item === 'sync.form.discard'), '有草稿时才摆「放弃改动」')
  const dirtyRow = edited.mounted.recorded.find(
    (node) =>
      node.props?.className === 'dsm-controls' && strings(node.props?.children).includes('sync.form.discard'),
  )
  assert.ok(dirtyRow !== undefined, '「放弃改动」在一条动作行里')
  const dirtyRowText = strings(dirtyRow.props?.children)
  assert.ok(
    dirtyRowText.includes('save') && dirtyRowText.includes('sync.test.action'),
    `与「保存」「测试连接」同处那一条，实际：${JSON.stringify(dirtyRowText)}`,
  )

  // 点一下按钮：打的是 `/sync?mode=test`（端点写错的话这一条会红——结论行本身是宿主回的，测不到它）。
  const calls = []
  const clicked = render({
    fetch: async (url) => {
      calls.push(String(url))
      return { ok: true, status: 200, text: async () => JSON.stringify({ mode: 'test', code: 'ok' }) }
    },
  })
  const clickable = clicked.mounted.recorded.find(
    (node) => node.type === 'button' && node.props?.children === 'sync.test.action',
  )
  clickable.props.onClick()
  await Promise.resolve()
  assert.deepEqual(calls, ['/dsh-session-manager/api/sync?mode=test'], '按钮打的就是那个只读探测端点')

  const unreachable = outcomeOf({
    mode: 'test',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    code: 'unreachable',
    status: 0,
    namespaceExists: false,
    machines: [],
    entries: 0,
    detail: 'fetch failed',
    username: null,
    hasPassword: false,
  })
  assert.ok(
    unreachable.text.some((item) => item === 'sync.test.unreachable:{"detail":"fetch failed"}'),
    '连不上时把原始原因原样带出来',
  )
})

test('客户端产物：同步预览三张表的状态列只放短标签，整句解释挂在 title 上', { skip }, () => {
  // 两次真实事故（都是用户截图报的）：一是动作列沿用导入预览那 60px，而它装的是「本机有、远端没有」
  // 这种短语（实测 110px，en 158px），nowrap 直接画到后面那一列的会话名上；二是「这次不动」那一段
  // 把状态与会话名拼成同一句同色同号的文字（原来的 `syncNote`），三行读下来分不出哪个是状态、哪个
  // 是会话。现在三张表一个标准：状态列放短标签、会话单独一列，整句留在 title 里；列宽与兜底规则在
  // styles.ts（由 test/plugin/styles.test.mjs 钉住）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [{ id: 'w1', path: '/home/u/dev/x', title: '测试项目', sessionIds: [] }],
  }
  const response = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [
        {
          id: 'session-a',
          machine: 'robot-b',
          bytes: 100,
          action: 'create',
          code: 'missing',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
      ],
      push: [
        { id: 'session-b', bytes: 200, action: 'upload', code: 'missing', cwd: '/home/u/dev/x' },
        { id: 'session-c', bytes: 300, action: 'update', code: 'local-ahead', cwd: '/home/u/dev/x' },
        { id: 'session-d', bytes: 400, action: 'skip', code: 'diverged', machine: 'robot-b', cwd: '/home/u/dev/x' },
      ],
      pullIds: ['session-a'],
      pushIds: ['session-b', 'session-c'],
      bytesIn: 100,
      bytesOut: 500,
      localCount: 4,
      remoteCount: 1,
      machines: ['robot-b'],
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
  // 顺序：外壳的错误 → 同步页的 sync（那份计划）→ 弹窗开关（种成 'plan'，计划表只在弹窗里画）。
  const mounted = mount({ state, panel: 'sync', nulls: [null, response, 'plan'] })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)

  // 两张表都带上"同步预览"这个变体类：列宽由它自己那条规则给（styles.ts 的 .dsm-syncPlanTable）。
  const tables = mounted.recorded.filter((node) => node.type === 'table')
  assert.equal(
    tables.filter((node) => String(node.props?.className).includes('dsm-syncPlanTable')).length,
    3,
    '拉取与推送那两张表、还有「这次不动」那张表都要带变体类，否则列宽还是导入预览那 60px',
  )
  assert.ok(
    tables.some((node) => String(node.props?.className).includes('dsm-keptTable')),
    '「这次不动」也是一张表（状态一列、会话一列、远端机器一列），不是一整行说明',
  )
  const keptHeaders = mounted.recorded
    .filter((node) => node.type === 'th' && node.props?.children === 'table.machine')
    .length
  assert.equal(keptHeaders, 1, '那张表的第三列表头是「远端机器」')
  // 分组之后路径只在组头说一次：三张表里都不该再有 cwd 列（这一页上也没有别的表会用到它）。
  assert.equal(
    mounted.recorded.filter((node) => node.type === 'th' && node.props?.className === 'dsm-colCwd').length,
    0,
    '同步预览的表里不再有 cwd 列——路径去组头了',
  )

  // 三段的段头是 `h3.dsm-planHead`（标题 + 条数药丸），不再是与正文同档的一行 `.dsm-hint`——"三段之间
  // 看不出分界"就是从那儿来的（用户报的）。结构差别得在产物里钉住，不然改样式时很容易又退回 `p`。
  const heads = mounted.recorded.filter((node) => node.type === 'h3' && node.props?.className === 'dsm-planHead')
  assert.equal(heads.length, 3, '会拉取 / 会推送 / 两边都有、这次不动 各一个段头')
  assert.deepEqual(
    heads.map((node) => strings(node)[0]),
    ['sync.pullHead', 'sync.pushHead', 'sync.keptHead'],
    '段头只放标题，条数由药丸说',
  )
  assert.deepEqual(
    heads.map((node) => strings(node).at(-1)),
    ['list.sessionsInDir:{"count":1}', 'list.sessionsInDir:{"count":2}', 'list.sessionsInDir:{"count":1}'],
    '药丸里的条数与会话列表同一句（list.sessionsInDir），数是这一段真正会做的条数',
  )
  assert.equal(
    mounted.recorded.some(
      (node) =>
        node.type === 'p' &&
        ['sync.pullHead', 'sync.pushHead', 'sync.keptHead'].includes(String(node.props?.children)),
    ),
    false,
    '段头不再是 .dsm-hint 那一行（那正是"和正文分不出"的写法）',
  )

  // 动作列：看得见的是动词，整句在 title 里。两样分在两层节点上（官方 `Tag` 不收 title，提示在外层
  // span 上），所以读 `recordedTagPairs()` 那一组。
  const tagOf = (visible, title) => recordedTagPairs(mounted.recorded).find((item) => item.text === visible && item.title === title)
  assert.ok(tagOf('sync.tag.pull', 'sync.why.missingPull'), '拉取那张表的标签是「拉取」，整句在 title 上')
  assert.ok(tagOf('sync.tag.push', 'sync.why.missingPush'), '推表新推的那颗是「推送」')
  assert.ok(tagOf('sync.tag.repush', 'sync.why.localAhead'), '本机领先的那颗是「重推刷新」')
  assert.ok(
    recordedTagPairs(mounted.recorded).some(
      (item) => item.text === 'sync.tag.diverged' && String(item.title).startsWith('sync.why.diverged'),
    ),
    '「这次不动」那颗是「两边各自写过」，整句（带机器名）在 title 上',
  )

  // 整句不许再当可见文字（它会把邻居那一列压掉；挤在同一句里还会让状态与会话名分不出来）。
  assert.equal(text.includes('sync.why.missingPush'), false, '动作列不再放整句')
  assert.equal(text.includes('sync.why.missingPull'), false)
  assert.equal(text.includes('sync.why.diverged'), false, '「这次不动」也不再整句可见')
  assert.equal(
    text.some((item) => String(item).includes('sync.why.diverged') && String(item).includes('session-d')),
    false,
    '状态与会话名不许挤在同一个文本节点里——那正是分不出两者的原因',
  )
  assert.ok(text.includes('session-d'), '会话名照旧是那一行看得见的文字')

  // 计划还没回来的那一段：弹窗开着、正文是"正在预览…"，确认禁用（别让上一次那份计划冒充这一次的）。
  const waiting = mount({ state, panel: 'sync', nulls: [null, response, 'plan', 'plan'] })
  const waitingRecorded = waiting.recorded
  const waitingText = strings(waiting.registrations[0].component(waiting.registrations[0].registration.inject()))
  assert.ok(waitingText.includes('dialog.previewing'), '计划在路上时正文是"正在预览…"')
  assert.equal(
    waitingText.some((item) => String(item).startsWith('sync.planWork')),
    false,
    '计划路上的那一段不摆旧计划（上次那份的表会被当成这次的）',
  )
  assert.equal(
    primaryOf(waitingRecorded).props.disabled,
    true,
    '计划没到手时确认按钮禁用——这一条靠 ConfirmDialog 的 planning，同步页不给 disabled',
  )
})

test('客户端产物：会拉取那张表分得清「拉一条新的」与「覆盖本机那份」；空白会话只在正文里报一句', { skip }, () => {
  /*
   * 两条新标准都要在界面上看得出来：
   *   - 「会拉取」里现在混着两种事：从无到有拉一条（本机没有它）与**覆盖本机那份**（本机有，但它更
   *     新）。两者都往本机落内容，但后者会把本机已有的东西换掉，所以标签得分开，整句挂在 title 上；
   *   - 空白会话没有内容可同步，逐条列出来只是把三张表撑长：只在正文里报一句条数。
   * 顺带钉住"旧宿主回的响应里没有 blank 这个字段"也不许把渲染弄崩。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [{ id: 'w1', path: '/home/u/dev/x', title: '测试项目', sessionIds: [] }],
  }
  const response = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [
        {
          id: 'session-new',
          machine: 'robot-b',
          bytes: 100,
          action: 'create',
          code: 'missing',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
        {
          id: 'session-replace',
          machine: 'robot-b',
          bytes: 200,
          action: 'replace',
          code: 'remote-newer',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
      ],
      push: [
        { id: 'session-forked', bytes: 300, action: 'update', code: 'local-newer', machine: 'robot-b', cwd: '/home/u/dev/x' },
      ],
      blank: ['session-blank-1', 'session-blank-2'],
      pullIds: ['session-new', 'session-replace'],
      pushIds: ['session-forked'],
      bytesIn: 300,
      bytesOut: 300,
      localCount: 5,
      remoteCount: 3,
      machines: ['robot-b'],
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
  const mounted = mount({ state, panel: 'sync', nulls: [null, response, 'plan'] })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)
  // 同上一张表：可见文字在官方 `Tag` 上、整句提示在外层 span 上，读 `recordedTagPairs()` 那一组。
  const tagOf = (visible, title) => recordedTagPairs(mounted.recorded).find((item) => item.text === visible && item.title === title)

  assert.ok(tagOf('sync.tag.pull', 'sync.why.missingPull'), '从无到有那条照旧是「拉取」')
  // 覆盖本机那份：标签说的是动作，title 说清"谁更新、会拿谁换掉本机这份"。
  assert.ok(tagOf('sync.tag.replace', 'sync.why.replaceNewer'), '覆盖那条挂「覆盖本机」+ 它自己那句整句')
  assert.ok(tagOf('sync.tag.localNewer', 'sync.why.localNewer'), '分叉里本机更晚那条是「分叉重推」')
  assert.equal(
    recordedTagPairs(mounted.recorded).some(
      (item) => item.text === 'sync.tag.replace' && item.title === 'sync.why.replaceAhead',
    ),
    false,
    '两条覆盖行的整句按各自的码走（这里这条说的是"两边各自写过"）',
  )
  assert.ok(text.includes('session-replace'), '覆盖那条也在「会拉取」那张表里（它同样是往本机落内容）')
  assert.ok(text.includes('sync.pullHead'), '「会拉取」那个段头在')
  assert.ok(
    text.includes('list.sessionsInDir:{"count":2}'),
    '段头药丸里那张表的条数把覆盖那条算进去',
  )
  assert.ok(text.includes('sync.pushHead'), '「会推送」那个段头在')
  assert.ok(
    text.includes('list.sessionsInDir:{"count":1}'),
    '覆盖不是推送：段头药丸里推表只有分叉重推那一条',
  )

  /*
   * 三层各有各的样子（用户截图里说的"区分度不高"就是这三件事原来挤在同一句 14px 里）：
   * 结论一句、加粗；数字与远端是下面那行 12px 脚注；明细是表。
   */
  const verdict = mounted.recorded.find(
    (node) => String(node.props?.className ?? '').startsWith('dsm-planVerdict'),
  )
  assert.ok(verdict !== undefined, '结论单独一行、带 dsm-planVerdict 钩子')
  assert.equal(
    String(verdict.props.children).startsWith('sync.planWork'),
    true,
    '有活干时结论说的是"会拉取 N 条、会推送 M 条"',
  )
  assert.equal(verdict.props.className.includes('dsm-ok'), false, '有活干不染"成功"色')
  const facts = mounted.recorded.find((node) => node.props?.className === 'dsm-hint dsm-planFacts')
  assert.ok(facts !== undefined, '数字与远端另起一行脚注')
  assert.equal(
    String(facts.props.children?.[0] ?? facts.props.children).startsWith('sync.planFacts'),
    true,
    '脚注说的是"本机 N 条 · 远端 M 条"',
  )

  // 空白会话：只在正文那句脚注里报，id 一个都不许冒出来（那三张表里也不许有它们）。
  // 脚注现在是一条清单（`<li>`）：与结论、数字分得开，不再混成一行同款的灰字。
  const blankLine = mounted.recorded.find(
    (node) => node.type === 'li' && node.props?.children === 'sync.skippedBlank:{"count":2}',
  )
  assert.ok(blankLine !== undefined, '正文里那句"跳过 N 条空白会话"在')
  assert.equal(
    text.some((item) => String(item).includes('session-blank')),
    false,
    '空白会话逐条列出来只会把表撑长',
  )

  // 旧宿主（响应里没有 blank 这个字段）也要能画：缺字段按"一条都没有"处理，不是当场崩。
  const legacy = mount({
    state,
    panel: 'sync',
    nulls: [null, { ...response, plan: { ...response.plan, blank: undefined } }, 'plan'],
  })
  const legacyText = strings(legacy.registrations[0].component(legacy.registrations[0].registration.inject()))
  assert.equal(
    legacyText.some((item) => String(item).startsWith('sync.skippedBlank')),
    false,
    '没有 blank 字段就不画那一句',
  )
  assert.ok(legacyText.includes('sync.pullHead'), '其余照旧画出来')
})

test('客户端产物：同步三张表挂会话列表那套类型标签（本机没有那条就不挂）', { skip }, () => {
  /*
   * 计划行只带 id、标题与体积，类型（空白 / 子智能体 / 已归档 / 活着的）得从 `/state` 那份会话清单取。
   * 判据与会话列表**同一套**（`sessionTags()` → `sessionFilter.hasAttribute()`），标签键与说明键也
   * 是同一套——两处各算一份的话，同一条会话在两个页面上会被挂上不同的标签。
   *
   * 「会拉取」里新建的那些本机还没有，挂不出类型（那是"还没落到本机"，不是"它什么类型都不是"）。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [
      {
        id: 'session-forked',
        title: '分叉那条',
        cwd: '/home/u/dev/x',
        createdAt: 1,
        dir: '/home/u/.dsh/sessions/x/session-forked',
        bytes: 300,
        files: [],
        origin: 'subagent',
        parentSession: 'session-a',
      },
      {
        id: 'session-replace',
        title: '本机这条',
        cwd: '/home/u/dev/x',
        createdAt: 2,
        dir: '/home/u/.dsh/sessions/x/session-replace',
        bytes: 200,
        files: [],
        archived: true,
        live: true,
        // 宿主说它"会显示、但谁都没认领"。计划表**不**挂这枚标签（组头已经写着它属于哪个目录）。
        ungrouped: true,
      },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/x', title: '测试项目', sessionIds: [] }],
  }
  const response = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [
        {
          id: 'session-replace',
          machine: 'robot-b',
          bytes: 200,
          action: 'replace',
          code: 'remote-newer',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
        {
          id: 'session-new',
          machine: 'robot-b',
          bytes: 100,
          action: 'create',
          code: 'missing',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
      ],
      push: [
        { id: 'session-forked', bytes: 300, action: 'update', code: 'local-newer', machine: 'robot-b', cwd: '/home/u/dev/x' },
      ],
      blank: [],
      pullIds: ['session-replace', 'session-new'],
      pushIds: ['session-forked'],
      bytesIn: 300,
      bytesOut: 300,
      localCount: 2,
      remoteCount: 2,
      machines: ['robot-b'],
    },
    applied: false,
    pulled: [],
    replaced: [],
    pushed: [],
    bytesIn: 0,
    bytesOut: 0,
    registryWritten: false,
    indexWritten: false,
    problems: [],
    takesEffect: 'immediate',
  }
  const mounted = mount({ state, panel: 'sync', nulls: [null, response, 'plan'] })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)
  const typeTagsOf = recordedTagPairs(mounted.recorded)

  // 与会话列表同一套键与同一套说明（`ATTRIBUTE_TAGS`），文案本身由字典给。
  assert.ok(text.includes('tag.subagent'), '子智能体那条挂「子智能体」')
  assert.ok(text.includes('tag.archived'), '已归档那条挂「已归档」')
  assert.ok(text.includes('tag.live'), '活着的会话也标出来（怎么关掉写在悬浮提示里，那一刻才需要）')
  assert.ok(
    typeTagsOf.some((item) => item.text === 'tag.live' && item.title === 'tag.liveTip'),
    '标签的说明挂在 title 上（与会话列表同一套）',
  )
  // 一条会话能挂几枚挂几枚（已归档 + 活着的两条都真）：本机那两条一共三枚标签，**新建那条一枚都没有**。
  const typeTags = ['tag.subagent', 'tag.blank', 'tag.archived', 'tag.live']
  assert.deepEqual(
    text.filter((item) => typeTags.includes(item)).sort(),
    ['tag.archived', 'tag.live', 'tag.subagent'],
    '只有本机已有的那两条挂得上类型：「会拉取」里新建的那条本机还没有',
  )
  // 「未分组」不在计划表里挂：组头已经写着这条属于哪个目录。
  assert.equal(text.includes('list.ungrouped'), false, '计划表不重复挂「未分组」')
  // 类型标签与名字同占一格（会话列表那套 `.dsm-rowLabel` 排布）。
  assert.ok(
    mounted.recorded.some((node) => String(node.props?.className) === 'dsm-rowLabel'),
    '名字与标签同占一格',
  )
})

test('客户端产物：同步预览三张表按项目分组，路径只在组头上说一次', { skip }, () => {
  // 为什么分组：一次整库同步的计划里同一个目录会连着出现十几条，逐行印一遍同样的路径只是把人绕进去，
  // 还从会话名那一列扣宽度。分组键的规则在 src/client/operations/sync/syncGroups.ts（test/client/operations/sync/syncGroups.test.ts 逐条钉
  // 着），这里只管"组画出来没有、路径是不是只出现在组头、行里还剩下什么"。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [],
    // 注册表顺序刻意是 beta 在前：组的次序跟着它走（与列表那边同一套），不是按路径排序。
    workspaces: [
      { id: 'w2', path: '/home/u/dev/beta', title: '测试项目', sessionIds: [] },
      { id: 'w1', path: '/home/u/dev/alpha', title: '会话管理', sessionIds: [] },
    ],
    // 只给 beta 一个身份：alpha 那一组照旧显示本机路径，两边的画法在同一个用例里对照着看。
    repos: { '/home/u/dev/beta': 'github.com/he0119/beta' },
  }
  const response = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [
        { id: 'session-5', machine: 'robot-b', bytes: 100, action: 'create', code: 'missing', fromCwd: '/home/b/dev/x', toCwd: '/home/u/dev/beta' },
        { id: 'session-6', machine: 'robot-b', bytes: 100, action: 'create', code: 'missing', fromCwd: '/home/b/dev/alpha', toCwd: '/home/u/dev/alpha' },
        // 远端那条会话本来就没有 cwd：它落 _no-cwd，归"没有 cwd"那一组。
        { id: 'session-7', machine: 'robot-b', bytes: 100, action: 'create', code: 'missing' },
        // 没动的那两类：缺映射（本机没有那个项目，组头给远端路径）、目标目录不存在（本机路径）。
        { id: 'session-8', machine: 'robot-map', bytes: 100, action: 'skip', code: 'no-mapping', fromCwd: '/home/b/dev/zzz' },
        { id: 'session-9', machine: 'robot-b', bytes: 100, action: 'skip', code: 'missing-target', fromCwd: '/home/b/dev/w', toCwd: '/home/u/dev/gone' },
      ],
      push: [
        { id: 'session-1', bytes: 200, action: 'upload', code: 'missing', cwd: '/home/u/dev/alpha' },
        { id: 'session-2', bytes: 200, action: 'upload', code: 'missing', cwd: '/home/u/dev/beta' },
        // 本机这条也没有 cwd：同样归"没有 cwd"那一组（推的那一侧）。
        { id: 'session-3', bytes: 200, action: 'upload', code: 'missing' },
        { id: 'session-4', bytes: 200, action: 'upload', code: 'missing', cwd: '/home/u/dev/alpha' },
        { id: 'session-10', bytes: 200, action: 'skip', code: 'remote-ahead', machine: 'robot-c', cwd: '/home/u/dev/alpha' },
      ],
      pullIds: ['session-5', 'session-6', 'session-7'],
      pushIds: ['session-1', 'session-2', 'session-3', 'session-4'],
      bytesIn: 300,
      bytesOut: 800,
      localCount: 4,
      remoteCount: 3,
      machines: ['robot-b', 'robot-c'],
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
  const mounted = mount({ state, panel: 'sync', nulls: [null, response, 'plan'] })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)

  // 每个项目一条组头（横跨整行的 th），三张表各自成组：拉取 3 组（beta / alpha / 没有 cwd）、
  // 推送 3 组、没动 3 组（alpha / 远端 zzz / 本机 gone）。
  const heads = mounted.recorded.filter((node) => String(node.props?.className) === 'dsm-planGroupHead')
  assert.equal(heads.length, 9, '三张表各自按项目分组，一共 9 条组头')
  assert.ok(
    heads.every((head) => head.type === 'th' && head.props?.scope === 'colgroup' && Number(head.props?.colSpan) >= 2),
    '组头是一行跨列的 th（不是普通 <td>，读屏要能听出它领着一个列组）',
  )
  const headText = heads.map((head) => strings(head))
  const headOf = (index) => headText[index] ?? []
  // 组头只摆名字（与列表那边同一份称呼规则）：这一组有身份，身份与本机路径都在名字那一格的悬浮提示里。
  assert.deepEqual(
    headOf(0).filter((item) => item === '测试项目' || item === 'github.com/he0119/beta'),
    ['测试项目'],
    '有项目身份的工作区：组头只有标题，身份不进可见文字',
  )
  const groupTips = () =>
    mounted.recorded
      .filter((node) => isComponentType(node.type) && typeNameOf(node.type) === 'Hint')
      .map((node) => node.props?.text)
      .filter((text) => typeof text === 'string')
  assert.ok(
    groupTips().includes('github.com/he0119/beta\n/home/u/dev/beta'),
    '身份与本机路径都在那一格的悬浮提示里（同一个仓库的两个克隆靠路径区分）',
  )
  assert.ok(
    recordedTagPairs(mounted.recorded).some((item) => item.tone === 'neutral' && item.title === 'github.com/he0119/beta'),
    '弹窗里也挂同一枚主机标签（标签自己的提示给全整条身份）',
  )
  assert.deepEqual(
    headOf(1).filter((item) => item === '会话管理' || item === '/home/u/dev/alpha'),
    ['会话管理'],
    '没有身份的目录也只剩标题——路径同样退到悬浮提示里',
  )
  assert.ok(groupTips().includes('/home/u/dev/alpha'), '没有身份时悬浮提示给的就是本机路径')
  assert.ok(headOf(2).includes('list.noCwdGroup'), '没有 cwd 的那一组照旧自成一组建在最后')
  assert.ok(
    text.includes('list.sessionsInDir:{"count":2}'),
    '组头报这一组几条（alpha 在推送那张表里两条），与列表那边的说法同一句',
  )

  // 组内保持计划给的顺序（不重排）：推送那张表里 alpha 那一组是 session-1、session-4。
  const rowIds = mounted.recorded
    .filter((node) => String(node.props?.className) === 'dsm-rowId')
    .map((node) => node.props?.children)
  assert.deepEqual(
    rowIds,
    ['session-5', 'session-6', 'session-7', 'session-2', 'session-1', 'session-4', 'session-3', 'session-10', 'session-8', 'session-9'],
    '拉取那张表按目标目录分组、推送那张表按本机目录分组、没动按各自那一边分组；组内顺序就是计划给的顺序',
  )

  // 路径只在组头：拉取行的来源路径不许再当可见文字，它退到那一行的悬浮提示里（只有真的改写过才补）。
  assert.equal(text.includes('/home/b/dev/x'), false, '来源路径不再逐行印一遍')
  const tips = mounted.recorded
    .filter((node) => isComponentType(node.type) && typeNameOf(node.type) === 'Hint')
    .map((node) => {
      const kid = Array.isArray(node.props?.children) ? node.props.children[0] : node.props?.children
      return String(kid?.props?.className ?? '').includes('dsm-rowId') ? String(node.props?.text) : null
    })
    .filter((text) => text !== null)
  assert.equal(
    tips[0],
    'session-5\ncwd.rewritten:{"from":"/home/b/dev/x","to":"/home/u/dev/beta"}',
    '改写过的拉取行在悬浮提示里说清从哪到哪',
  )
  assert.equal(tips[2], 'session-7', '本来就没有 cwd 的会话没有可改写的来源，提示就只是会话名与 id')
  assert.equal(tips[5], 'session-4', '推送行不补改写（它本来就落在这个项目里）')

  // 缺映射那一组：组头给的是**远端**那条路径（本机根本没有那个项目），行里只剩状态、会话名与机器名。
  assert.deepEqual(
    headOf(7).filter((item) => item === '/home/b/dev/zzz'),
    ['/home/b/dev/zzz'],
    '缺映射的组头是远端路径——那正是要补的那条映射',
  )
  assert.ok(
    mounted.recorded.some((node) => node.props?.children === 'robot-map' && String(node.props?.className) === 'dsm-cwd'),
    '「没动」的第三列放远端机器——缺映射那一行以前在这儿印的是那条路径',
  )
  assert.equal(
    text.filter((item) => item === '/home/b/dev/zzz').length,
    1,
    '那条远端路径只在组头上出现一次（行里不再重复它）',
  )
})

test('客户端产物：同步独占「同步」分页，传输页不再有那张同步卡片', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 2 },
    sessions: [],
    workspaces: [],
  }
  // 分页各自渲染一次：假钩子不点页签，所以「哪一页上有哪张卡片」只能这样量。
  const syncText = strings(
    (() => {
      const mounted = mount({ state, panel: 'sync' })
      return mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    })(),
  )
  const transferText = strings(
    (() => {
      const mounted = mount({ state, panel: 'transfer' })
      return mounted.registrations[0].component(mounted.registrations[0].registration.inject())
    })(),
  )
  assert.ok(syncText.includes('sync.title'), '「同步」分页上要有同步卡片')
  assert.ok(syncText.includes('sync.action'), '且带着同步按钮（配置在，按钮就在）')
  assert.ok(!transferText.includes('sync.title'), '传输页上不该再有同步卡片')
  assert.ok(!transferText.includes('sync.action'), '传输页上不该再有同步按钮')
})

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

test('客户端产物：会写入磁盘的四个动作各自只有一个入口，预览不占页面按钮', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 1, files: [] }],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const panelText = (panel) => {
    const mounted = mount({ state, panel })
    return strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  }
  const manage = panelText('manage')
  const importPanel = panelText('import')
  const sync = panelText('sync')

  // 页面上只剩"那个动作"本身；`dialog.previewing`（"正在预览…"）只该出现在开着的弹窗里，页面上一律没有。
  for (const text of [manage, importPanel, sync]) {
    assert.equal(text.includes('dialog.previewing'), false, '关着弹窗时页面上不该有"正在预览…"')
  }
  assert.ok(manage.includes('manage.delete.action'), '「会话」页的写入口是「删除所选」')
  // 迁移并进同一页之后，它那枚「迁移」也在这条动作行上（写入发生在它自己的弹窗里）。
  assert.ok(manage.includes('migrate.action'), '「会话」页的动作行上还有「迁移」')
  assert.ok(importPanel.includes('import.action'), '导入那面的写入口是「导入」')
  assert.ok(sync.includes('sync.action'), '同步的写入口是「同步」')
})

test('客户端产物：删除弹窗摆出清单与备份位置，计划不 ok 时确认按钮禁用', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [] },
      { id: 's-9', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 1024, files: [], origin: 'subagent', hidden: 'subagent', parentSession: 's-1' },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const planOf = (ok) => ({
    mode: 'plan',
    ok,
    preview: {
      ok,
      problems: ok ? [] : ['s-9 还活在宿主内存里'],
      entries: [
        { id: 's-1', createdAt: 5, dir: '/home/u/.dsh/sessions/alpha/s-1', files: [], bytes: 2048, live: false },
        { id: 's-9', createdAt: 4, dir: '/home/u/.dsh/sessions/alpha/s-9', files: [], bytes: 1024, live: true, via: { id: 's-1' } },
      ],
      files: 0,
      bytes: 3072,
      backupRoot: '/home/u/.dsh/dsh-session-manager/backups',
    },
    applied: false,
    dirsRemoved: 0,
    removedProjectDirs: [],
    verified: false,
    // 计划不 ok 时宿主把 plan.problems 提到顶层（见 web.ts 的删除端点），界面读的就是这一份。
    problems: ok ? [] : ['s-9 还活在宿主内存里'],
    takesEffect: 'restart-required',
  })
  // null 顺序：外壳的 error / 会话页的 busy / error / notice / **pending**（勾选集由 arrays 种）。
  const mounted = (ok) =>
    mount({ state, panel: 'manage', arrays: [['s-1']], nulls: [null, null, null, null, { plan: planOf(ok), error: null }] })
  const render = (ok) => {
    const item = mounted(ok)
    return {
      recorded: item.recorded,
      sets: item.sets,
      text: strings(item.registrations[0].component(item.registrations[0].registration.inject())),
    }
  }

  const good = render(true)
  const dialogs = good.recorded.filter((node) => node.props?.role === 'dialog')
  assert.equal(dialogs.length, 1, '点删除之后页面上只有一个弹窗')
  assert.equal(dialogs[0].props['aria-label'], 'manage.delete.dialogTitle', '标题说的是那个动作')
  // 结论由界面按计划字段拼（宿主只回结构）：删几条、级联几条各一句话。
  assert.ok(
    good.text.some((item) => String(item) === 'manage.delete.plan:{"count":2}'),
    '结论说清这次要删几条',
  )
  const rows = good.recorded.filter(
    (node) => typeof node.type === 'string' && String(node.props?.className).includes('dsm-rowPlan'),
  )
  assert.deepEqual(rows.map((row) => rowParts(row).label), ['s-1', 's-9'], '清单逐条列出会被删的会话')
  assert.deepEqual(rowParts(rows[1]).tags, ['manage.delete.via'], '级联进来的挂「随父删」')
  // 没配同步就不摆「同时删除远端」：这个宿主没有远端可删，摆一个勾不动的选项只是噪音。
  assert.equal(
    good.recorded.some((node) => node.props?.['aria-label'] === 'manage.delete.remote'),
    false,
    '没配同步时没有那枚勾选',
  )
  // 风险确认：主按钮先禁用，勾上「我明白」才按得动（照官方 RiskConfirmation 那套）
  assert.equal(primaryOf(good.recorded).props.disabled, true, '没勾「我明白」之前，确认按钮按不动')
  assert.ok(
    good.text.some((item) => String(item) === 'manage.delete.acknowledge'),
    '弹窗里要写明这一下会发生什么',
  )
  const ack = good.recorded.find(
    (node) => typeof node.type === 'string' && String(node.props?.className).includes('dsm-acknowledge'),
  )
  assert.ok(ack, '那枚「我明白」要画出来（官方 Checkbox）')
  assert.equal(ack.props.checked, false, '默认没勾')
  good.sets.length = 0
  ack.props.onChange()
  assert.equal(good.sets.at(-1)?.value, true, '勾上之后写的是"我明白"（受控状态就这么交出去）')
  assert.ok(strings(cancelOf(good.recorded)).includes('cancel'), '旁边是「取消」')
  // 最小宽度照官方 RiskConfirmation：底栏两枚各挂一个类，尺寸由 styles.ts 钉
  assert.ok(
    String(cancelOf(good.recorded).props.className).includes('dsm-dialogAction'),
    '「取消」挂 .dsm-dialogAction（72px）',
  )
  assert.ok(
    String(primaryOf(good.recorded).props.className).includes('dsm-dialogConfirm'),
    '确认那一枚挂 .dsm-dialogConfirm（136px）',
  )
  // 备份在哪：弹窗里只说"先备份再删、删错了去哪恢复"，不再摆备份目录的绝对路径（那行原来占掉小半屏，
  // 而「撤销」与状态栏的「备份与回滚」都能到同一份）。
  assert.ok(
    good.text.some((item) => String(item) === 'manage.delete.backupTo'),
    '弹窗里要说清删之前会备份',
  )
  assert.equal(
    good.text.some((item) => String(item).includes('dsh-session-manager/backups')),
    false,
    '不再摆备份目录的绝对路径',
  )

  const bad = render(false)
  assert.ok(bad.text.some((item) => String(item) === 's-9 还活在宿主内存里'), '计划里的问题清单照旧摆出来')
  // 区分度：结论一句 + 一块"被标出来"的清单（淡告警底 + 左边细线），每条一行、标题带条数。
  // 原来是一串同色的橙色大段（`.dsm-problems` + 每条 `.dsm-warn`），结论、清单、说明长得一模一样。
  assert.ok(
    bad.recorded.some((node) => String(node.props?.className) === 'dsm-warnBlock'),
    '问题清单要画成一块（与「上次同步」那块同一个类）',
  )
  assert.ok(
    bad.recorded.some((node) => String(node.props?.className) === 'dsm-leftoverRow'),
    '每条问题各占一行（发丝线分隔）',
  )
  assert.equal(
    bad.recorded.some((node) => String(node.props?.className) === 'dsm-problems'),
    false,
    '不再用那串同色的段落',
  )
  assert.ok(
    bad.text.some((item) => String(item) === 'manage.delete.problemsTitle:{"count":1}'),
    '块标题说清有几条',
  )
  assert.equal(primaryOf(bad.recorded).props.disabled, true, '计划不 ok 时确认按钮禁用（不能一边报问题一边让删）')

  // 计划还没回来那一段（弹窗已经被点开、宿主还没答）：正文是"正在预览…"，确认同样禁用——这一格不能
  // 出现"清单还没到手就能按确认"的窗口。
  const waiting = mount({
    state,
    panel: 'manage',
    arrays: [['s-1']],
    nulls: [null, null, null, null, { plan: null, error: null }],
  })
  const waitingRecorded = waiting.recorded
  const waitingText = strings(waiting.registrations[0].component(waiting.registrations[0].registration.inject()))
  assert.ok(waitingText.includes('dialog.previewing'), '计划在路上时正文是"正在预览…"')
  assert.equal(primaryOf(waitingRecorded).props.disabled, true, '计划没到手时确认按钮禁用')
})

test('客户端产物：配了同步时删除弹窗多一枚「同时删除远端」，默认勾上', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    // 配了同步：那枚勾选才有意义（没有远端可删时它整枚不出现，见上一条用例）。
    sync: { url: 'https://dav.example/dav', machineId: 'robot-a', mapping: {} },
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [] }],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const plan = {
    mode: 'plan',
    ok: true,
    preview: {
      ok: true,
      problems: [],
      entries: [{ id: 's-1', createdAt: 5, dir: '/home/u/.dsh/sessions/alpha/s-1', files: [], bytes: 2048, live: false }],
      files: 0,
      bytes: 2048,
      backupRoot: '/home/u/.dsh/dsh-session-manager/backups',
    },
    applied: false,
    dirsRemoved: 0,
    removedProjectDirs: [],
    verified: false,
    problems: [],
  }
  const item = mount({
    state,
    panel: 'manage',
    arrays: [['s-1']],
    nulls: [null, null, null, null, { plan, error: null }],
  })
  const text = strings(item.registrations[0].component(item.registrations[0].registration.inject()))
  const box = item.recorded.find((node) => node.props?.['aria-label'] === 'manage.delete.remote')
  assert.ok(box, '那枚勾选要画出来（官方 Checkbox）')
  assert.equal(box.props.checked, true, '默认勾上：只删本机会让下一次同步把它拉回来')
  assert.ok(text.some((entry) => String(entry) === 'manage.delete.remoteHint'), '勾着时那句说明也在')
  item.sets.length = 0
  box.props.onChange()
  assert.equal(item.sets.at(-1)?.value, false, '取消勾选写的是 false（受控状态就这么交出去）')
})

test('客户端产物：会话包能拖进来——弹窗那一格与整页都是落点', { skip }, () => {
  // 拖进来是最省事的那一步：手上不必先有"打开导入弹窗"这个动作。两个落点（弹窗里那一格、整页）都收在
  // 同一个判定上（logic/fileDrop.ts 的 chooseBundle），这里只核**接没接上事件**。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const page = mount({ state, panel: 'manage' })
  const tree = page.registrations[0].component(page.registrations[0].registration.inject())
  const root = elementsOf(tree).find((node) => String(node.props?.className).includes('dsm-root'))
  assert.ok(root !== undefined, '页面根上挂着落点')
  for (const handler of ['onDragOver', 'onDragEnter', 'onDrop']) {
    assert.equal(typeof root.props[handler], 'function', `页面根接了 ${handler}`)
  }
  // 默认没有拖放进来的东西：那层"松手就导入"的提示不该凭空出现。
  assert.equal(
    page.recorded.some((node) => String(node.props?.className) === 'dsm-dropVeil'),
    false,
    '没在拖文件时没有那层提示',
  )

  // 导入弹窗里那一格：虚线框 + 同样四个处理器（它自己也是一个落点）。
  const dialog = mount({ state, panel: 'import' })
  const dialogTree = dialog.registrations[0].component(dialog.registrations[0].registration.inject())
  const zone = elementsOf(dialogTree).find((node) => String(node.props?.className).includes('dsm-dropZone'))
  assert.ok(zone !== undefined, '导入那一面的文件那一格是落点')
  assert.equal(zone.props['data-over'], 'false', '没在拖的时候不高亮')
  for (const handler of ['onDragOver', 'onDragEnter', 'onDrop']) {
    assert.equal(typeof zone.props[handler], 'function', `那一格接了 ${handler}`)
  }
  // 那一格里仍有"选择文件…"与隐藏的原生 input（拖着不方便时还有那条老路）。
  assert.equal(
    elementsOf(zone).some((node) => node.type === 'button' && strings(node)[0] === 'import.pickFile'),
    true,
    '格子里还有「选择文件…」',
  )
  assert.equal(
    dialog.recorded.filter((node) => node.type === 'input' && node.props?.type === 'file').length,
    1,
    '原生 input 还在（隐藏着），accept 仍由它管',
  )
})

test('客户端产物：导入那一面没有第二张列表（筛选条、分组、勾选框都不在里面）', { skip }, () => {
  // 这一条是那次返工的理由：原来「导出 / 导入」那一面把列表又画了一遍——6 颗筛选芯片、搜索框、按目录
  // 分组、每行一个勾选框，而勾选集与外面那份是同一个。导入只需要回答"哪个包、落到哪"，所以那一面里
  // 连一行会话都不该有。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 1, dir: '/home/u/dev/alpha', bytes: 10, files: [] },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  const mounted = mount({ state, panel: 'import' })
  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  const classes = mounted.recorded.map((node) => String(node.props?.className ?? ''))
  for (const [cls, what] of [
    ['dsm-filterTrigger', '类别筛选'],
    ['dsm-search', '搜索框'],
    ['dsm-rowManage', '会话行'],
    ['dsm-groupHead', '组头'],
    ['dsm-list', '列表框'],
  ]) {
    assert.equal(
      classes.some((item) => item.split(/\s+/).includes(cls)),
      false,
      `导入那一面里不该有${what}（那是列表的活）`,
    )
  }
  // 勾选框一个都不该有：这一面与勾选无关（勾选在列表那边，导出直接用它）。
  assert.equal(
    mounted.recorded.filter((node) => node.type === 'input' && node.props?.type === 'checkbox').length,
    0,
    '导入那一面没有任何勾选框',
  )
})

test('客户端产物：导入弹窗里摆的是那张预览表，全是跳过时确认按钮禁用', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [{ id: 'w1', path: '/home/u/dev/beta', title: '工作区乙', sessionIds: [] }],
  }
  const planOf = (action) => ({
    mode: 'plan',
    ok: true,
    problems: [],
    entries: [
      { id: 's-1', action, dir: '/home/u/.dsh/sessions/beta/s-1', fromCwd: '/home/u/dev/alpha', toCwd: '/home/u/dev/beta', files: [{ name: 'a.log', bytes: 10 }] },
    ],
    created: [],
    rehomed: [],
    bytes: 10,
  })
  /** 同一条计划，但包里带着附件对象：一个本机没有（会写）、一个这个宿主写不进去。 */
  const withAttachments = (action) => ({
    ...planOf(action),
    attachments: [
      { id: `sha256:${'a'.repeat(64)}`, kind: 'image', bytes: 64425, action: 'create' },
      { id: `sha256:${'b'.repeat(64)}`, kind: 'file', bytes: 120, action: 'unavailable' },
    ],
    attachmentAdds: 1,
    attachmentBytes: 64425,
  })
  // null 顺序：外壳的 error / 导入面的 file / payload / **pending**（空串那一个是导入目标目录）。
  const mounted = (action, plan = planOf(action)) =>
    mount({
      state,
      panel: 'import',
      strings: ['/home/u/dev/beta'],
      nulls: [null, null, null, { plan, error: null }],
    })
  const render = (action, plan) => {
    const item = mounted(action, plan)
    return { recorded: item.recorded, text: strings(item.registrations[0].component(item.registrations[0].registration.inject())) }
  }

  const create = render('create')
  const table = create.recorded.find(
    (node) => node.type === 'table' && String(node.props?.className).includes('dsm-planTable'),
  )
  assert.ok(table !== undefined, '弹窗里是那张导入计划表（列宽规则也挂在它身上）')
  assert.ok(create.text.some((item) => String(item).startsWith('import.planSummary')), '表头那句话照旧在')
  assert.equal(primaryOf(create.recorded).props.children, 'import.apply', '确认按钮走「确认导入」那一条')
  assert.equal(primaryOf(create.recorded).props.disabled, false, '有会创建的条目时确认可用')

  const skip = render('skip')
  assert.ok(
    skip.recorded.some((node) => node.type === 'table'),
    '全是跳过时表还在（要看得到"为什么跳过"）',
  )
  assert.equal(primaryOf(skip.recorded).props.disabled, true, '一条都不会创建时确认按钮禁用')

  // 包里有附件对象：正文多一句说清有几个、多大、其中几个本机没有；写不进去的那几个也要点名。
  const attached = render('create', withAttachments('create'))
  assert.ok(
    attached.text.some(
      (item) => String(item).startsWith('import.planAttachments') && String(item).includes('63.0 KB'),
    ),
    '附件那几个数字要写出来（对象总字节，不是"这次会写的那些"）',
  )
  assert.ok(
    attached.text.some((item) => String(item).includes('import.planAttachmentsUnavailable')),
    '这个宿主写不进去的那几个要如实说（否则用户以为图也导进来了）',
  )

  // 一条会话都不建、只有附件要补：确认按钮**可用**——这正是"图挂了，重导同一个包补上"那条路。
  const repair = render('skip', withAttachments('skip'))
  assert.equal(primaryOf(repair.recorded).props.disabled, false, '只有附件要补时确认按钮可用')
})

test('客户端产物：回滚弹窗先摆动作清单再确认（清单就是那次真实写入的形状）', { skip }, () => {
  const backup = {
    dir: '/home/u/.dsh/dsh-session-manager/backups/2026-10-03T08-00-00',
    createdAt: '2026-10-03T08:00:00.000Z',
    sessions: 2,
    artifacts: 0,
    kind: 'migrate',
    from: '/home/u/dev/alpha',
    to: '/home/u/dev/beta',
  }
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  // null 顺序：外壳的 error / 备份页的 error / busy / **dialog**（备份清单由第一个数组种）。
  const item = mount({
    state,
    panel: 'backup',
    arrays: [[backup]],
    nulls: [
      null, null, null,
      {
        backup,
        plan: {
          mode: 'plan',
          dryRun: true,
          actions: ['把 s-1 搬回 /home/u/dev/alpha', '还原注册表'],
          restoredFiles: 0,
          restoredArtifacts: 0,
          registryRestored: false,
          backupDir: backup.dir,
          createdAt: backup.createdAt,
          sessions: 2,
          artifacts: 0,
          takesEffect: 'restart-required',
        },
        error: null,
      },
    ],
  })
  const text = strings(item.registrations[0].component(item.registrations[0].registration.inject()))
  // 两层：外面那层是备份清单（宽弹窗，一直开着），点「回滚」在它里面再开一层确认弹窗——仍然没有
  // "先看回滚动作、再确认"那两步。
  const dialogs = dialogsOf(item.recorded)
  assert.equal(dialogs.length, 2, '清单那一层 + 回滚确认那一层')
  assert.equal(dialogs[0].props['aria-label'], 'backup.title', '外面那层是备份清单')
  assert.equal(topDialog(item.recorded).props['aria-label'], 'backup.rollback.dialogTitle', '里面那层说的是那个动作')
  assert.ok(text.some((item) => String(item).startsWith('backup.rollback.actions')), '那句"以下是回滚会做的 N 个动作"照旧在')
  assert.ok(text.some((item) => String(item) === '把 s-1 搬回 /home/u/dev/alpha'), '动作清单逐条摆出来')
  assert.deepEqual(
    strings(cancelOf(item.recorded)).concat(strings(primaryOf(item.recorded))),
    ['cancel', 'backup.rollback.confirm'],
    '底部是「取消 / 确认回滚」',
  )
})

test('客户端产物：备份清单认三种来源——迁移/删除/覆盖前，后两种点「恢复」', { skip }, () => {
  // 同步把本机那份换掉之前也要备份（`kind: 'replace'`）。它与删除留下的那份**行为一样**（搬回目录、
  // 注册表照旧），但与迁移那份不同（迁移要连注册表一起还原）。清单里那颗标签与那个动作按钮都要跟着走，
  // 不然用户面对一份"同步覆盖前"的备份会以为按下去会把工作区登记也一起改回去。
  const backupOf = (kind, stamp) => ({
    dir: `/home/u/.dsh/dsh-session-manager/backups/${stamp}`,
    createdAt: `${stamp.slice(0, 10)}T08:00:00.000Z`,
    sessions: 1,
    artifacts: 0,
    kind,
  })
  const backups = [
    { ...backupOf('migrate', '2026-10-03T08-00-00'), from: '/home/u/dev/alpha', to: '/home/u/dev/beta' },
    backupOf('delete', '2026-10-04T08-00-00'),
    backupOf('replace', '2026-10-05T08-00-00'),
  ]
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  // 第一个空数组状态是页面外壳的勾选集（列表常驻），备份清单是第二个。
  const mounted = mount({ state, panel: 'backup', arrays: [[], backups] })
  const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  assert.ok(text.includes('backup.kind.migrate'), '迁移那份的标签照旧')
  assert.ok(text.includes('backup.kind.delete'), '删除那份的标签照旧')
  assert.ok(text.includes('backup.kind.replace'), '同步覆盖前那份要有自己的标签')
  const buttonLabels = mounted.recorded
    .filter((node) => node.type === 'button')
    .map((node) => node.props?.children)
  assert.equal(
    buttonLabels.filter((label) => label === 'backup.restore.action').length,
    2,
    '删除与覆盖前那两份都点「恢复」（只搬目录）',
  )
  assert.equal(
    buttonLabels.filter((label) => label === 'backup.rollback.action').length,
    1,
    '只有迁移那份点「回滚」（连注册表一起还原）',
  )

  // 弹窗里的措辞也跟着来源走：覆盖前那份开的是「恢复」那一套文案。
  const replacing = mount({
    state,
    panel: 'backup',
    arrays: [[], backups],
    nulls: [
      null, null, null,
      {
        backup: backups[2],
        plan: {
          mode: 'plan',
          dryRun: true,
          actions: ['把 s-1 搬回 /home/u/dev/x'],
          restoredFiles: 0,
          restoredArtifacts: 0,
          registryRestored: false,
          backupDir: backups[2].dir,
          createdAt: backups[2].createdAt,
          sessions: 1,
          artifacts: 0,
          takesEffect: 'immediate',
        },
        error: null,
      },
    ],
  })
  // 先把树走一遍（`recorded` 只有走过才填上），再找那个弹窗。
  strings(replacing.registrations[0].component(replacing.registrations[0].registration.inject()))
  const dialogs = dialogsOf(replacing.recorded)
  assert.equal(dialogs.length, 2, '清单那一层 + 恢复确认那一层')
  assert.equal(topDialog(replacing.recorded).props['aria-label'], 'backup.restore.dialogTitle', '覆盖前那份开的是「恢复」弹窗')
  assert.deepEqual(
    strings(cancelOf(replacing.recorded)).concat(strings(primaryOf(replacing.recorded))),
    ['cancel', 'backup.restore.confirm'],
    '底部是「取消 / 确认恢复」',
  )
})

// ---- 「要不要重启」怎么摆 ----
//
// 这一句曾经跟「已拉取 N 条…」拼成同一个字符串、画在**绿色**成功横幅里，于是"需要重启"与"不需要重启"
// 共用一块绿底，读的人分不出哪句是坏消息；文案本身也长到要分两行。现在的标准是：
//   - **只在坏消息时说话**：宿主自己接住时一个字都不说；
//   - 结论单独一条 warn 横幅，不跟绿色横幅同层；
//   - 真要重启时，预览弹窗里就提前说（判据由宿主随响应给，见 test/plugin/web.test.ts 与 src/web.ts）。

test('客户端产物：需要重启的结论在弹窗正文中单独显示，预览弹窗里提前说，不需要重启时一句都不摆', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const entry = {
    id: 'session-a',
    machine: 'robot-b',
    bytes: 100,
    action: 'create',
    code: 'missing',
    fromCwd: '/home/b/dev/x',
    toCwd: '/home/u/dev/x',
  }
  const base = {
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [entry],
      push: [],
      pullIds: ['session-a'],
      pushIds: [],
      bytesIn: 100,
      bytesOut: 0,
      localCount: 0,
      remoteCount: 1,
      machines: ['robot-b'],
    },
    applied: false,
    pulled: [],
    pushed: [],
    bytesIn: 0,
    bytesOut: 0,
    registryWritten: false,
    indexWritten: false,
    problems: [],
  }
  /** 预览：库里什么都没有，`takesEffect` 说的是"执行时会不会需要重启"（宿主接口的探测）。 */
  const planned = (takesEffect) => ({ ...base, mode: 'plan', takesEffect })
  /** 应用：真的拉进来一条，`takesEffect` 说的是"刚才那次实际怎样"。 */
  const landed = (takesEffect) => ({
    ...base,
    mode: 'apply',
    applied: true,
    pulled: ['session-a'],
    plan: { ...base.plan, pull: [], pullIds: [] },
    registryWritten: true,
    takesEffect,
  })
  const render = (sync, dialog = null) => {
    const mounted = mount({ state, panel: 'sync', nulls: [null, sync, dialog] })
    return {
      mounted,
      text: strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject())),
    }
  }
  /** 画出某句文案的那个元素：要核"它长什么颜色"就得拿到元素本身，光看文字分不出横幅与段落。 */
  const nodeOf = (mounted, text) => mounted.recorded.find((node) => node.props?.children === text)

  // ① 预览：宿主那头需要重启时，正文里在「确认同步」之前先摆一句（弹窗开着 = 种成 'plan'）。
  const warned = render(planned('restart-required'), 'plan')
  assert.ok(warned.text.includes('effect.plannedRestart'), '预览里就要说"应用后需重启"')
  assert.equal(
    String(nodeOf(warned.mounted, 'effect.plannedRestart').props.className),
    'dsm-warn',
    '事前提示是警告色，不能跟"一切正常"共用一种颜色',
  )

  // 宿主自己接得住时不摆这一句——旧版在这里写"无需重启"，等于每次都说一句话。
  const calm = render(planned('immediate'), 'plan')
  assert.equal(calm.text.includes('effect.plannedRestart'), false, '不需要重启时不提前警告')

  // ② 应用：需要重启时，在弹窗正文里单独显示警告。
  const warnedLanded = render(landed('restart-required'))
  const warning = nodeOf(warnedLanded.mounted, 'effect.restart')
  assert.equal(warning?.props.className, 'dsm-warn')

  // 宿主自己接住时没有横幅：这一次改动已经生效，没有坏消息可说。
  const calmLanded = render(landed('immediate'))
  assert.equal(
    calmLanded.mounted.recorded.some((node) => node.props?.children === 'effect.restart'),
    false,
    '不需要重启时不摆结论（旧版那句"无需重启"只是噪音）',
  )
})

// ---- 同步的进度 ----
//
// 同步是这个插件里唯一"按条走网络"的长动作：整库同步可能是几百次往返、几十秒。宿主按条推事件
// （见 src/web.ts 的 sendEventStream），界面把弹窗正文换成进度条。下面两条分别钉住"进度怎么画"与
// "确认按钮真的接在那条事件流上"。

test('客户端产物：应用时弹窗正文换成进度条（第几条 / 共几条 + 当前那一条）', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const progressOf = (phase, done, total, label) => ({ phase, done, total, id: 's-1', label })
  // 顺序：外壳的错误 → 同步页的 sync / 弹窗开关 / busy / error / notice → **progress**（第 6 个
  // `useState(null)`）。`busy` 种成 'apply'：假钩子不会点按钮，应用那一段只能这样走进去。
  const mounted = mount({
    state,
    panel: 'sync',
    nulls: [null, null, 'apply', 'apply', null, null, progressOf('push', 12, 84, '会话九')],
  })
  const recorded = mounted.recorded
  const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))

  const bar = recorded.find((node) => String(node.props?.className) === 'dsm-progress')
  assert.ok(bar !== undefined, '进度条本体在弹窗正文里')
  assert.equal(bar.props['aria-valuenow'], 13, '正在处理第 13 条（done 是**已经做完**的条数）')
  assert.equal(bar.props['aria-valuemax'], 84, '分母是这一段要做的总条数')
  assert.equal(bar.props['aria-label'], 'progress.push:{"current":13,"total":84}', '可读名就是那句计数')
  const fill = recorded.find((node) => String(node.props?.className) === 'dsm-progressFill')
  assert.equal(fill.props.style.width, `${(13 / 84) * 100}%`, '填充宽度按 13/84 算，不是写死的')
  assert.ok(text.includes('progress.push:{"current":13,"total":84}'), '正文里写清正在推送第几条')
  // 四行的次序与挂钩：那句计数在条**上面**（先读到"第几条"，条只是它的量）；条目那行是 12/18 的三级字、
  // 单行省略（完整名字挂 title），不再用正文档的 `.dsm-rowTitle` 抢在计数前面。
  const block = recorded.find((node) => String(node.props?.className) === 'dsm-progressBlock')
  const kids = (Array.isArray(block?.props?.children) ? block.props.children : [block?.props?.children]).filter(
    (child) => child !== null && child !== undefined && child !== false,
  )
  const textAt = kids.findIndex((child) => String(child?.props?.className) === 'dsm-progressText')
  const barAt = kids.findIndex((child) => child?.props?.total === 84)
  assert.equal(kids[textAt]?.props?.children, 'progress.push:{"current":13,"total":84}', '计数那行单独一块')
  assert.ok(textAt >= 0 && barAt >= 0 && textAt < barAt, '先读"第几条"，再读那条进度条')
  assert.equal(hintOfClass(recorded, 'dsm-progressItem'), '会话九', '条目那行的悬浮提示是完整名字')
  assert.ok(text.includes('会话九'), '当前那一条的标题也在（一条几 MB 的包会在这停一会儿）')
  assert.ok(text.includes('sync.progress.note'), '并说明为什么这里没有「取消」')
  assert.equal(recorded.some((node) => node.type === 'table'), false, '应用时不再画计划表（那张表说的是"将要"）')
  assert.equal(primaryOf(recorded).props.children, 'sync.busy', '确认按钮变成"同步中…"')
  assert.equal(primaryOf(recorded).props.disabled, true, '应用时确认按钮禁用（不能按第二下）')
  /*
   * 应用时「取消」不再是"取消"：那一趟在宿主那边会一直跑到结束，窗口关掉只等于把它挂到后台，所以这一枚
   * 变成「转到后台」并且**可以按**（原来这里禁用，用户只能干看着）。关掉之后进度搬到页面顶上的横幅，
   * 回到这一页还在（见 logic/syncJob.ts 与 ManagerPanel 的说明）。
   */
  assert.notEqual(cancelOf(recorded).props.disabled, true, '应用时这一枚可以按：它只是把窗口收起来')
  assert.equal(cancelOf(recorded).props.children, 'sync.background', '忙碌时它说的是「转到后台」，不是「取消」')

  // 拉取那一段用另一句：两段分母不同，文案得跟着 phase 走。
  const pulling = mount({
    state,
    panel: 'sync',
    nulls: [null, null, 'apply', 'apply', null, null, progressOf('pull', 0, 3, 'session-a')],
  })
  const pullingText = strings(pulling.registrations[0].component(pulling.registrations[0].registration.inject()))
  assert.ok(pullingText.includes('progress.pull:{"current":1,"total":3}'), '拉那一段说「正在拉取」')

  // 还没收到第一条事件（宿主刚起来，什么都没开始报）。
  const preparing = mount({ state, panel: 'sync', nulls: [null, null, 'apply', 'apply'] })
  const preparingText = strings(preparing.registrations[0].component(preparing.registrations[0].registration.inject()))
  assert.ok(preparingText.includes('progress.waiting'), '那一段说"正在读取远端索引…"')
  assert.equal(
    preparing.recorded.some((node) => String(node.props?.className) === 'dsm-progress'),
    false,
    '还不知道总数就不画条（画一条 0/0 的只会让人以为卡住了）',
  )

  /*
   * 算计划那三段（预览就有，应用也先走一遍）：扫本机 / 读远端索引 / 比对内容。
   *
   * `dialog` 与 `busy` 都种成 'plan'：假钩子不会点按钮，预览那一段只能这样走进去。进度事件里的
   * `done` 同样是"已经做完的条数"，所以界面上的第几条是 `done + 1`。
   */
  const phaseOf = (progress) => {
    const mounted = mount({ state, panel: 'sync', nulls: [null, null, 'plan', 'plan', null, null, progress] })
    return {
      mounted,
      text: strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject())),
      bar: mounted.recorded.find((node) => String(node.props?.className) === 'dsm-progress'),
    }
  }

  const scanning = phaseOf({ phase: 'scan', done: 42, total: 85 })
  assert.equal(scanning.bar.props['aria-valuenow'], 43, '扫到第 43 条（done 是已经扫完的条数）')
  assert.equal(scanning.bar.props['aria-valuemax'], 85, '分母是这次要尝试的条目数')
  assert.ok(scanning.text.includes('progress.scan:{"current":43,"total":85}'), '预览时说"正在扫描本机会话"')
  assert.equal(scanning.text.includes('dialog.previewing'), false, '有具体进度就不摆那句静态的「正在预览…」')
  assert.equal(scanning.mounted.recorded.some((node) => node.type === 'table'), false, '计划还没回来，不画表')
  assert.equal(scanning.text.includes('sync.progress.note'), false, '预览阶段还没有东西可覆盖，不摆那句"只增不覆盖"')

  // 读远端索引是一次往返，没有"第几条"可讲（宿主给的分母是 0）：固定一句话，**不摆条**——画一条
  // 1/1 的会让人以为已经做完了，而它其实还在等。
  const remote = phaseOf({ phase: 'remote', done: 0, total: 0 })
  assert.ok(remote.text.includes('progress.remote'), '读远端索引那一段就说"正在读取远端索引…"')
  assert.equal(remote.bar, undefined, '分母是 0 的那一段不画进度条')

  // 认本机仓库身份：每个候选目录一个 git 进程，真机上这一段比前两段加起来还长。
  const matching = phaseOf({ phase: 'repo', done: 4, total: 13 })
  assert.ok(matching.text.includes('progress.repo:{"current":5,"total":13}'), '认仓库时说的是"正在核对本机仓库"')

  // 比对内容：分母是两边都有那些会话的文件数。
  const comparing = phaseOf({ phase: 'compare', done: 7, total: 12 })
  assert.ok(comparing.text.includes('progress.compare:{"current":8,"total":12}'), '比对时说的是"正在比对内容"')
})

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

test('客户端产物：迁移应用之后进度在状态窗里，跑完换成结果页，按「完成」收掉', { skip }, async () => {
  const run = migrationRun({ restart: true })
  // 第一段：计划弹窗。点 footer 里那枚主动作（确认迁移）——用户就是这么走的。
  const planned = run.render()
  primaryOf(planned.el).props.onClick()
  await run.flush()

  // 第二段：状态窗跑着。进度块在正文里，底栏是「转到后台」+ 一枚按不动的动作键。
  run.push('data: {"type":"progress","progress":{"phase":"rewrite","total":253,"done":7,"id":"s-1","label":"会话九"}}\n\n')
  await run.flush()
  const running = run.render()
  assert.equal(dialogsOf(running.el)[0].props['aria-label'], 'run.migrate.running', '标题是「迁移中…」')
  assert.ok(running.text.includes('progress.rewrite:{"current":8,"total":253}'), '正文里写清正在改第几份日志')
  assert.ok(running.text.includes('会话九'), '当前那一条也在')
  assert.ok(running.text.includes('migrate.progress.note'), '并说明中断之后能在「备份」页回退')
  assert.equal(running.text.includes('plan summary'), false, '跑着时不再摆那份计划摘要（它说的是"将要"）')
  const bar = running.el.find((node) => String(node.props?.className) === 'dsm-progress')
  assert.equal(bar.props['aria-valuenow'], 8, '正在改第 8 份日志（done 是**已经做完**的条数）')
  assert.equal(cancelOf(running.el).props.children, 'run.background', '底栏那一枚是「转到后台」')
  assert.equal(primaryOf(running.el).props.disabled, true, '跑着时动作键按不动（不能按第二下）')

  // 第三段：跑完换成结果页——一句话结论、没做到的逐条、要重启才生效那句，底栏只剩「完成」。
  run.push(`data: {"type":"result","result":${JSON.stringify(run.applied)}}\n\n`)
  await run.flush()
  run.end()
  await run.flush()
  const done = run.render()
  assert.equal(dialogsOf(done.el)[0].props['aria-label'], 'run.migrate.done', '标题换成「迁移完成」')
  // 结果页按结构化字段重拼（不摆宿主那段长摘要）：结论、收据、复核各占一行，逐条看得清。
  assert.ok(
    done.text.includes('migrate.done:{"sessions":1,"to":"/home/u/dev/beta"}'),
    '结论那一句说清搬了几条、搬到哪',
  )
  assert.ok(
    done.text.includes('migrate.receipt:{"files":1,"dirs":1}'),
    '收据（改写几个日志、移动几个目录）另起一行',
  )
  assert.ok(done.text.includes(' · verify.pass'), '复核结论跟在收据后面')
  assert.equal(done.text.includes('已迁移 1 条会话。'), false, '不再把宿主那段长摘要原样摆出来')
  assert.ok(done.text.includes('run.problemsTitle:{"count":1}'), '没做到的那些逐条列（1 条）')
  assert.ok(done.text.includes('s-2：这条还在跑，没搬'), '原话照搬，不吞掉是哪一条')
  assert.ok(done.text.includes('effect.restart'), '要重启才生效时在结果页上说')
  assert.equal(done.text.includes('run.error'), false, '成了就不摆那句"没做成"')
  assert.equal(primaryOf(done.el).props.children, 'run.finish', '底栏只剩「完成」')
  assert.equal(cancelOf(done.el), undefined, '结果页上没有第二枚按钮（没有「取消」，也没有「转到后台」）')

  // 按「完成」：结论收走，窗口关掉（下一次进来是面板段，不是这页结果）。
  primaryOf(done.el).props.onClick()
  const after = run.render()
  assert.deepEqual(dialogsOf(after.el), [], '按「完成」之后这一扇窗不在了')
})

test('客户端产物：迁移结果页把没搬的按类别与条数说清，不列会话 id', { skip }, async () => {
  // 结果页不摆宿主那段长摘要（它给工具那一面用）：没搬的那几条按"哪几类、各几条"说，用户据此回
  //「会话」页处理。判据见 .agents/notes/implemented/bug-fix/2026-11-18-results-return-structure-not-prose.md。
  const run = migrationRun()
  run.applied.preview = {
    ...run.applied.preview,
    liveSkipped: [{ id: 's-live-1', createdAt: 1 }],
    strandedSources: [
      {
        workspaceId: 'w1',
        path: '/home/u/dev/alpha',
        title: '工作区甲',
        members: [
          { id: 's-hidden-1', reason: 'subagent' },
          { id: 's-hidden-2', reason: 'archived' },
        ],
      },
    ],
  }
  run.applied.warm = { warmed: 1, failed: 1, unavailable: false, problems: [] }
  run.render()
  primaryOf(run.mounted.recorded).props.onClick()
  await run.flush()
  run.push(`data: {"type":"result","result":${JSON.stringify(run.applied)}}\n\n`)
  await run.flush()
  run.end()
  await run.flush()
  const done = run.render()
  assert.ok(
    done.text.includes('migrate.liveSkipped:{"count":1}'),
    '还在运行的那条单独说一句（重启 DSH 之后再迁一次）',
  )
  assert.ok(
    done.text.includes('migrate.stranded:{"count":2,"reasons":"tag.subagent 1、tag.archived 1"}'),
    '侧边栏不显示的那两条按类别与条数说，不列 id',
  )
  assert.ok(done.text.includes('migrate.warm.failed:{"count":1}'), '标题没补上时说一句"点开一次就有"')
  const flat = done.text.join(' ')
  assert.equal(flat.includes('s-hidden-1'), false, '会话 id 不上结果页（它们留在宿主给工具的摘要里）')
  assert.equal(flat.includes('s-live-1'), false, '同上')
})

test('客户端产物：结果页上那枚「撤销」把用户送到「备份与回滚」', { skip }, async () => {
  // 迁移改过本机的内容，旧的那份在备份里：结果页给的后悔面就是那枚「撤销」，点它先收窗、再开备份那一面。
  const run = migrationRun()
  run.render()
  primaryOf(run.mounted.recorded).props.onClick()
  await run.flush()
  run.push(`data: {"type":"result","result":${JSON.stringify(run.applied)}}\n\n`)
  await run.flush()
  run.end()
  await run.flush()
  const done = run.render()
  const undo = done.el.find((node) => node.type === 'button' && node.props?.children === 'undo.action')
  assert.ok(undo !== undefined, '结果页上有「撤销」')
  undo.props.onClick()
  // 假钩子不改状态，只把"谁被 set 成了什么"记下来：备份那一面（`backup`）与指着的那份备份各收到一次。
  const setValues = run.mounted.sets.map((entry) => entry.value)
  assert.ok(setValues.includes('backup'), '点它之后打开的是「备份与回滚」')
  assert.ok(setValues.includes(run.applied.backupDir), '并且直接指着刚留下的那份备份')
})

test('客户端产物：进度块的段名是一份共用词汇，认不出来的段名退到一句通用的话', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    archiveAvailable: true,
    sessions: [{ id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [] }],
    workspaces: [{ id: 'w1', path: '/home/u/dev/alpha', title: '工作区甲', sessionIds: ['s-1'] }],
  }
  /**
   * 种一条进度事件，把进度块摊成文字与元素。
   *
   * 走的是**归档**那一路（`busy === 'archive'`）：它是这一页上唯一"进度直接画在页面上"的动作，不需要
   * 点按钮就能进那一段。其余几个写入磁盘动作的进度画在状态窗里（`RunDialog`），那一路由上面
   * 「迁移应用之后进度在状态窗里」那条照着点击走一遍。
   */
  const render = (progress) => {
    const mounted = mount({ state, panel: 'manage', arrays: [['s-1']], nulls: manageNulls({ busy: 'archive', progress }) })
    return {
      mounted,
      text: strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject())),
      bar: mounted.recorded.find((node) => String(node.props?.className) === 'dsm-progress'),
    }
  }

  // 共用词汇里的每一段都有一句话（新增一段却忘了配文案时，这里当场红）。
  const wording = {
    scan: 'progress.scan:{"current":5,"total":9}',
    read: 'progress.read:{"current":5,"total":9}',
    pack: 'progress.pack:{"current":5,"total":9}',
    // 附件对象那一段（往包里收 / 往库里落）量的是对象数，与会话那几段分开说。
    attach: 'progress.attach:{"current":5,"total":9}',
    // 核对附件引用那一段量的是会话数（逐条扫日志），与搬对象那条分开说。
    attachScan: 'progress.attachScan:{"current":5,"total":9}',
    backup: 'progress.backup:{"current":5,"total":9}',
    rewrite: 'progress.rewrite:{"current":5,"total":9}',
    move: 'progress.move:{"current":5,"total":9}',
    write: 'progress.write:{"current":5,"total":9}',
    remove: 'progress.remove:{"current":5,"total":9}',
    restore: 'progress.restore:{"current":5,"total":9}',
    archive: 'progress.archive:{"current":5,"total":9}',
    verify: 'progress.verify:{"current":5,"total":9}',
    repo: 'progress.repo:{"current":5,"total":9}',
    compare: 'progress.compare:{"current":5,"total":9}',
    pull: 'progress.pull:{"current":5,"total":9}',
    push: 'progress.push:{"current":5,"total":9}',
    // 补齐那条是逐条走宿主，有分母
    warm: 'progress.warm:{"current":5,"total":9}',
  }
  for (const [phase, expected] of Object.entries(wording)) {
    assert.ok(render({ phase, done: 4, total: 9 }).text.includes(expected), `${phase} 那一段有自己的话`)
  }
  // 没有分母的三段：只说在做什么，**不画条**。
  for (const phase of ['registry', 'remote']) {
    const rendered = render({ phase, done: 0, total: 0 })
    assert.ok(rendered.text.includes(`progress.${phase}`), `${phase} 那一段有固定的一句话`)
    assert.equal(rendered.bar, undefined, `${phase} 没有分母，不画条`)
  }
  // 宿主比界面新时报一段界面还不认识的段名：退到一句通用的话，整块不许消失。
  const unknown = render({ phase: 'future-phase', done: 0, total: 0 })
  assert.ok(unknown.text.includes('progress.working'), '认不出来的段名退到"正在处理…"')
})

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

test('客户端产物：确认同步带着预览给的号码（宿主据此不再重算计划）', { skip }, async () => {
  /*
   * 预览的响应里带着 `planId`，确认那次要原样带回去——少带一次，宿主只能把那份计划从零重算一遍
   * （用户按下确认之后那几秒的空档就是它）。这里把预览的那份响应**种**进 `sync` 状态（顺序见
   * 上面那条用例的 `nulls`），于是弹窗里那份计划就是"刚预览完"的样子，再点确认看它打了什么。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const calls = []
  const plan = {
    ok: true,
    problems: [],
    pull: [],
    push: [],
    pullIds: [],
    pushIds: [],
    blank: [],
    bytesIn: 0,
    bytesOut: 0,
    localCount: 0,
    remoteCount: 0,
    machines: [],
  }
  const planned = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    planId: 'preview-7',
    plan,
    applied: false,
    pulled: [],
    replaced: [],
    pushed: [],
    bytesIn: 0,
    bytesOut: 0,
    registryWritten: false,
    indexWritten: false,
    problems: [],
    takesEffect: 'immediate',
  }
  const result = {
    ...planned,
    mode: 'apply',
    applied: true,
    indexWritten: true,
    planSource: { kind: 'reused' },
  }
  const chunks = [
    'data: {"type":"progress","progress":{"phase":"push","total":2,"done":0,"id":"s-1","label":"一"}}\n\n',
    `data: {"type":"result","result":${JSON.stringify(result)}}\n\n`,
  ]
  let index = 0
  const mounted = mount({
    state,
    panel: 'sync',
    // 位置约定同上一条：`nulls[1]` 是 sync（这里种成刚预览完的那份）、`nulls[2]` 是弹窗开着。
    nulls: [null, planned, 'plan'],
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body })
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/event-stream; charset=utf-8' },
        body: {
          getReader: () => ({
            read: async () =>
              index < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[index++]) } : { done: true },
          }),
        },
        text: async () => '',
      }
    },
  })

  strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  /*
   * 计划与应用同处**一枚**弹窗（不再是"面板上再叠一层确认框"）：种着计划那一段时，树上只该有一枚
   * `role="dialog"`，标题也换成「将要同步」。
   */
  const dialogs = dialogsOf(mounted.recorded)
  assert.equal(dialogs.length, 1, '计划那一段只有一枚弹窗')
  assert.equal(dialogs[0].props['aria-label'], 'sync.dialogTitle', '标题换成「将要同步」')
  primaryOf(mounted.recorded).props.onClick()
  for (let tries = 0; tries < 50 && index < chunks.length; tries += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }

  assert.deepEqual(calls, [
    {
      url: '/dsh-session-manager/api/sync?mode=apply',
      method: 'POST',
      body: JSON.stringify({ planId: 'preview-7' }),
    },
  ])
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

test('客户端产物：迁移应用时宿主报的每条进度都到了状态窗里（事件流 → 界面）', { skip }, async () => {
  /*
   * 上面那条「迁移应用之后进度在状态窗里」是把一条进度喂进去看它怎么画。这一条从另一头补两件事：
   *   1) 请求长什么样——勾中的两条里侧边栏看不见的那条**不该**被送进应用请求（宿主对点名的隐藏会话
   *      一律拒，送进去整次应用就失败），而弹窗里要点名说少带了它；
   *   2) 宿主那条事件流真的接到了界面上：喂进去的进度与结果都出现在状态窗里（同一个假 fetch 边收边记）。
   */
  const run = migrationRun({
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 5, dir: '/home/u/dev/alpha', bytes: 2048, files: [] },
      // 侧边栏看不见的那条：这一页照样能勾（归档 / 删除要它），但迁移那一侧只送看得见的那些。
      { id: 's-2', cwd: '/home/u/dev/alpha', createdAt: 4, dir: '/home/u/dev/alpha', bytes: 1024, files: [], hidden: 'blank' },
    ],
    picked: ['s-1', 's-2'],
    applied: { problems: [] },
  })
  const planned = run.render()
  assert.ok(
    planned.text.some((item) => String(item) === 'migrate.hiddenSkipped:{"count":1}'),
    '勾中的隐藏会话要在弹窗里点名（它不进计划）',
  )
  primaryOf(planned.el).props.onClick()
  await run.flush()

  run.push('data: {"type":"progress","progress":{"phase":"rewrite","total":253,"done":6,"id":"s-1","label":"会话甲"}}\n\n')
  await run.flush()
  const running = run.render()
  assert.ok(
    running.text.includes('progress.rewrite:{"current":7,"total":253}'),
    '宿主报的那条进度原样画在状态窗里（事件流真的接到了界面上）',
  )
  assert.equal(dialogsOf(running.el)[0].props['aria-label'], 'run.migrate.running', '这时候摆的是状态窗')

  run.push(`data: {"type":"result","result":${JSON.stringify(run.applied)}}\n\n`)
  await run.flush()
  run.end()
  await run.flush()
  const done = run.render()
  assert.equal(dialogsOf(done.el)[0].props['aria-label'], 'run.migrate.done', '收尾那条把它换成结果页')
  assert.ok(
    done.text.includes('migrate.done:{"sessions":1,"to":"/home/u/dev/beta"}'),
    '结果页的结论按宿主回的结构化字段拼（不摆那段长摘要）',
  )

  // `/meta` 与 `/state` 是外壳首屏那两条（假钩子把 effect 直接跑了），这里只认应用那一条。
  const landing = run.calls.filter((call) => call.url === '/dsh-session-manager/api/migrate')
  assert.equal(landing.length, 1, '应用只打一次')
  assert.equal(landing[0].method, 'POST')
  assert.equal(landing[0].accept, 'text/event-stream', '界面明说自己要事件流')
  // 源是"勾中且**搬得走**"的那些：s-2 侧边栏看不见（hidden），请求体里不该有它。
  assert.deepEqual(JSON.parse(landing[0].body), {
    mode: 'apply',
    sessionIds: ['s-1'],
    to: '/home/u/dev/beta',
    includeArtifacts: false,
  })
})

test('客户端产物：内容视图没有底部那一行，页头写着正中那一条的位次与总数', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 9, dir: '/home/u/dev/alpha', bytes: 100, files: [] },
    ],
    workspaces: [],
  }
  // `mount` 的 `nulls` 按渲染顺序种给"以 null 初始化的状态"：会话页里排在 `inspecting` 之前的那几个
  // 保持默认。顺序要是变了，这条会在下面第一句上失败，不会静默过（与 `arrays` / `strings` 的种子是
  // 同一套约定）。
  //
  // `inspecting` 用 `manageNulls({ inspecting })` 种；排在它后面的是**迁移那一路**（目标字段的面板 /
  // 手输路径 / 迁移弹窗——它们声明在 `inspecting` 之后，见 ManagePanel.tsx）。再往下一个 null 状态就是
  // 内容视图自己的 `page`：有它页头那行"已读 / 共"才画得出来（假钩子不跑 effect，页不会自己到）。
  const mounted = mount({
    state,
    panel: 'manage',
    nulls: [...manageNulls({ inspecting: { id: 's-1', title: 'T' } }), { totalEvents: 25, cursor: 0, problems: [], problemCount: 0 }],
  })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)
  const dialog = mounted.recorded.find((node) => node.props?.['aria-label'] === 'manage.transcript.title')
  assert.ok(dialog !== undefined, '内容视图开着（nulls 的种子顺序变了就重数一遍）')
  assert.equal(
    mounted.recorded.some((node) => String(node.props?.className) === 'dsm-fakeDialogFooter'),
    false,
    '弹窗没有底部那一行：关掉靠标题栏那枚 ×，往下接靠滚到底',
  )
  const list = mounted.recorded.find((node) => String(node.props?.className) === 'dsm-transcriptList')
  assert.ok(list !== undefined, '列表在树上')
  assert.equal(list.props.tabIndex, 0, '列表自己收焦点，键盘也能滚（只靠滚轮的话下一页够不着）')
  assert.equal(list.props['data-modal-autofocus'], '', '打开时焦点落在列表上，不落在筛选芯片上')
  assert.equal(
    text.some((item) => item === 'manage.transcript.more' || item === 'manage.transcript.done'),
    false,
    '「加载更多」与「已到日志末尾」都不在树上了',
  )
  assert.ok(
    text.some((item) => String(item) === 'manage.transcript.total:{"total":25}'),
    '还没量到正中那一条时至少报总数：总数第一页就有（解析层扫行头数出来的），没筛时不写「显示」',
  )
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

test('客户端产物：备份那一面也不在弹窗里套卡片（与同步同一条理由）', { skip }, () => {
  // 弹窗本身已经是容器；再套一张标题与弹窗标题一字不差的卡片，就是同屏两遍标题。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const mounted = mount({ state, panel: 'backup', arrays: [[], []] })
  // 先把树渲染一遍：`recorded` 是渲染时记下来的，不渲染就什么也没有。
  const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  assert.ok(text.includes('backup.hint'), '那一面真渲染出来了')
  assert.equal(
    mounted.recorded.filter((node) => String(node.props?.className ?? '').split(/\s+/).includes('dsm-card')).length,
    0,
    '备份那一面里没有卡片壳',
  )
  // 那一面自己的工具（重新读一遍清单）还在，只是从卡头挪进了正文那一行。
  assert.ok(
    mounted.recorded.some(
      (node) => node.type === 'button' && node.props?.children === 'page.refresh',
    ),
    '「刷新」这枚工具还在',
  )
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

test('组件源码：同步的进度在状态栏那一格里说，列表上方不再摆横幅', () => {
  // 进度那种横幅有 100px 高，压在列表顶上；而"这次同步跑到第几条"跟列表内容无关，位置该跟「导入…」
  // 「备份与回滚」同一排（39px 的单行）。这一条钉的是接线：状态栏里有那一格、页面上没有那两块横幅。
  // 一句短话说什么由 logic/syncJobLabel.ts 决定，那一份的四个分支在 test/client/operations/sync/sync-job-label.test.ts 里。
  const manager = readFileSync(join(root, 'src/client/shell/ManagerPanel.tsx'), 'utf8')
  assert.match(manager, /dsm-statusJob/, '状态栏里那一格还在')
  assert.match(manager, /barLabel = syncBarLabel\(job\)/, '那一格的话由纯函数判')
  assert.equal(
    manager.includes('dsm-progressBanner'),
    false,
    '列表上方那块进度横幅已经搬进状态栏，别再摆回来',
  )
  /*
   * 结论与「撤销」都在同步那一面的**结果段**里（`stage === 'done'`）：跑完不回面板段，也不往页面顶上
   * 再塞一句「后台同步结束：…」。两处都说同一件事时，用户还得自己判断哪一处算数。
   */
  const sync = readFileSync(join(root, 'src/client/operations/sync/SyncPanel.tsx'), 'utf8')
  assert.match(sync, /syncStage\(dialog, job\.running, job\.done !== null\)/, '跑完了摆结果段（不看这一页手上还记着什么）')
  assert.match(sync, /stage === 'done'/, '结果段有自己的一段正文')
  assert.match(sync, /sync\.done\.title/, '那一段的标题是「同步完成」')
  assert.match(sync, /onOpenBackups/, '结果段上那枚「撤销」接在备份那一面')
  assert.equal(manager.includes('backgroundLine'), false, '那句「后台同步结束：…」不再转给同步那一面')
  assert.equal(sync.includes('backgroundLine'), false, '同步那一面不再从外面收这句话')
  /*
   * 结论别在状态栏上留着不走：跑完 12 秒后状态栏那一格自己收掉。但同步那一面开着时不收——那里的结果段
   * 正拿着这份结论，收掉等于用户读到一半被抽走。
   */
  assert.match(manager, /surface === 'sync'\) return/, '同步那一面开着时状态栏不许把结论收走')
})

test('客户端产物：自动同步开着时，同步那一面与页头那枚点都改说"双向"', { skip }, () => {
  /*
   * 同一段代码按 `mode` 换句子：只推说"推了几条"，双向要说"拉几条、推几条"，那枚手动入口也从「立即
   * 推送一次」变成「立即同步一次」——不然用户看到的是"按钮叫推送，跑的是双向"。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 },
    sessions: [],
    workspaces: [],
  }
  const withMode = (mode) => {
    // 两处都给：面板的 `syncInfo` 取的是 `state ?? meta`，只种 `meta` 会被 `state` 盖过去。
    const sync = { ...state.sync, autoPush: { enabled: true, mode } }
    const mounted = mount({
      state: { ...state, sync },
      meta: { sessionsRoot: state.sessionsRoot, registryPath: state.registryPath, sync },
      panel: 'sync',
    })
    const text = strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    const labels = mounted.recorded.filter((node) => node.type === 'button').map((node) => node.props?.children)
    const dot = mounted.recorded.find((node) => node.type === 'span' && node.props?.['data-state'] !== undefined)
    return { text, labels, dot, recorded: mounted.recorded }
  }

  const push = withMode('push')
  assert.ok(push.text.includes('sync.autoPush.enabled'), '只推那一档说"自动推送已开"')
  assert.ok(push.labels.includes('sync.autoPush.now'), '那一枚叫「立即推送一次」')
  assert.equal(push.dot?.props?.['data-state'], 'done', '开着就是绿点')

  const both = withMode('sync')
  assert.ok(both.text.includes('sync.autoSync.enabled'), '双向那一档说"自动同步已开"')
  assert.equal(both.text.includes('sync.autoPush.enabled'), false, '两句话不并存')
  assert.ok(both.labels.includes('sync.autoSync.now'), '那一枚改叫「立即同步一次」')
  assert.equal(both.labels.includes('sync.autoPush.now'), false, '旧那名不再出现')
  assert.equal(both.dot?.props?.['data-state'], 'done', '双向开着同样是绿点')
})

test('客户端产物：页头那枚点按本地事实点颜色（自动推送开着是绿、上次失败是红、有遗留是黄）', { skip }, () => {
  /*
   * 四档都在页面上量：判据在 `logic/syncChipDot.ts`（纯函数，`test/client/operations/sync/sync-chip-dot.test.ts` 把矩阵摆开），
   * 这条核的是"页面确实把它接上了"——读的是官方 `StateDot` 的 `state` 入参。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const sync = { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 }
  /** 种一份 `/meta` 与同步那一栏，读回页面点的那一档。 */
  const dotOf = (patch) => {
    const mounted = mount({
      state,
      meta: { sessionsRoot: state.sessionsRoot, registryPath: state.registryPath, sync: { ...sync, ...patch } },
    })
    strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    const dot = mounted.recorded.find((node) => node.type === 'span' && node.props?.['data-state'] !== undefined)
    return dot?.props?.['data-state']
  }

  assert.equal(dotOf({}), 'idle', '配了、没跑过、没开自动推送：灰点')
  assert.equal(dotOf({ autoPush: { enabled: true } }), 'done', '自动推送开着：绿点')
  assert.equal(
    dotOf({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 0, pushed: 0 } }),
    'idle',
    '跑得干净、没开自动推送：灰点',
  )
  assert.equal(
    dotOf({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: false, pulled: 0, pushed: 0, error: '401' } }),
    'error',
    '上次失败：红点（跨进程重启还在）',
  )
  assert.equal(
    dotOf({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 0, pushed: 0, problems: ['缺映射：x'] } }),
    'warning',
    '跑完了但有一条没做到：黄点',
  )
  assert.equal(
    dotOf({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 1, pushed: 0, pendingRestart: true } }),
    'warning',
    '改动要重启才生效：黄点',
  )
  assert.equal(
    dotOf({ autoPush: { enabled: true }, lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 0, pushed: 0, pendingRestart: true } }),
    'warning',
    '黄点压过绿点：有遗留就不算太平',
  )
})

test('客户端产物：按钮的悬浮提示只说这一档一句话（明细在弹窗里）', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [],
    workspaces: [],
  }
  const sync = { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 1 }
  const chipTitle = (patch, syncOverride) => {
    const mounted = mount({
      state,
      meta: {
        sessionsRoot: state.sessionsRoot,
        registryPath: state.registryPath,
        sync: syncOverride === undefined ? { ...sync, ...patch } : syncOverride,
      },
    })
    strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
    return hintOfClass(mounted.recorded, 'dsm-headChip')
  }
  assert.equal(chipTitle({}), 'place.sync', '没有同步记录时，提示仍说明图标用途')
  assert.equal(
    chipTitle({ autoPush: { enabled: true } }),
    'sync.chip.noteAuto',
    '绿点只说"自动推送已开"（5 分钟那条规则在弹窗里）',
  )
  assert.equal(
    chipTitle({ autoPush: { enabled: true, mode: 'sync' } }),
    'sync.chip.noteAutoSync',
    '双向那一档说的是自动同步',
  )
  assert.equal(
    chipTitle({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: false, pulled: 0, pushed: 0, error: '401 Unauthorized' } }),
    'sync.chip.noteFailed:{"reason":"401 Unauthorized"}',
    '红点把原话带在按钮上（不用去找那个 10px 的点）',
  )
  assert.equal(
    chipTitle({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 0, pushed: 0, problems: ['a', 'b'] } }),
    'sync.chip.noteProblems:{"count":2}',
    '黄点只报条数：哪几条在「上次同步」里列全',
  )
  assert.equal(
    chipTitle({
      lastRun: {
        at: '2026-11-12T12:00:00.000Z',
        ok: true,
        pulled: 0,
        pushed: 0,
        leftovers: [
          { message: '甲（session-1）：目标目录不存在：/x', sessionId: 'session-1' },
          { message: '乙（session-2）：两边各自写过', sessionId: 'session-2' },
        ],
      },
    }),
    'sync.chip.noteProblems:{"count":2}',
    '点名版也只报条数，不在悬浮里铺开会话名',
  )
  assert.equal(
    chipTitle({ lastRun: { at: '2026-11-12T12:00:00.000Z', ok: true, pulled: 1, pushed: 0, pendingRestart: true } }),
    'sync.chip.noteRestart',
    '要重启时说重启',
  )
  assert.equal(chipTitle({}, null), 'sync.chip.noteOff', '没配置时说"还没配置远端"')
})

test('客户端产物：同步弹窗把没做到的按原因分组、每条拆成名字/id/原因，带 id 的给「只看这一条」', { skip }, () => {
  /*
   * 页头那枚黄点只说得出"几条没做到"——窗口一关就只剩这一句，而"哪一条、为什么"才是要处理的东西。
   * 这条用例盯的就是那一块：时间与条数一句话；按原因分组（缺附件 / 两边都写过 / 正开着 / 目录对不上 /
   * 其它各一枚标签 + 条数）；一条拆成名字、id、原因三行；每组默认只摆三条，其余按需展开；
   * 带 sessionId 的那条多一枚「只看这一条」。
   */
  const at = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
  const sync = {
    url: 'https://dav.example.com/dsh',
    machineId: 'robot-a',
    mappings: 1,
    lastRun: {
      at,
      ok: true,
      pulled: 1,
      pushed: 2,
      problems: ['同步映射把 /a 指到了 /nope，但那不是一个存在的目录'],
      leftovers: [
        {
          message: '甲（session-1）：目标目录不存在：/nope',
          sessionId: 'session-1',
          title: '甲',
          kind: 'path',
          detail: '目标目录不存在：/nope',
        },
        { message: '同步映射把 /a 指到了 /nope，但那不是一个存在的目录', kind: 'other' },
        // 同一组四条：默认只摆三条，第四条与"展开其余 1 条"由那一组自己管。
        {
          message: '乙（session-2）：两边各自写过，两条都不动',
          sessionId: 'session-2',
          title: '乙',
          kind: 'fork',
          detail: '两边各自写过，两条都不动',
        },
        {
          message: '丙（session-3）：两边各自写过，两条都不动',
          sessionId: 'session-3',
          title: '丙',
          kind: 'fork',
          detail: '两边各自写过，两条都不动',
        },
        {
          message: '丁（session-4）：两边各自写过，两条都不动',
          sessionId: 'session-4',
          title: '丁',
          kind: 'fork',
          detail: '两边各自写过，两条都不动',
        },
        {
          message: '戊（session-5）：两边各自写过，两条都不动',
          sessionId: 'session-5',
          title: '戊',
          kind: 'fork',
          detail: '两边各自写过，两条都不动',
        },
      ],
    },
  }
  // 页面读的是 `state ?? meta`，所以两份都要带 `sync`（真实宿主那两份都有）。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync,
    sessions: [],
    workspaces: [],
  }
  const meta = {
    sessionsRoot: state.sessionsRoot,
    registryPath: state.registryPath,
    sync,
  }
  const mounted = mount({ state, meta, panel: 'sync' })
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)

  assert.ok(text.includes('sync.last.title'), '有一块叫「上次同步」')
  assert.ok(
    text.includes('sync.last.facts:{"when":"time.hours:{\\"count\\":3}","pulled":1,"pushed":2}'),
    '时间与"拉几条推几条"摆在一句里',
  )
  assert.ok(text.includes('sync.leftovers.title:{"count":6}'), '先报没做到几条')
  // 按原因分组：组头是类别标签 + 条数，组按「两边都写过 → 目录对不上 → 其它」的次序出现。
  assert.ok(text.includes('sync.leftovers.group.fork'), '两边都写过的那一组有自己的标签')
  assert.ok(text.includes('sync.leftovers.group.path'), '目录对不上的那一组有自己的标签')
  assert.ok(text.includes('sync.leftovers.group.other'), '不属于任何会话的那些落在「其它问题」')
  assert.ok(text.includes('sync.leftovers.count:{"count":4}'), '两边都写过那一组报 4 条')
  assert.ok(text.includes('sync.leftovers.count:{"count":1}'), '另外两组各 1 条')
  assert.ok(
    text.indexOf('sync.leftovers.group.fork') < text.indexOf('sync.leftovers.group.path') &&
      text.indexOf('sync.leftovers.group.path') < text.indexOf('sync.leftovers.group.other'),
    '组按「要裁决 → 要改配置 → 其它」的次序排（读的人先看到最要紧的两类）',
  )

  // 一条拆成三行：会话名、id、原因。原来三者挤在一句里，50 条时只看得到开头四条。
  assert.ok(text.includes('甲'), '会话名单独一行')
  assert.ok(text.includes('session-1'), 'id 单独一行（等宽、次要色）')
  assert.ok(text.includes('目标目录不存在：/nope'), '原因单独一行')
  assert.equal(
    text.includes('甲（session-1）：目标目录不存在：/nope'),
    false,
    '拆开之后不再把「名字（id）：原因」整句画一遍（那就是原来读不清的样子）',
  )
  assert.ok(text.includes('同步映射把 /a 指到了 /nope，但那不是一个存在的目录'), '不属于哪条会话的那些也列出来')

  // 四条那一组只摆三条：第四条不渲染，换成「展开其余 1 条」。
  assert.ok(text.includes('乙') && text.includes('丙') && text.includes('丁'), '前三条照着摆')
  assert.equal(text.includes('戊'), false, '超过三条的默认收起')
  assert.ok(text.includes('sync.leftovers.more:{"count":1}'), '收起的那条给出「展开其余 1 条」')

  /*
   * 按钮从 `recorded` 里找而不是从 `tree` 走一遍：弹窗那一层（`WorkDialog`）把正文交给自己的子组件，
   * `elementsOf()` 顺着 `props.children` 走时进不去；`recorded` 收的是**渲染过程中真正创建过**的元素。
   */
  const focusButtons = mounted.recorded.filter(
    (el) => el.type === 'button' && strings(el).includes('sync.leftovers.focus'),
  )
  assert.equal(focusButtons.length, 4, '摆出来的四条各一枚「只看这一条」（收起的那条不建按钮）')
  assert.equal(typeof focusButtons[0].props.onClick, 'function', '那枚按钮点了要能跳到列表')

  // 旧记录（只有 problems、没有 leftovers）也要画得出来：按汇总句一条一句地列。
  const legacySync = { ...sync, lastRun: { at, ok: true, pulled: 0, pushed: 0, problems: ['只有一句汇总'] } }
  const legacy = mount({
    state: { ...state, sync: legacySync },
    meta: { ...meta, sync: legacySync },
    panel: 'sync',
  })
  const legacyText = strings(legacy.registrations[0].component(legacy.registrations[0].registration.inject()))
  assert.ok(legacyText.includes('只有一句汇总'), '旧记录退回按 problems 列')
  assert.ok(legacyText.includes('sync.leftovers.title:{"count":1}'), '条数按那几句数')
})

test('客户端产物：上次同步那行按来源说——「只推」那档不提拉了几条', { skip }, () => {
  /*
   * 后台那一轮也写这条记录之后，"上次同步"可能是自动那趟留下的。两档的说法不一样：只推那一档根本
   * 不下行，写成"拉取 0 条"会被读成"拉了、一条都没拉到"；旧记录没有 source，按手动画。
   */
  const at = new Date(Date.now() - 8 * 60 * 1000).toISOString()
  const render = (lastRun) => {
    const sync = { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0, lastRun }
    const state = {
      sessionsRoot: '/home/u/.dsh/sessions',
      registryPath: '/home/u/.dsh/registry.json',
      problems: [],
      sync,
      sessions: [],
      workspaces: [],
    }
    const meta = { sessionsRoot: state.sessionsRoot, registryPath: state.registryPath, sync }
    const mounted = mount({ state, meta, panel: 'sync' })
    return strings(mounted.registrations[0].component(mounted.registrations[0].registration.inject()))
  }

  const manual = render({ at, ok: true, pulled: 1, pushed: 2 })
  assert.ok(
    manual.includes('sync.last.facts:{"when":"time.minutes:{\\"count\\":8}","pulled":1,"pushed":2}'),
    '手动那趟（或旧记录，没有 source）照旧说"拉几条推几条"',
  )

  const autoPush = render({ at, ok: true, pulled: 0, pushed: 2, source: 'auto-push' })
  assert.ok(
    autoPush.includes('sync.last.factsAutoPush:{"when":"time.minutes:{\\"count\\":8}","pulled":0,"pushed":2}'),
    '后台只推那档说"自动推送：推送 2 条"',
  )
  assert.equal(
    autoPush.includes('sync.last.facts:'),
    false,
    '只推那档不摆"拉取 X 条"那一句',
  )

  const autoSync = render({ at, ok: true, pulled: 1, pushed: 2, source: 'auto-sync' })
  assert.ok(
    autoSync.includes('sync.last.factsAutoSync:{"when":"time.minutes:{\\"count\\":8}","pulled":1,"pushed":2}'),
    '后台双向那档说"自动同步：拉取 1 条、推送 2 条"',
  )
})

test('组件源码：同步那一面自己就是弹窗，而且整条流程一个宽度（1080）', () => {
  // 为什么扫源码：计划那一段要靠真跑一趟同步才会出现，示例数据里种不出 planId 那一套状态。而"宽度"这条
  // 是返工两次的地方：先按"这一段摆什么"分档（面板 640、计划 1080、结果 640），于是在同一条流程里
  // 窗口先宽后窄；现在按"这一扇窗最宽的那一段"定死——同步每一步都是 1080（见 design.md 的「执行与结果」）。
  const sync = readFileSync(join(root, 'src/client/operations/sync/SyncPanel.tsx'), 'utf8')
  assert.match(sync, /size="wide"/, '同步这一面从头到尾一个宽度（1080）')
  assert.equal(
    /size=\{[^}]*\? 'wide' : 'narrow'/.test(sync),
    false,
    '不再按段切换宽度：那会让同一条流程里窗口忽宽忽窄',
  )
  // 计划不再是另一枚弹窗：这一段里不许再出现确认弹窗外壳。
  const planSection = sync.slice(sync.indexOf("stage === 'plan'"), sync.indexOf("stage === 'apply'"))
  assert.equal(
    /<ConfirmDialog[\s\S]*?planId/.test(planSection) && planSection.includes('<ConfirmDialog'),
    false,
    '计划并进同一个弹窗，不再套一层 ConfirmDialog',
  )
  // 页面那一级不再替同步包外壳：外壳在 SyncPanel 里。
  const manager = readFileSync(join(root, 'src/client/shell/ManagerPanel.tsx'), 'utf8')
  const at = manager.indexOf("surface === 'sync'")
  const block = manager.slice(at, manager.indexOf('{surface ===', at + 10))
  assert.equal(block.includes('<WorkDialog'), false, '同步那一面的外壳归 SyncPanel 自己')
})

test('客户端产物：轮次标题的偏移量来自视图量出来的那一行高度', { skip }, () => {
  // 窄窗口里筛选那一行会折成两行（它 flex-wrap: wrap），高度会变，所以 CSS 里那个偏移量是个变量。
  // 这里钉的是两端写在同一个名字上：CSS 那侧是 `var(--dsm-turn-top, 37px)`，JS 这侧是下面这三处。
  assert.match(code, /TURN_TOP_PROPERTY = "--dsm-turn-top"/, '属性名就写在这一处')
  assert.match(code, /style\.setProperty\(TURN_TOP_PROPERTY/, '量到的高度写进那个属性')
  assert.match(code, /style\.removeProperty\(TURN_TOP_PROPERTY/, '弹窗关掉时收回去，别留在官方那一层上')
})

test('客户端产物：一轮一节折得起来，标题自己画折叠标记', { skip }, () => {
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sessions: [
      { id: 's-1', cwd: '/home/u/dev/alpha', createdAt: 9, dir: '/home/u/dev/alpha', bytes: 100, files: [] },
    ],
    workspaces: [],
  }
  // 头一条不属于任何一轮（会话级的 permission/preset 这种），第 1 轮从 `turn/start` 到 `turn/end`。
  const items = [
    { index: 0, kind: 'event', type: 'permission/preset', text: 'x' },
    { index: 1, kind: 'event', type: 'turn/start', turn: 1, text: 'starts' },
    { index: 2, kind: 'user', type: 'user/message', text: 'hi', time: 1 },
    { index: 3, kind: 'assistant', type: 'assistant/message', text: 'yo', time: 2 },
    { index: 4, kind: 'event', type: 'turn/end', turn: 1, text: 'ends' },
  ]
  // `nulls` 与 `arrays` 的种子顺序同上面那条用例：会话页里排在前面的那几个保持默认（勾选集、筛选条、
  // 失败清单、展开了哪几条父会话），最后两个种给 `inspecting` 与内容视图的 `page`，第 5 个数组状态
  // 种给内容视图的 `items`。
  const mounted = mount({
    state,
    panel: 'manage',
    nulls: [
      ...Array(6).fill(null),
      { id: 's-1', title: 'T' },
      { totalEvents: 5, cursor: 0, problems: [], problemCount: 0 },
    ],
    arrays: [...Array(4).fill([]), items],
  })
  // 种子在**第一遍**走树时被消费（假钩子是一次性的），所以下面只看这一遍记下来的元素，
  // 不再走第二遍——第二遍里 `inspecting` 已经拿不到种子，弹窗根本不会出现。
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)
  const nodes = mounted.recorded
  const classesOf = (node) => String(node.props?.className ?? '').split(/\s+/)
  const cards = nodes.filter((node) => classesOf(node).includes('dsm-item'))
  assert.equal(cards.length, 5, '五条都画出来了')
  const turns = nodes.filter((node) => classesOf(node).includes('dsm-turn'))
  assert.equal(turns.length, 1, '只有第 1 轮那一节（不属于任何一轮的那条不折）')
  const turn = turns[0]
  assert.equal(turn.type, 'details', '用原生 details：折叠、键盘与无障碍都白拿')
  assert.equal(turn.props.open, true, '默认展开——折起来是读者主动做的事')
  const head = elementsOf(turn).find((node) => classesOf(node).includes('dsm-turnHead'))
  assert.equal(head?.type, 'summary', '标题就是那个能点的 summary')
  assert.ok(
    elementsOf(head).some((node) => classesOf(node).includes('dsm-chevron')),
    '折叠标记自己画：浏览器那个三角在 CSS 里去掉，换成与组头同一枚',
  )
  assert.ok(text.includes('manage.transcript.turn:{"turn":1}'), '标题说清是第几轮')
  assert.ok(text.includes('manage.transcript.turnCount:{"count":4}'), '右端说清这一轮几条')
  assert.equal(
    elementsOf(turn).filter((node) => classesOf(node).includes('dsm-item')).length,
    4,
    '这一轮的四条都在 details 里：折起来要一起走（中间那两条自己不带 turn）',
  )
  assert.equal(
    elementsOf(turn).find((node) => classesOf(node).includes('dsm-item'))?.props['data-dsm-index'],
    1,
    '每张卡带着自己在日志里的事件位次：页头那半句"第几条"读的就是它（坏行也占位，所以会跳号）',
  )
  const body = elementsOf(turn).find((node) => classesOf(node).includes('dsm-turnBody'))
  assert.ok(body !== undefined, '条目装在自己那一层里（节内间距由它给）')
  assert.equal(
    elementsOf(body).filter((node) => classesOf(node).includes('dsm-item')).length,
    4,
    '四条都在正文层里',
  )
})

test('客户端产物：同步设置表单的字段顺序——自动推送排在最后，紧挨着保存', { skip }, async () => {
  /*
   * 这一条钉的是**分组**，不是美观：表单前三组说的是"这条通道是什么"（怎么连、怎么认证、应用到哪），
   * 自动推送说的是"连上之后让它自己怎么跑"——另一件事。它曾经夹在「超时」与「用户名」之间，把"怎么连"
   * 那一组切成了两半。
   *
   * 判据是用**字段标签在上报文本里的先后**：标签是字典键（`sync.field.*`），假 react 把 text 按渲染
   * 顺序摆出来，所以"谁先出现"就是"谁在上面"。反事实：把自动推送那两栏挪回超时之后，这一条立刻红。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const controller = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 4,
      value: { sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000 } },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const credentials = {
    async describe(refs) {
      return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: false, writable: true }])) }
    },
    async set() {
      return { ok: true, value: undefined }
    },
  }
  const mounted = mount({ state, configForms: { get: () => controller }, credentials })
  const text = strings(settingsOf(mounted))

  const at = (key) => {
    const index = text.indexOf(key)
    assert.ok(index >= 0, `表单里该有 ${key}`)
    return index
  }
  const url = at('sync.field.url')
  const machine = at('sync.field.machine')
  const timeout = at('sync.field.timeout')
  const user = at('sync.field.user')
  const mapping = at('sync.field.mapping')
  const auto = at('sync.field.auto')

  // 前三组：怎么连 → 怎么认证 → 应用到哪。
  assert.ok(url < machine, 'URL 在最上面')
  assert.ok(machine < timeout, '机器标识与超时同一行，标识在前')
  assert.ok(timeout < user, '认证那一组在连接参数之后')
  assert.ok(user < mapping, '应用映射在认证之后')
  // 自动那一档在最后：它不属于上面任何一组，而且是个"存了才生效"的选择，靠近保存。
  assert.ok(mapping < auto, '自动那一档排在路径映射之后（曾经的错是夹在超时与用户名之间）')
  assert.ok(timeout < auto && user < auto, '它不在"怎么连/怎么认证"那一组里')
})

test('客户端产物：同步设置的「测试连接」——结论紧跟在按钮下面，不在表单末尾', { skip }, async () => {
  /*
   * 按钮在最上面、结论在最下面是一个**看不见的失败**：按完之后用户不知道有没有结果，得自己往下翻过整张
   * 表单才知道。所以结论必须落在按钮那一块里（同一个 `dsm-syncTools` 子树）。
   *
   * 用现成的 `strings()` 走那一块的子树：判据是"按钮与结论是同一块的成员"，不是"谁先出现"——后者在
   * 结论被留在表单末尾时一样成立（它确实更靠后），什么都拦不住。
   *
   * 反事实：把结论那两行塞回 `dsm-syncForm` 末尾（映射之后），这一条立刻红。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const controller = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 4,
      value: { sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000 } },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const credentials = {
    async describe(refs) {
      return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: false, writable: true }])) }
    },
    async set() {
      return { ok: true, value: undefined }
    },
  }
  // 结论那一行由 `nulls` 按 useState 的顺序种进去（见「测试连接」那条用例开头的说明）。
  const outcome = {
    mode: 'test',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    code: 'ok',
    status: 207,
    namespaceExists: true,
    machines: ['robot-test', 'vibe-coding-dev'],
    entries: 3,
    username: undefined,
    hasPassword: true,
  }
  const mounted = mount({
    // 设置页不看整库清单：`state` 不再种进来（它会把表单里唯一那个 null 状态位顶掉）。
    configForms: { get: () => controller },
    credentials,
    nulls: [outcome],
  })
  const tree = settingsOf(mounted)

  // 整页文本里结论确实渲染了（不然下面那条断言会空过）。
  const renderedText = strings(tree)
  assert.ok(
    renderedText.some((item) => String(item).startsWith('sync.test.ok')),
    '结论行该渲染出来',
  )

  // 按钮那一块：`dsm-syncTools`。它的子树里必须同时有按钮与结论。
  /*
   * 找那一块用 `recorded` 而不是 `elements()`：分页本体包在 Fragment 里，`elements()` 不下穿
   * Fragment（见它的注释），而假 `createElement` 把每个元素都记进了 `recorded`。判据本身仍然是
   * "按钮与结论同处一块"——`recorded` 里只有一个 `dsm-syncTools`。
   */
  const blocks = mounted.recorded.filter((node) => node.props?.className === 'dsm-syncTools')
  assert.equal(blocks.length, 1, '只有一块 dsm-syncTools')
  const blockText = strings(blocks[0].props?.children)
  assert.ok(
    blockText.includes('sync.test.action'),
    `「测试连接」按钮要在那一块里，实际：${JSON.stringify(blockText)}`,
  )
  assert.ok(
    blockText.some((item) => String(item).startsWith('sync.test.ok')),
    `结论也要在那一块里——按完按钮答案就该出现在按的地方，实际块内文本：${JSON.stringify(blockText)}`,
  )
})

test('客户端产物：同步设置的「测试连接」挨着「保存」，排在字段之后', { skip }, async () => {
  /*
   * 它测的是**已保存的**配置（`canTest` 要求先没有草稿），所以在阅读顺序上它是保存的**下一步**，
   * 不是字段之前的前置工具：摆在最上面时，第一次配根本用不了——地址还没存过，按钮先是灰的，用户得
   * 填完、存好、再翻回顶上那一行去按。「只读」说的是它不改数据，不决定它排在表单的哪一头；「刷新 /
   * 全选」那种列表工具才是"摆在读之前"的。
   *
   * 判据要能分清"在后面"与"在旁边"：文本先后只说明前者，所以"与「保存」同处一条动作行"按结构核。
   *
   * 反事实：把 `dsm-syncTools` 提到字段之前，前两条断言立刻红。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const controller = {
    getSnapshot: () => ({
      status: 'ready',
      writable: true,
      revision: 4,
      value: { sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000 } },
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const credentials = {
    async describe(refs) {
      return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: false, writable: true }])) }
    },
    async set() {
      return { ok: true, value: undefined }
    },
  }
  const mounted = mount({ state, configForms: { get: () => controller }, credentials })
  const text = strings(settingsOf(mounted))

  const test = text.indexOf('sync.test.action')
  const save = text.indexOf('save')
  assert.ok(test >= 0, '有「测试连接」')
  assert.ok(save >= 0, '有「保存」')
  assert.ok(save < test, '「测试连接」排在「保存」之后（它测的是已保存的配置，是保存的下一步）')
  // 字段之后才是动作行：它不再占表单顶上那一行。
  assert.ok(test > text.indexOf('sync.field.url'), '它排在所有字段之后（动作行里）')

  // "挨着"这件事按结构核：它与「保存」同处一条 dsm-controls 动作行。
  const toolsRows = mounted.recorded.filter((node) => node.props?.className === 'dsm-syncTools')
  assert.equal(toolsRows.length, 1, '只有一块 dsm-syncTools')
  const actionRow = mounted.recorded.find(
    (node) =>
      node.props?.className === 'dsm-controls' && strings(node.props?.children).includes('sync.test.action'),
  )
  assert.ok(actionRow !== undefined, '「测试连接」要在一条动作行里')
  assert.ok(strings(actionRow.props?.children).includes('save'), '并且与「保存」同处那一条')
  const button = mounted.recorded.find((node) => node.type === 'button' && node.props?.children === 'sync.test.action')
  assert.ok(button !== undefined, '按钮是个真的 button')
})

test('客户端产物：自动那一档是一行三选一（官方分段控件），没有间隔那一栏', { skip }, async () => {
  /*
   * 三档是同一件事的强弱，不是两个并列开关：一行「自动同步」+ 关闭 / 仅推送 / 双向。两个开关摆在一起
   * 会多出"两个都开算哪个"的中间态，界面上还得为此加一句解释。
   *
   * 这一条钉三件事：控件是官方 `SegmentedControl`（`role="tablist"` 那一套）且只有一枚；三段的名字与顺序
   * 固定；说明跟着当前那一档换。反事实：把三档拆回两个 `Switch`，"这张表单里不该再有开关"那一条立刻红。
   */
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [],
    workspaces: [],
  }
  const mountWith = (sync) => {
    const controller = {
      getSnapshot: () => ({ status: 'ready', writable: true, revision: 4, value: { sync } }),
      subscribe: () => () => {},
      mutate: async () => true,
    }
    const credentials = {
      async describe(refs) {
        return { ok: true, value: Object.fromEntries(refs.map((ref) => [ref, { configured: false, writable: true }])) }
      },
      async set() {
        return { ok: true, value: undefined }
      },
    }
    const mounted = mount({ state, configForms: { get: () => controller }, credentials })
    const walk = settingsEntry(mounted)
    const text = strings(walk.component({ view: 'page', ...walk.registration.inject() }))
    const control = mounted.recorded.find((node) => node.props?.role === 'tablist')
    return { mounted, text, control }
  }

  const off = mountWith({ url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000 })
  assert.ok(off.text.includes('sync.field.auto'), '那一行的标题在')
  assert.ok(off.text.includes('sync.field.auto.off'), '三段的名字都在（关闭）')
  assert.ok(off.text.includes('sync.field.auto.push'), '仅推送')
  assert.ok(off.text.includes('sync.field.auto.sync'), '双向')
  assert.equal(off.text.includes('sync.field.autoHintOff'), true, '关着时说"什么时候同步由你按一下决定"')
  assert.equal(off.control?.props?.['data-segment-values'], 'off push sync', '三段的取值与顺序固定')
  assert.equal(off.control?.props?.['aria-label'], 'sync.field.auto', '无障碍名是那一行的标题')
  assert.equal(
    off.mounted.recorded.filter((node) => node.props?.['data-switch'] === 'true').length,
    0,
    '这张表单里不该再有开关（三档都摆在一枚分段控件里）',
  )
  assert.equal(
    off.text.some((item) => String(item).includes('autoPushInterval')),
    false,
    '没有间隔那一栏',
  )

  // 说明跟着当前那一档换：同一行、同一枚控件，只有下面那段话变。
  const push = mountWith({ url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000, autoPush: true })
  assert.equal(push.text.includes('sync.field.autoPushHint'), true, '仅推送那一档说"只推不拉"')
  assert.equal(push.control?.props?.['data-segment-values'], 'off push sync', '控件本身不动')

  const both = mountWith({ url: 'https://dav.example.com/dsh', machineId: 'robot-a', timeoutMs: 30000, autoSync: true })
  assert.equal(both.text.includes('sync.field.autoSyncHint'), true, '双向那一档说"会顶掉本机旧副本"')
  const selected = both.mounted.recorded.find(
    (node) => node.props?.['role'] === 'tab' && node.props?.['aria-selected'] === true,
  )
  assert.equal(selected?.props?.id, 'dsm-auto-mode-sync', '受控值是 sync（选中态 = 存着的那一档）')
})

test('客户端产物：「看差异」只给两边真有可比那两份的行，点下去带的是那一条', { skip }, () => {
  // 判据是"两边**真有可比的两份**"，不是"状态看着可疑"：`missing`（另一边没有）比出来是空的，给一枚
  // 按钮只会让人白点一次；两边都写过的那几类（远端更新 / 本机更新 / 两边各自写过）按下同步之前最该
  // 先看一眼——所以那几类必须有。示例数据沿用同步预览那条：拉取那条改成"远端更新、会顶掉本机这份"。
  const state = {
    sessionsRoot: '/home/u/.dsh/sessions',
    registryPath: '/home/u/.dsh/registry.json',
    problems: [],
    sync: { url: 'https://dav.example.com/dsh', machineId: 'robot-a', mappings: 0 },
    sessions: [
      { id: 'session-d', cwd: '/home/u/dev/x', createdAt: 1, dir: '/home/u/dev/x', bytes: 400, files: [], live: true },
    ],
    workspaces: [{ id: 'w1', path: '/home/u/dev/x', title: '测试项目', sessionIds: [] }],
  }
  const response = {
    mode: 'plan',
    remote: { url: 'https://dav.example.com/dsh', machineId: 'robot-a' },
    plan: {
      ok: true,
      problems: [],
      pull: [
        {
          id: 'session-a',
          machine: 'robot-b',
          bytes: 100,
          action: 'replace',
          code: 'remote-newer',
          fromCwd: '/home/b/dev/x',
          toCwd: '/home/u/dev/x',
        },
      ],
      push: [
        { id: 'session-b', bytes: 200, action: 'upload', code: 'missing', cwd: '/home/u/dev/x' },
        { id: 'session-c', bytes: 300, action: 'update', code: 'local-ahead', cwd: '/home/u/dev/x' },
        { id: 'session-d', bytes: 400, action: 'skip', code: 'diverged', machine: 'robot-b', cwd: '/home/u/dev/x' },
      ],
      pullIds: ['session-a'],
      pushIds: ['session-b', 'session-c'],
      bytesIn: 100,
      bytesOut: 500,
      localCount: 4,
      remoteCount: 1,
      machines: ['robot-b'],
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
  // 顺序：外壳的错误 → 同步页的 sync（那份计划）→ 弹窗开关（种成 'plan'，计划表只在弹窗里画）。
  const mounted = mount({ state, panel: 'sync', nulls: [null, response, 'plan'] })

  // 这一次渲染只会铺出页签那一层外壳：种下去的 sync / 弹窗开关要等树被走一遍才落到页签内容上，
  // 所以下面照别处一样把树交给 `strings()` 走一遍（它顺带把嵌套组件真正跑起来）。
  const tree = mounted.registrations[0].component(mounted.registrations[0].registration.inject())
  const text = strings(tree)

  // `session-d` 标着 live，而它正是要裁决的那条：预览里先把「先切走或重启」说出来，
  // 别让人点进差异才发现按钮没了。
  assert.ok(text.some((value) => value.includes('sync.liveHint')), '活会话的裁决在预览里就有提示')

  // 四条计划行各留一格（拉取一条、推送三条），比不了的留空——列才对得齐。
  const cells = mounted.recorded.filter((node) => node.props?.className === 'dsm-diffCell')
  assert.equal(cells.length, 4, '每条计划行都留着最后一格，比不了的留空（列才对得齐）')
  // 页面上别处也有按钮（刷新、预览、确认同步…），所以按文案认自己那几枚。
  const buttons = mounted.recorded.filter(
    (node) => node.type === 'button' && node.props?.children === 'sync.diff.open',
  )
  assert.equal(buttons.length, 3, '四条计划行里，只有两边真有可比那两份的三条给了「看差异」')
  assert.ok(
    mounted.recorded.some((node) => node.type === 'th' && node.props?.className === 'dsm-colDiff'),
    '那一列还有正经的表头',
  )
  // 三张表的头一格都叫「结论」：格里的值是拉取 / 推送 / 两边各自写过，全是结论（「动作」只在传输
  // 那张表里站得住——这张表里它是原因，不是动作）。
  const conclusionHeads = mounted.recorded.filter(
    (node) =>
      node.type === 'th' && node.props?.className === 'dsm-colAction' && node.props?.children === 'table.conclusion',
  )
  assert.equal(conclusionHeads.length, 3, '预览三张表的头一格都换成了「结论」')

  // 点下去带的是哪一条：把这几次 setState 收到的 id 收集起来，正好是那三条会互相顶掉 / 分叉的。
  for (const button of buttons) button.props?.onClick?.()
  const targets = mounted.sets
    .map((entry) => entry.value)
    .filter((value) => typeof value === 'object' && value !== null && 'id' in value)
    .map((value) => String(value.id))
    .sort()
  assert.deepEqual(targets, ['session-a', 'session-c', 'session-d'])
})
