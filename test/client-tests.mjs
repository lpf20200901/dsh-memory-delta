#!/usr/bin/env node
/**
 * 客户端半边（`client/client.js`）的单元测试 —— 零依赖、零构建、不需要浏览器。
 *
 * 跑：node test/client-tests.mjs
 *
 * 为什么值得单测一个"就是画个面板"的文件：
 *   · 它是**手写的 client bundle**，不是普通 ES 模块。写成 `import` / `export`
 *     的话浏览器会直接语法报错，而 DSH 里只表现为"页签是空的"，极难查 ——
 *     所以这里把"没有 import/export、能当 classic script 跑"钉成断言。
 *   · 页签的注册入口（`apply` + `inject`）是宿主唯一的契约，字段名写错就静默不出现。
 *   · 组件在**拿不到数据**（fetch 抛错 / ok:false）时必须给出可读的错误行 ——
 *     以前踩过"面板一片空白，用户以为插件没装"的坑。
 *
 * ⚠️ **每个用例都用全新的假 React 物化一次 client.js**：
 *   `window.__ModuleLoader__.load` 给的是 factory，而 factory **闭包住了传进去的那个
 *   `require`** —— 组件的 hooks 因此绑定在"物化时那个 React"上。多个用例共用一次
 *   物化的结果，钩子状态就会互相串（踩过：第二个用例报 `setStateAt is not a function`，
 *   看起来像组件坏了，其实只是测试自己把两套 React 混用了）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_FILE = path.join(HERE, '..', 'client', 'client.js');

let pass = 0;
let fail = 0;
const failures = [];
function check(n, c, d = '') {
  if (c) {
    pass += 1;
    console.log(`  ok   ${n}`);
  } else {
    fail += 1;
    failures.push(`${n}${d ? ` — ${d}` : ''}`);
    console.log(`  FAIL ${n}${d ? ` — ${d}` : ''}`);
  }
}
const section = (t) => console.log(`\n${t}`);

/* ------------------------------------------------------------ 测试骨架 */

/** 把假的元素树里所有字符串收集起来 —— 断言"某段文案出现在某处"用。 */
function collectStrings(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectStrings(child, out);
    return out;
  }
  if (typeof node === 'object') {
    collectStrings(node.kids, out);
    collectStrings(node.children, out);
    if (node.props) collectStrings(node.props.children, out);
  }
  return out;
}

const allText = (tree) => collectStrings(tree).join('\n');

/** 树里有没有某个元素带有指定 className（确认错误块真的渲染出来了）。 */
function hasClassName(node, className) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => hasClassName(n, className));
  if (node.props && typeof node.props.className === 'string' && node.props.className.includes(className)) return true;
  return hasClassName(node.kids ?? node.children, className);
}

/**
 * 每个分组头（`.dsh-memory-delta-toggle`）的直接文本，**相邻拼接**。
 * allText 是按节点换行拼的，验证不了「事实（facts）」这种同一行内的相邻关系。
 */
function headerTexts(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) headerTexts(n, out);
    return out;
  }
  if (typeof node.props?.className === 'string' && node.props.className.includes('dsh-memory-delta-toggle')) {
    out.push(collectStrings(node.kids, []).join(''));
    return out;
  }
  headerTexts(node.kids ?? node.children, out);
  return out;
}

/** 深度优先找第一个 className 含某串的节点（找不到返回 null）。 */
function findByClass(node, className) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findByClass(n, className);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node.props?.className === 'string' && node.props.className.includes(className)) return node;
  return findByClass(node.kids ?? node.children, className);
}

/** 找所有 className 含某串的节点。 */
function findAllByClass(node, className, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) findAllByClass(n, className, out);
    return out;
  }
  if (typeof node.props?.className === 'string' && node.props.className.includes(className)) out.push(node);
  findAllByClass(node.kids ?? node.children, className, out);
  return out;
}

/** 按 props 上的任意键找第一个节点（`section()` 把分组 key 放在 props.key 上，断言分组要用它）。 */
function findByProp(node, prop, value) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findByProp(n, prop, value);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props && node.props[prop] === value) return node;
  return findByProp(node.kids ?? node.children, prop, value);
}

/** 树里所有**分组**（`.dsh-memory-delta-section` 且带 props.key）的 key，按渲染顺序。 */
function orderedSectionKeys(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) orderedSectionKeys(n, out);
    return out;
  }
  const cls = node.props?.className;
  // ⚠️ className 用**整词**匹配：`dsh-memory-delta-section-head` 这类子节点也含这一段
  if (typeof cls === 'string' && cls.split(/\s+/).includes('dsh-memory-delta-section') && node.props.key) out.push(node.props.key);
  orderedSectionKeys(node.kids ?? node.children, out);
  return out;
}

/** 某个分组（section）节点本身 —— 断言"这一组里有什么"时用它，避免命中同名的别层分组。 */
const sectionByKey = (mounted, key) => findByProp(mounted.tree(), 'key', key);

/**
 * 切换归纳维度（主题 / 类型 / 标签 / 日期）。
 *
 * ⚠️ 维度是**三个阶段共用**的，默认是「主题」—— 所以任何断言"类型视图长什么样"的用例
 * 都得先切过去，否则会在主题视图上断言类型分组（改默认维度时真踩到：测试直接崩在一句 undefined 上）。
 */
function selectDimension(mounted, label) {
  const seg = findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0];
  const btn = seg && seg.kids.find((n) => allText(n).trim() === label);
  if (!btn) throw new Error(`找不到维度按钮：${label}`);
  btn.props.onClick({});
}

/**
 * 展开「已归档」阶段。
 *
 * ⚠️ 2026-09-23 起它**默认折叠**（退场的旧结论不该把在用的条目挤出视野），
 * 所以任何要验"归档里有什么"的用例都得先点开 —— 否则断言会在一个空区块上静默失败。
 */
function openArchive(mounted) {
  const s = findByProp(mounted.tree(), 'key', 'stage:archive');
  if (!s) throw new Error('找不到「已归档」阶段');
  const toggle = findAllByClass(s, 'dsh-memory-delta-toggle')[0];
  if (toggle && toggle.props['aria-expanded'] === 'false') toggle.props.onClick({});
  return s;
}

/**
 * 展开「建议归档」区（2026-12-18 起默认收起 —— 用户要的"看起来舒服点"）。
 * 任何"要看建议行"的用例都得先点开，否则会拿到空区块。
 */
function openSuggest(mounted) {
  const s = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest')[0];
  if (!s) throw new Error('找不到「建议归档」区');
  const toggle = findAllByClass(s, 'dsh-memory-delta-toggle')[0];
  if (toggle && toggle.props['aria-expanded'] === 'false') toggle.props.onClick({ stopPropagation() {}, preventDefault() {} });
  return s;
}

/**
 * 展开归档层里的某条**主题行**。
 *
 * ⚠️ 2026-09-29 起主题行**默认收起**（用户定："点击主题打开才能看到记忆列表"）——
 * 归档区先给你一张目录，点主题才倒出条目。所以任何"要看某主题里的条目"的用例
 * 都得先点开它，否则断言会在一个空区块上静默失败。
 *
 * ⚠️ 返回的是**点击前**那个节点（点击触发重渲染）——要看点开后的内容，点完再 find 一次。
 */
function openArchiveTopic(mounted, key) {
  const s = findByProp(mounted.tree(), 'key', key);
  if (!s) throw new Error(`找不到主题行：${key}`);
  const toggle = findAllByClass(s, 'dsh-memory-delta-toggle')[0];
  if (toggle && toggle.props['aria-expanded'] === 'false') toggle.props.onClick({});
  return s;
}

const CLIENT_SOURCE = fs.readFileSync(CLIENT_FILE, 'utf8');

/** 在假 window 里执行 client.js，拿回它注册的 factory 与调用记录。 */
function loadFactory() {
  const calls = [];
  let factory = null;
  const fakeWindow = {
    __ModuleLoader__: {
      load(entry) {
        calls.push(entry);
        factory = entry?.factory;
      },
    },
  };
  // client.js 是被当 classic script 执行的，`new Function` 正是同一种执行方式
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SOURCE)(fakeWindow);
  return { factory, calls };
}

/**
 * 最小 React：只实现 hooks 语义（useState / useEffect / useCallback）。
 *
 * `useState` 在状态变化时**同步重渲染**整个组件 —— 比实现一个调度器简单得多，
 * 而且对这个组件足够：它只有"挂载 → 拉到数据 → 重渲染"这一条链路。
 */
function makeFakeReact(makeElement) {
  const react = {
    hooks: [],
    cursor: 0,
    setStateAt: null,
    createElement: makeElement,
    useState(initial) {
      const i = react.cursor;
      react.cursor += 1;
      if (!(i in react.hooks)) react.hooks[i] = typeof initial === 'function' ? initial() : initial;
      const set = (v) => {
        const next = typeof v === 'function' ? v(react.hooks[i]) : v;
        if (Object.is(next, react.hooks[i])) return;
        react.hooks[i] = next;
        react.setStateAt(i);
      };
      return [react.hooks[i], set];
    },
    useCallback(fn) {
      react.cursor += 1;
      return fn;
    },
    /** 与真 React 一样：**同一个槽位返回同一个对象**（跨渲染保持，且改它不触发重渲染）。 */
    useRef(initial) {
      const i = react.cursor;
      react.cursor += 1;
      if (!(i in react.hooks)) react.hooks[i] = { current: initial };
      return react.hooks[i];
    },
    useEffect(fn, deps) {
      const i = react.cursor;
      react.cursor += 1;
      const prev = react.hooks[i];
      const changed =
        !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        react.hooks[i] = { deps };
        fn();
      }
    },
  };
  return react;
}

/**
 * 物化 client.js 并渲染一次组件的**完整装配**（每个用例一份，互不串状态）。
 *
 * ⚠️ 返回 `tree()` **取值函数**而不是 `tree` 快照：状态更新会换一棵新树，
 * 直接返回变量只会永远拿到首帧那棵（"读取中…"）。
 */
function mountPanel(props) {
  const element = (type, elemProps, ...kids) => ({ type, props: elemProps ?? null, kids: kids.length ? kids : [] });
  const react = makeFakeReact(element);
  const required = [];
  const fakeRequire = (spec) => {
    required.push(spec);
    if (spec === 'react') return react;
    if (spec === 'react-dom') return {};
    throw new Error(`假的 require 不认识 ${spec}`);
  };

  const { factory, calls: loadCalls } = loadFactory();
  const exportsOf = factory(fakeRequire);

  let tree = null;
  let currentProps = props;
  // ⚠️ 这里数的是**渲染嵌套深度**，不是"总渲染次数"：
  // 一个用例里点十几次按钮本来就是正常的（每次 setState 都是一次重渲染），
  // 而"渲染过程中又 setState"才会让深度无限增长 —— 那才是 hooks 死循环。
  let renderDepth = 0;
  const render = () => {
    if (renderDepth > 20) throw new Error('重渲染嵌套过深（hooks 里可能有死循环）');
    renderDepth += 1;
    react.cursor = 0; // 直接调组件时必须自己归零，否则 hooks 槽位错位
    try {
      tree = exportsOf.MemoryPanel(currentProps);
    } finally {
      renderDepth -= 1;
    }
  };
  react.setStateAt = () => render();
  render();

  /**
   * 换 props 重新渲染（宿主替换页签 scope 时就是这样）。
   * ⚠️ 必须走这个入口而不是直接调组件：`tree()` 读的是闭包变量，只有这里的 render 会更新它。
   */
  const setProps = (next) => {
    currentProps = { ...currentProps, ...next, scope: { ...(currentProps.scope ?? {}), ...(next.scope ?? {}) } };
    render();
  };

  return { exportsOf, required, loadCalls, tree: () => tree, react, setProps };
}

/** 等微任务队列清空（把 fetch 的 promise 链跑完）。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 等一段时间 —— 搜索框是**防抖 200ms** 后才发请求的，测它必须真的等过去。 */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------- 加载 client.js（真文件） */

section('client.js 的形态：classic script、没有 ESM 语法');
{
  check('文件存在且非空', CLIENT_SOURCE.length > 500, `${CLIENT_SOURCE.length} 字节`);
  check('没有 `</script>` 字面量（会提前关掉外层的 script 元素）', !CLIENT_SOURCE.includes('</' + 'script>'));
  // 逐行看行首，避免把注释里提到的 "import" 误判成语句
  const illegal = CLIENT_SOURCE.split(/\r?\n/)
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => /^\s*(import|export)\s/.test(line));
  check('没有行首的 import / export 语句', illegal.length === 0, illegal.map(([n, l]) => `${n}: ${l.trim()}`).join(' | '));
  check('不出现动态 import(', !/\bimport\s*\(/.test(CLIENT_SOURCE));
  check('注册调用是 window.__ModuleLoader__.load({...})', /window\.__ModuleLoader__\.load\(\{/.test(CLIENT_SOURCE));
}

/* ----------------------------------------------- 在假环境里真的执行它 */

section('在假 window 里执行：注册了 id = dsh-memory-delta 的 factory');
{
  let thrown = null;
  let loaded = null;
  try {
    loaded = loadFactory();
  } catch (error) {
    thrown = error;
  }
  check('执行不抛异常', thrown === null, thrown ? `${thrown.name}: ${thrown.message}` : '');
  check('load 恰好被调用一次', loaded?.calls.length === 1, String(loaded?.calls.length));
  // 宿主用"解析出的包名"当浏览器模块身份 —— 写成改名前那个 dsh-memory 会对不上，页签静默不出现
  check('注册的 id 是包名 dsh-memory-delta', loaded?.calls[0]?.id === 'dsh-memory-delta', String(loaded?.calls[0]?.id));
  check('factory 是函数', typeof loaded?.factory === 'function');
}

/* ------------------------------------------------- 用假 require 物化 factory */

section('物化 factory：导出 apply（且**不**声明 inject）');
{
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  check('导出 apply 是函数', typeof mounted.exportsOf?.apply === 'function');
  // 2026-09-30 回归：inject 是**硬依赖**，没装 better-sidebar 的机器上条目会永远 pending，
  // web boot 把 pending 当失败 → 整个界面起不来。所以这里必须**不**导出 inject。
  check('不导出 inject（硬依赖会挂掉整个 web boot）', mounted.exportsOf?.inject === undefined, JSON.stringify(mounted.exportsOf?.inject));
  check(
    '只 require 基座内的模块（react / react-dom）',
    mounted.required.every((s) => s === 'react' || s === 'react-dom'),
    mounted.required.join(','),
  );
}

/* ------------------------------------------------------ apply 注册页签 */

section('apply：注册页签 descriptor');
{
  const mounted = mountPanel({ scope: { sessionId: 's1' } });
  const effects = [];
  let captured = null;
  const sidebar = {
    registerTab(descriptor) {
      captured = descriptor;
      return () => {};
    },
  };
  // 宿主给动态包的 ctx 是门面：暴露 ctx.get（**可选查找**）与 ctx.effect；
  // 直接读 ctx.betterSidebar 会被 inject 声明拦住，所以这里照真实形状造。
  const fakeCtx = {
    effect(fn) {
      effects.push(fn);
      return fn();
    },
    get(name) {
      return name === 'betterSidebar' ? sidebar : undefined;
    },
  };
  let thrown = null;
  try {
    mounted.exportsOf.apply(fakeCtx);
  } catch (error) {
    thrown = error;
  }
  check('apply 不抛异常', thrown === null, thrown ? `${thrown.name}: ${thrown.message}` : '');
  check('走了 ctx.effect（副作用由 Cordis 托管，可卸载）', effects.length === 1, String(effects.length));
  check('注册了 descriptor', !!captured);
  check('id 正确（包名:memory）', captured?.id === 'dsh-memory-delta:memory', String(captured?.id));
  check('title 是「记忆」', captured?.title === '记忆', String(captured?.title));
  // better-sidebar 0.19+ 的 TabDescriptor 有 description（宿主不再给兜底描述；它显示在「新页签」列表里）
  check('description 填了（宿主不再兜底）', typeof captured?.description === 'string' && captured.description.length > 0, String(captured?.description));
  check('component 是函数', typeof captured?.component === 'function');
  // component 现在是一层包装（把 ctx 喂给面板，面板要用 ctx.betterSidebar.openFile）
  const wrapped = captured?.component?.({ scope: { sessionId: 's1' } });
  check('component 包的是导出的 MemoryPanel', wrapped?.type === mounted.exportsOf.MemoryPanel, String(wrapped?.type?.name));
  check('包装层把侧边栏服务传给面板（面板靠它调 openFile）', wrapped?.props?.hostCtx?.betterSidebar === sidebar, JSON.stringify(Object.keys(wrapped?.props?.hostCtx ?? {})));
}

/* ----------------------------- apply 在"没装 better-sidebar"时必须安全 */

section('apply：拿不到 betterSidebar 时先不注册、排一次重试（不能让 web boot 失败）');
{
  const mounted = mountPanel({ scope: { sessionId: 's1' } });
  let effects = 0;
  let threw = null;
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => {
    timers.push({ fn, ms });
    return timers.length;
  };
  try {
    mounted.exportsOf.apply({ effect(fn) { effects += 1; return fn(); }, get: () => undefined });
  } catch (error) {
    threw = error;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  check('不抛异常', threw === null, threw ? `${threw.name}: ${threw.message}` : '');
  check('一个 effect 都不注册（页签不出现，记忆功能照常）', effects === 0, String(effects));
  // 2026-10-01：服务"后到"是常态 —— 一次性放弃会让「记忆」页签永不出现
  check('排了一次有界重试（不是永久放弃）', timers.length === 1, String(timers.length));
  check('重试间隔 300ms', timers[0]?.ms === 300, String(timers[0]?.ms));
}

/* ----------------------- apply：服务后到时必须补注册（轮询 / inject 两条路） */

section('apply：betterSidebar 后到时补注册（轮询路径 / inject 路径）');
{
  const mounted = mountPanel({ scope: { sessionId: 's1' } });
  const registered = [];
  const sidebar = { registerTab(d) { registered.push(d); return () => {}; } };

  // ① 轮询路径：门面上只有 get，且服务第二次才出现
  const effects = [];
  let answer;
  const ctx = { effect(fn) { effects.push(fn); return fn(); }, get: () => answer };
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => {
    timers.push(fn);
    return timers.length;
  };
  mounted.exportsOf.apply(ctx);
  globalThis.setTimeout = realSetTimeout;
  check('服务未到时没有注册', registered.length === 0, String(registered.length));
  answer = sidebar; // 服务到达
  if (timers[0]) timers[0](); // 触发那一次重试
  check('轮询到服务后补注册了页签', registered.length === 1, String(registered.length));
  check('补注册走的是 ctx.effect', effects.length === 1, String(effects.length));

  // ② inject 路径：门面提供 cordis 的 ctx.inject（better-sidebar 接入文档推荐的写法）
  const childEffects = [];
  let injected = null;
  const ctx2 = {
    effect() {
      throw new Error('不该在父 ctx 上注册 effect');
    },
    get: () => undefined,
    inject(deps, cb) {
      injected = { deps, cb };
    },
  };
  let injectThrew = null;
  try {
    mounted.exportsOf.apply(ctx2);
  } catch (error) {
    injectThrew = error;
  }
  check('inject 路径不抛异常', injectThrew === null, injectThrew ? injectThrew.message : '');
  check('走 ctx.inject 等待服务', Array.isArray(injected?.deps) && injected.deps[0] === 'betterSidebar', JSON.stringify(injected?.deps));
  const child = { effect(fn) { childEffects.push(fn); return fn(); }, get: () => sidebar };
  if (injected) injected.cb(child);
  check('服务到达后注册到派生子 ctx（不是在父 ctx 上）', childEffects.length === 1 && registered.length === 2, `${childEffects.length}/${registered.length}`);
}

/* ------------- apply：门面与卸载时机的"敌意形状"（2026-10-01 代码审查抓到的） ------------- */

section('apply：门面不给 inject、fiber 已被释放、宿主没有 setTimeout —— 一律不许把异常扔进宿主');
{
  const mounted = mountPanel({ scope: { sessionId: 's1' } });
  const sidebarService = { registerTab() { return () => {}; } };
  const realSetTimeout = globalThis.setTimeout;

  // ① 动态包的 ctx 门面：读它**没暴露**的属性是**抛异常**，不是返回 undefined
  //    （dsh-cordis-client-runner 的 rejectGuard：`dynamic ctx does not expose "inject"`）。
  //    这行以前在 try 之外，"门面上没有 inject 就退回轮询"的兜底反而会在门面上炸掉。
  const hostile = new Proxy(
    { effect(fn) { return fn(); }, get: () => undefined },
    {
      get(target, prop) {
        if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop);
        throw new Error(`dynamic ctx does not expose "${String(prop)}"`);
      },
    },
  );
  const timers = [];
  let threw = null;
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  try {
    mounted.exportsOf.apply(hostile);
  } catch (error) {
    threw = error;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  check('门面读 .inject 会抛时，apply 仍然不抛', threw === null, threw ? `${threw.name}: ${threw.message}` : '');
  check('门面上安静退回有界轮询（排了一次重试）', timers.length === 1 && timers[0].ms === 300, `${timers.length}/${timers[0]?.ms}`);

  // ② 轮询到服务，但这时条目已经被卸载（fiber 释放）：ctx.effect 会抛 INACTIVE_EFFECT，
  //    而它发生在 **timer 回调**里 —— 必须被吞掉，宿主不该看到未捕获异常。
  let disposedThrew = null;
  try {
    mounted.exportsOf.__pollForSidebar({ effect() { throw new Error('INACTIVE_EFFECT'); }, get: () => sidebarService }, 0);
  } catch (error) {
    disposedThrew = error;
  }
  check('fiber 已释放时"轮询到服务"也不抛（静默收工）', disposedThrew === null, disposedThrew ? disposedThrew.message : '');

  // ③ 有界：一直拿不到服务时最多排 40 次（~12 秒），不是无限轮询
  const scheduled = [];
  let runaway = null;
  globalThis.setTimeout = (fn) => { scheduled.push(fn); return scheduled.length; };
  try {
    mounted.exportsOf.__pollForSidebar({ effect(fn) { return fn(); }, get: () => undefined }, 0);
    for (let i = 0; i < 60 && scheduled[i]; i += 1) scheduled[i]();
  } catch (error) {
    runaway = error;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  check('无服务时最多排 40 次重试（有界）', scheduled.length === 40, String(scheduled.length));
  check('串行触发 60 次也不抛', runaway === null, runaway ? runaway.message : '');

  // ④ 老宿主没有 setTimeout：安静收工（不抛、不注册、不排重试）
  let noTimerThrew = null;
  let noTimerEffects = 0;
  delete globalThis.setTimeout;
  try {
    mounted.exportsOf.apply({ effect(fn) { noTimerEffects += 1; return fn(); }, get: () => undefined });
  } catch (error) {
    noTimerThrew = error;
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  check('宿主没有 setTimeout 时也不抛（安静收工）', noTimerThrew === null, noTimerThrew ? noTimerThrew.message : '');
  check('宿主没有 setTimeout 时不注册、也没有重试', noTimerEffects === 0, String(noTimerEffects));

  // ⑤ inject 回调递来的子 ctx 没有 effect → 注册要落到父 ctx（三元 false 分支）
  const parentEffects = [];
  let branchThrew = null;
  try {
    mounted.exportsOf.apply({
      effect(fn) { parentEffects.push(fn); return fn(); },
      get: () => undefined,
      inject(deps, cb) { cb({ get: () => sidebarService }); },
    });
  } catch (error) {
    branchThrew = error;
  }
  check('inject 回调拿到没有 effect 的 ctx 时落到父 ctx', branchThrew === null && parentEffects.length === 1, `${parentEffects.length}${branchThrew ? ` / ${branchThrew.message}` : ''}`);
}

/* --------------------------------------------- 组件：正常数据能渲染出来 */

const SAMPLE = {
  ok: true,
  root: 'D:\\proj\\memory',
  scope: 'workspace:D:\\proj',
  workspace: 'D:\\proj',
  today: '2026-09-17',
  budget: 3072,
  bytes: 953,
  entries: [
    // 故意把**旧的**放前面：界面要按日期倒序（最近记的排前面），断言能抓到这个排序
    {
      id: 'fact-old',
      type: 'fact',
      key: 'old-key',
      status: 'active',
      topic: '环境与沙箱',
      tags: ['node'],
      date: '2026-09-01',
      file: 'D:\\proj\\memory\\facts\\fact-old.md',
      line: '旧的一条事实',
    },
    {
      id: 'fact-a',
      type: 'fact',
      key: 'node-rm-nonascii',
      status: 'active',
      topic: '环境与沙箱',
      tags: ['node', 'sandbox'],
      date: '2026-09-17',
      file: 'D:\\proj\\memory\\facts\\node-rm-nonascii.md',
      line: '路径含非 ASCII 时不要用 rmSync',
    },
    {
      // 故意**不写 topic**：面板里要落到「未归类」组，且它得排在命名组后面
      id: 'dec-b',
      type: 'decision',
      status: 'active',
      tags: [],
      date: '2026-09-16',
      file: 'D:\\proj\\memory\\decisions\\fact-layer-writer.md',
      line: '记忆的事实层只能由人确认后写入',
    },
  ],
  due: [{ id: 'fact-a', line: '路径含非 ASCII 时不要用 rmSync', verifyWhen: '2026-09-14', due: '2026-09-14', overdueDays: 3 }],
  inbox: [{ id: 'cand-1', type: 'fact', line: '沙箱禁止命名管道', date: '2026-09-17', file: 'D:\\proj\\memory\\inbox\\cand-1.md' }],
  counts: { active: 3, facts: 2, decisions: 1, inbox: 1, archive: 0, due: 1 },
};

/** 面板要用 ctx.betterSidebar.openFile；这里给一个记账用的假服务。 */
function fakeSidebar(overrides = {}) {
  const opened = [];
  return {
    opened,
    service: {
      openFile(scope, path, title) {
        opened.push({ scope, path, title });
      },
      ...overrides,
    },
  };
}

section('组件：正常数据');
{
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    calls.push({ url, options });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };

  let mounted = null;
  let thrown = null;
  try {
    mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  } catch (error) {
    thrown = error;
  }
  const firstText = mounted ? allText(mounted.tree()) : '';
  check('渲染不抛异常', thrown === null, thrown ? `${thrown.name}: ${thrown.message}` : '');
  check('挂载时先显示"读取中…"', firstText.includes('读取中…'), firstText.slice(0, 120));
  check('fetch 指向 /dsh-memory-delta/state', calls[0]?.url === '/dsh-memory-delta/state', String(calls[0]?.url));
  check('用 POST（workspace 走 JSON body，不做路径编码）', calls[0]?.options?.method === 'POST', String(calls[0]?.options?.method));
  check(
    '把 scope.cwd 作为 workspace 传过去',
    JSON.parse(calls[0]?.options?.body ?? '{}').workspace === 'D:\\proj',
    String(calls[0]?.options?.body),
  );

  await flush();

  // 默认维度是「主题」（人指定的归纳）—— 先验它，再切到「类型」验下面那一批类型视图的断言
  const segHead = allText(findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0]);
  check('头部有四个维度按钮（主题在前）', ['主题', '类型', '标签', '日期'].every((t) => segHead.includes(t)), segHead);
  {
    const first = findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0].kids[0];
    check('默认选中「主题」', String(first.props.className).includes('is-on') && allText(first).trim() === '主题', `${allText(first)} / ${first.props.className}`);
  }
  {
    check('主题视图：同主题的条目归到一组', Boolean(sectionByKey(mounted, 'standing:topic:环境与沙箱')), headerTexts(mounted.tree()).join(' | '));
    // 顺序要在**同一层内部**比：三层的分组头都在同一份列表里，跨层比会误判
    const keys = orderedSectionKeys(mounted.tree());
    check(
      '主题视图：没归类的单独一组，且排在同一层的命名组之后',
      Boolean(sectionByKey(mounted, 'standing:topic:\u0000untopic')) &&
        keys.indexOf('standing:topic:环境与沙箱') < keys.indexOf('standing:topic:\u0000untopic'),
      keys.join(' > '),
    );
    check('待你确认这一层也跟随维度（单条候选也有「未归类」分组头）', Boolean(sectionByKey(mounted, 'inbox:topic:\u0000untopic')), keys.join(' > '));
  }
  selectDimension(mounted, '类型');

  const text = allText(mounted.tree());
  check('显示记忆库 root', text.includes('D:\\proj\\memory'), text.slice(0, 200));
  // 条数只在流程条里报一次（状态行不再重复"常驻 N 条"）
  check('流程条显示已在用条数', text.includes('已在用 3'), text.slice(0, 240));
  check('显示注入字节与预算', text.includes('注入 953 / 3072 字节'), text.slice(0, 200));
  check('没有超出预算时不给超预算提示', !text.includes('超出预算'), text.slice(0, 200));
  check('列出待复核项', text.includes('待复核') && text.includes('已超期 3 天'), text.slice(0, 400));
  check('待复核项带上 verify_when', text.includes('verify_when: 2026-09-14'), text.slice(0, 400));
  check('待复核项显示结论行', text.includes('路径含非 ASCII 时不要用 rmSync'), text.slice(0, 400));
  check('常驻条目按事实/决策分组', text.includes('事实') && text.includes('决策'), text.slice(0, 400));
  const headers = headerTexts(mounted.tree()).join(' | ');
  check(
    '分组标题标出磁盘目录名（中文 ↔ 文件夹对照）',
    headers.includes('事实（facts）') && headers.includes('决策（decisions）'),
    headers,
  );
  check('收件箱分目标出 inbox 目录', headers.includes('待你确认（inbox）'), headers);
  // 分组按**流程阶段**排：待你确认 → 已在用 → 已归档，一眼看出东西在哪一步
  //（真实反馈：光看 facts 这个名字判断不出它在流程里的位置 —— 所以把阶段提到最外层）
  check(
    '分组按流程阶段排（待你确认 → 已在用 → 已归档）',
    ['待你确认', '已在用', '已归档'].every((t) => headers.includes(t)) &&
      headers.indexOf('待你确认') < headers.indexOf('已在用') &&
      headers.indexOf('已在用') < headers.indexOf('已归档'),
    headers,
  );
  check(
    '每个阶段都有一句人话说明它在流程里干什么',
    headers.includes('你点头才生效') && headers.includes('每轮会话自动发给模型') && headers.includes('不再发给模型'),
    headers,
  );
  check(
    '类型（事实/决策）降为「已在用」内部的子分组，并用**人话**说明各自记什么',
    headers.includes('事实（facts）踩过的坑') && headers.includes('决策（decisions）你定下的约定'),
    headers,
  );
  check(
    '每个类型组里还有一句"写起来的诀窍"（什么情况下适用 / 为什么这么定）',
    text.includes('什么情况下适用') && text.includes('为什么这么定'),
    text.slice(0, 800),
  );
  {
    const flowText = allText(findByClass(mounted.tree(), 'dsh-memory-delta-flow'));
    check(
      '顶部流程条列出各阶段当前条数',
      flowText.includes('流程') && flowText.includes('待你确认') && flowText.includes('已在用') && flowText.includes('已归档'),
      flowText,
    );
    check(
      '流程条数字与状态一致（候选 1 / 已在用 3 / 归档 0）',
      /待你确认 1/.test(flowText) && /已在用 3/.test(flowText) && /已归档 0/.test(flowText),
      flowText,
    );
  }
  check('收件箱说明里点名候选的去向', text.includes('提升到 facts/ decisions/') && text.includes('已在用'), text.slice(0, 600));
  check('带 key 的条目显示 key（等宽、不带方括号）', text.includes('node-rm-nonascii'), text.slice(0, 400));
  check('待你确认分组带数量', /待你确认（inbox）[^|]*1/.test(headers), headers);
  check('收件箱列出候选结论', text.includes('沙箱禁止命名管道'), text.slice(0, 500));
  check('有刷新按钮', text.includes('刷新'), text.slice(0, 200));
  check('读取完成后没有错误块', !hasClassName(mounted.tree(), 'dsh-memory-delta-error'));

  // ④ 层级：箭头（可展开的标志）+ 条目上的标签/日期/文件名
  const carets = findAllByClass(mounted.tree(), 'dsh-memory-delta-caret');
  check('每个分组头都有自绘箭头（能看出可以展开）', carets.length >= 4, String(carets.length));
  // ⚠️ 2026-09-23 起「已归档」默认**折叠**（退场的旧结论不该把在用的条目挤下去），
  //    2026-12-18 起「建议归档」也默认**折叠**（用户要"看起来舒服点"）——
  //    所以不再是"每个箭头都 is-open" —— 改成"在用分组展开、这两个是收起的"。
  check(
    '默认：在用的分组都展开，「建议归档」与「已归档」是收起的',
    carets.filter((c) => c.props.className.includes('is-open')).length === carets.length - 2,
    carets.map((c) => c.props.className).join('|'),
  );
  const archiveSection = findByProp(mounted.tree(), 'key', 'stage:archive');
  const archiveHeadToggle = archiveSection ? findAllByClass(archiveSection, 'dsh-memory-delta-toggle')[0] : null;
  check(
    '收起的那个是「已归档」（退场的旧结论不该占着版面）',
    Boolean(archiveHeadToggle) && archiveHeadToggle.props['aria-expanded'] === 'false',
    String(archiveHeadToggle ? archiveHeadToggle.props['aria-expanded'] : 'no archive section'),
  );
  check('条目显示标签', text.includes('sandbox'), text.slice(0, 400));
  check('条目显示日期', text.includes('2026-09-17'), text.slice(0, 400));
  check('条目显示文件名（暴露难看的自动命名）', text.includes('node-rm-nonascii.md'), text.slice(0, 400));
  check(
    '条目按日期倒序（09-17 在 09-01 之前）',
    text.indexOf('路径含非 ASCII 时不要用 rmSync') < text.indexOf('旧的一条事实'),
    text.slice(0, 500),
  );

  globalThis.fetch = originalFetch;
}

/* ------------------------------------- 组件：抽屉（折叠）真的能收起来 */

section('组件：折叠 / 展开');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  selectDimension(mounted, '类型'); // 下面断言的是「事实」分组头 —— 先切到类型视图

  // ⚠️ 必须**按分组 key 定位**「已在用」的事实组：类型视图下「待你确认」里也可能有事实组，
  // 按"第一个文字含事实的分组头"找会命中上面那一层（去掉"单组不出头"之后真踩到）
  const factsToggle = () => findAllByClass(sectionByKey(mounted, 'standing:type:facts'), 'dsh-memory-delta-toggle')[0];
  check('找到「已在用」的事实分组头（是 button，键盘也能操作）', factsToggle()?.type === 'button', String(factsToggle()?.type));
  check('展开时 aria-expanded=true', factsToggle()?.props?.['aria-expanded'] === 'true', String(factsToggle()?.props?.['aria-expanded']));

  // ⚠️ 「路径含非 ASCII…」这句话在**待复核**块里也有一份（SAMPLE.due 用的同一行），
  // 所以不能拿全文断言，得盯住「事实」分组里的条目节点。
  const factItems = () =>
    findAllByClass(mounted.tree(), 'dsh-memory-delta-item').filter((n) => allText(n).includes('路径含非 ASCII'));
  check('收起前「事实」分组里有这条条目', factItems().length === 1, String(factItems().length));

  factsToggle().props.onClick({});
  check('收起后条目消失', factItems().length === 0, String(factItems().length));
  const after = allText(mounted.tree());
  check('收起后其它分组不受影响（决策仍在）', after.includes('记忆的事实层只能由人确认后写入'), after.slice(0, 300));
  check('收起后该分组头的箭头不再带 is-open', !findByClass(factsToggle(), 'dsh-memory-delta-caret').props.className.includes('is-open'));
  check('分组头的展开标志变成"展开"（标题提示）', factsToggle().props.title === '展开', String(factsToggle().props.title));

  // 重渲染（点刷新）之后折叠状态必须**记住** —— 早前用 <details open> 时会被弹回全展开
  const refresh = findAllByClass(mounted.tree(), 'dsh-memory-delta-btn')[0];
  refresh.props.onClick({});
  await flush();
  check('刷新后仍然是收起的（折叠状态由组件记着）', factItems().length === 0, String(factItems().length));

  globalThis.fetch = originalFetch;
}

/* --------------------------- 组件：点条目打开文件（唯一的外跳入口） */

section('组件：点条目打开文件');
{
  const originalFetch = globalThis.fetch;
  const sidebar = fakeSidebar();
  const fetched = [];
  globalThis.fetch = (url, options) => {
    fetched.push({ url, body: options?.body });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: sidebar.service } });
  await flush();

  // 点条目 → 在侧边栏编辑器里打开这条记忆（官方 openFile）
  const item = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('路径含非 ASCII'));
  check('条目行可点（role=button，title 提示会打开哪个文件）', item?.props?.role === 'button' && /打开 .*node-rm-nonascii\.md/.test(String(item?.props?.title)), String(item?.props?.title));
  item.props.onClick({});
  check('openFile 被调用，参数是绝对路径', sidebar.opened[0]?.path === 'D:\\proj\\memory\\facts\\node-rm-nonascii.md', JSON.stringify(sidebar.opened[0]));
  check('openFile 带上 scope（会话作用域）', sidebar.opened[0]?.scope?.sessionId === 's1', JSON.stringify(sidebar.opened[0]?.scope));
  check('openFile 的标题用文件名', sidebar.opened[0]?.title === 'node-rm-nonascii.md', String(sidebar.opened[0]?.title));

  // 按用户要求精简：不再有「打开」小标签、「打开目录」按钮，也不再请求 /reveal
  check('条目行没有多余的「打开」小标签（整行可点就够）', !allText(mounted.tree()).includes('打开目录'), allText(mounted.tree()).slice(0, 200));
  check('分组头上没有「打开目录」按钮', findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').every((n) => !allText(n).includes('打开目录')));
  check('不再请求 /dsh-memory-delta/reveal', fetched.every((c) => c.url !== '/dsh-memory-delta/reveal'), fetched.map((c) => c.url).join(','));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：打开失败要说清原因（不能"点了没反应"） */

section('组件：打开失败的原因要显示出来');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });

  // better-sidebar 没有 openFile（老版本）→ 给出可读提示，而不是静默无反应
  const noApi = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: {} } });
  await flush();
  findByClass(noApi.tree(), 'dsh-memory-delta-item').props.onClick({});
  check('没有 openFile 接口时给出可读提示', allText(noApi.tree()).includes('没有 openFile 接口'), allText(noApi.tree()).slice(0, 200));

  globalThis.fetch = originalFetch;
}

/* --------------------------- 组件：收件箱提升 / 整理文件名（写记忆库） */

section('组件：收件箱提升与整理文件名');
{
  const originalFetch = globalThis.fetch;
  const actionCalls = [];
  let stateCalls = 0;
  const respond = (url, options) => {
    if (url === '/dsh-memory-delta/action') {
      const body = JSON.parse(options?.body ?? '{}');
      actionCalls.push(body);
      if (body.op === 'promote') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: 'promote', id: body.id, target: 'facts', superseded: [] }) });
      }
      if (body.to === 'bad-name') {
        return Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, error: '目标 id 已被占用：bad-name' }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: 'rename', from: body.id, to: body.to, refs: ['new-one'] }) });
    }
    stateCalls += 1;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };
  globalThis.fetch = respond;

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  // ⑤ 收件箱一键提升
  const inboxItem = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('沙箱禁止命名管道'));
  const promoteBtn = findAllByClass(inboxItem, 'dsh-memory-delta-mini').find((n) => allText(n).includes('提升到'));
  check('收件箱条目上有「提升到 facts/」按钮', allText(promoteBtn).includes('提升到 facts/'), allText(promoteBtn));
  const before = stateCalls;
  promoteBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('提升发的是 op=promote + 条目 id', actionCalls[0]?.op === 'promote' && actionCalls[0]?.id === 'cand-1', JSON.stringify(actionCalls[0]));
  check('提升请求带上 workspace（宿主据此定位记忆库）', actionCalls[0]?.workspace === 'D:\\proj', JSON.stringify(actionCalls[0]));
  check('提升成功后重新拉状态（界面立刻与磁盘一致）', stateCalls > before, `${before} → ${stateCalls}`);
  check('提升成功后给出提示', allText(mounted.tree()).includes('已提升 cand-1 → facts/'), allText(mounted.tree()).slice(0, 200));

  // ⑥ 整理文件名：内联输入 → rename
  const tidyItem = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('旧的一条事实'));
  const tidyBtn = findAllByClass(tidyItem, 'dsh-memory-delta-mini').find((n) => allText(n).includes('整理文件名'));
  check('文件名与 key 不一致的条目会给「整理文件名」入口', Boolean(tidyBtn));
  tidyBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const input = findByClass(mounted.tree(), 'dsh-memory-delta-rename')?.kids?.find?.((n) => n.type === 'input');
  check('点开后出现内联输入框', Boolean(input), JSON.stringify(findByClass(mounted.tree(), 'dsh-memory-delta-rename')));
  check('输入框预填已有的 key', input?.props?.value === 'old-key', String(input?.props?.value));

  // ⚠️ 真机踩到（用户 2026-09-22："只能追加、数字加不进去"）：输入框的 keydown 处理器里
  // 顺手 preventDefault() 会**吃掉浏览器的默认插入**（数字/退格全没反应，中文靠输入法上屏反而能进）。
  // 假 React 只调 onChange 是测不出来的，所以这里直接盯住 handler 的行为。
  {
    const ev = { key: '5', stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    input.props.onKeyDown(ev);
    check('输入框的 keydown 不阻止默认行为（否则数字/退格打不进去）', ev.prevented !== true, JSON.stringify(ev));
    check('但仍挡住冒泡（不然会连带触发整行的"打开文件"）', ev.stopped === true, JSON.stringify(ev));
  }

  input.props.onChange({ target: { value: 'renamed-entry' } });
  const okBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-rename'), 'dsh-memory-delta-mini')[0];
  okBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  const renameCall = actionCalls.find((c) => c.op === 'rename');
  check('改名发的是 op=rename + 新名字', renameCall?.id === 'fact-old' && renameCall?.to === 'renamed-entry', JSON.stringify(renameCall));
  check('改名成功后提示里带上同步的引用数', allText(mounted.tree()).includes('已改名 fact-old → renamed-entry') && allText(mounted.tree()).includes('1 处引用'), allText(mounted.tree()).slice(0, 240));

  // 失败态：宿主拒绝时把原因原样显示
  tidyBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const input2 = findByClass(mounted.tree(), 'dsh-memory-delta-rename').kids.find((n) => n.type === 'input');
  input2.props.onChange({ target: { value: 'bad-name' } });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-rename'), 'dsh-memory-delta-mini')[0].props.onClick({
    stopPropagation() {},
    preventDefault() {},
  });
  await flush();
  check('改名被拒绝时回显宿主原因', allText(mounted.tree()).includes('改名失败') && allText(mounted.tree()).includes('已被占用'), allText(mounted.tree()).slice(0, 260));

  // 空名字：本地就挡住，不发请求
  const callsBeforeEmpty = actionCalls.length;
  input2.props.onChange({ target: { value: '   ' } });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-rename'), 'dsh-memory-delta-mini')[0].props.onClick({
    stopPropagation() {},
    preventDefault() {},
  });
  await flush();
  check('空名字不请求宿主（本地就拦）', actionCalls.length === callsBeforeEmpty, String(actionCalls.length - callsBeforeEmpty));
  check('空名字给出可操作提示', allText(mounted.tree()).includes('新文件名不能为空'), allText(mounted.tree()).slice(0, 240));

  globalThis.fetch = originalFetch;
}

/* --------------------------- 组件：搜索（复用宿主同一套检索实现） */

section('组件：搜索');
{
  const originalFetch = globalThis.fetch;
  const sidebar = fakeSidebar();
  const searchCalls = [];
  globalThis.fetch = (url, options) => {
    if (url === '/dsh-memory-delta/search') {
      const body = JSON.parse(options?.body ?? '{}');
      searchCalls.push(body);
      if (body.query === '没这个词') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, query: body.query, where: 'all', total: 0, matches: [] }) });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            ok: true,
            query: body.query,
            where: 'all',
            total: 2,
            matches: [
              {
                id: 'sandbox-no-pipe',
                where: 'facts',
                type: 'fact',
                key: 'sandbox-no-pipe',
                tags: ['sandbox'],
                date: '2026-09-17',
                file: 'D:\\proj\\memory\\facts\\sandbox-no-pipe.md',
                line: '沙箱禁止命名管道：捕获子进程输出会 EPERM',
                snippet: '…沙箱禁止命名管道：捕获子进程输出会 EPERM，要重定向到文件…',
                matched: ['沙箱', '管道'],
                score: 12.5,
              },
              { id: 'journal:42', where: 'journal', line: '今天在讨论把面板接上检索', snippet: '今天在讨论把面板接上检索，复用 rankDocs', score: 3.2, file: 'D:\\proj\\memory\\journal.md' },
            ],
          }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: sidebar.service } });
  await flush();

  const input = findByClass(mounted.tree(), 'dsh-memory-delta-search-input');
  check('面板上有搜索框', input?.type === 'input', String(input?.type));
  check('搜索框有说明性 placeholder', /搜索/.test(String(input?.props?.placeholder)), String(input?.props?.placeholder));

  input.props.onChange({ target: { value: '沙箱禁管道' } });
  await wait(320);
  check('停顿后自动发搜索请求', searchCalls.length === 1 && searchCalls[0].query === '沙箱禁管道', JSON.stringify(searchCalls));
  check('搜索请求带上 workspace（宿主据此定位记忆库）', searchCalls[0]?.workspace === 'D:\\proj', JSON.stringify(searchCalls[0]));

  const text = allText(mounted.tree());
  check('搜索时只显示结果（分组视图让位，避免两套列表混在一起）', text.includes('搜索结果') && !headerTexts(mounted.tree()).some((hd) => hd.includes('已在用')), text.slice(0, 200));
  check('分组头上显示命中条数', headerTexts(mounted.tree()).some((hd) => hd.includes('搜索结果') && hd.includes('2')), headerTexts(mounted.tree()).join(' | '));
  check('结果里标出命中所在的层（事实 / 流水）', text.includes('事实') && text.includes('流水'), text.slice(0, 300));
  check('结果里显示命中片段（不只是首行）', text.includes('要重定向到文件'), text.slice(0, 400));
  check('结果里显示文件名', text.includes('sandbox-no-pipe.md'), text.slice(0, 400));
  check('结果里显示 key 与日期', text.includes('sandbox-no-pipe') && text.includes('2026-09-17'), text.slice(0, 400));

  const hit = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('沙箱禁止命名管道'));
  hit.props.onClick({});
  check('点命中 → 打开对应条目文件', sidebar.opened[0]?.path === 'D:\\proj\\memory\\facts\\sandbox-no-pipe.md', JSON.stringify(sidebar.opened[0]));
  const journalHit = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('把面板接上检索'));
  journalHit.props.onClick({});
  check('流水命中也能点开（归属 journal.md）', sidebar.opened[1]?.path === 'D:\\proj\\memory\\journal.md', JSON.stringify(sidebar.opened[1]));

  // 零命中
  input.props.onChange({ target: { value: '没这个词' } });
  await wait(320);
  check('零命中时给出可操作的空态', allText(mounted.tree()).includes('没有匹配') && allText(mounted.tree()).includes('换个说法'), allText(mounted.tree()).slice(0, 260));

  // 回车立即搜（不等防抖）
  // ⚠️ 重新取一次节点：假 React 是**同步重渲染**，onChange 之后旧节点上的闭包里还是旧 query
  //    （真实浏览器里 React 会把新 props 挂到同一个 DOM 节点上，所以这不是产品 bug）。
  const before = searchCalls.length;
  findByClass(mounted.tree(), 'dsh-memory-delta-search-input').props.onChange({ target: { value: '回车立即搜' } });
  findByClass(mounted.tree(), 'dsh-memory-delta-search-input').props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  check('回车立即搜（不等防抖）', searchCalls.length === before + 1 && searchCalls.at(-1).query === '回车立即搜', JSON.stringify(searchCalls.slice(-2)));

  // 清空 → 回到分组视图
  const clearBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => allText(n).includes('清空'));
  check('有清空按钮', Boolean(clearBtn));
  clearBtn.props.onClick({});
  await flush();
  const back = allText(mounted.tree());
  check('清空后回到分组视图', !back.includes('搜索结果') && headerTexts(mounted.tree()).some((hd) => hd.includes('已在用')), back.slice(0, 200));
  check('清空后不再发搜索请求', searchCalls.length === before + 1, String(searchCalls.length));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：全局规范（工作区外，DSH 自己注入的那份） */

section('组件：全局规范');
{
  const originalFetch = globalThis.fetch;
  const withGlobal = {
    ...SAMPLE,
    global: {
      file: 'C:\\Users\\someone\\AppData\\Roaming\\dsh-desktop\\harness\\AGENTS.md',
      displayPath: '~/.dsh/AGENTS.md',
      exists: true,
      bytes: 4173,
      lines: 120,
      mtime: '2026-09-20T05:00:00.000Z',
      preview: ['# 全局记忆', '', '- 中文交流，直接给结论'],
      truncated: true,
      source: { name: 'global-AGENTS.md', bytes: 4173, mtime: '2026-09-20T04:00:00.000Z' },
    },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withGlobal) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  const headers = headerTexts(mounted.tree()).join(' | ');
  check('「已在用」里有「全局规范」一节', headers.includes('全局规范'), headers);
  check('说明它是"每个工作区都生效"（DSH 注入，不是本插件）', headers.includes('每个工作区都生效') && headers.includes('不是本插件'), headers);
  check('标题上给出文件大小与展示路径（不显示绝对路径）', headers.includes('~/.dsh/AGENTS.md') && headers.includes('4173 字节'), headers);
  check('不把绝对路径（带用户名）带到界面上', !allText(mounted.tree()).includes('someone'), allText(mounted.tree()).slice(0, 300));

  // 默认折叠：只给标题，不把整篇糊在脸上（也避免截图泄露里面的个人信息）
  const globalToggle = findAllByClass(mounted.tree(), 'dsh-memory-delta-toggle').find((n) => collectStrings(n.kids, []).join('').includes('全局规范'));
  check('全局规范默认折叠（箭头不是 is-open）', !findByClass(globalToggle, 'dsh-memory-delta-caret').props.className.includes('is-open'), String(globalToggle.props['aria-expanded']));
  check('折叠时不渲染预览内容', !allText(mounted.tree()).includes('中文交流，直接给结论'));

  globalToggle.props.onClick({});
  const expanded = allText(mounted.tree());
  check('展开后显示预览', expanded.includes('中文交流，直接给结论'), expanded.slice(0, 400));
  check('展开后说明只是前几行', expanded.includes('共 120 行'), expanded.slice(0, 500));
  check('展开后说明本库有源文件、改完要同步', expanded.includes('global-AGENTS.md') && expanded.includes('同步'), expanded.slice(0, 500));
  check('说明这份是 DSH 的管道注入、本插件只管当前工作区', expanded.includes('DSH 自带') || expanded.includes('DSH 自带的指令管道'), expanded.slice(0, 500));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：没有全局文件时也要说清状态 */

section('组件：全局规范不存在');
{
  const originalFetch = globalThis.fetch;
  const noGlobal = { ...SAMPLE, global: { displayPath: '~/.dsh/AGENTS.md', exists: false, bytes: 0, lines: 0, mtime: null, preview: [] } };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(noGlobal) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  const headers = headerTexts(mounted.tree()).join(' | ');
  check('文件不存在时给出提示而不是空白', headers.includes('全局规范') && headers.includes('还不存在'), headers);
  const toggle = findAllByClass(mounted.tree(), 'dsh-memory-delta-toggle').find((n) => collectStrings(n.kids, []).join('').includes('全局规范'));
  toggle.props.onClick({});
  check('展开后说清"建了它就会生效"', allText(mounted.tree()).includes('还没有这份文件'), allText(mounted.tree()).slice(0, 400));
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：撤回 / 删除候选（都要过行内确认条） */

section('组件：撤回与删除候选（危险动作二次确认）');
{
  const originalFetch = globalThis.fetch;
  const actionCalls = [];
  globalThis.fetch = (url, options) => {
    if (url === '/dsh-memory-delta/action') {
      const body = JSON.parse(options?.body ?? '{}');
      actionCalls.push(body);
      if (body.op === 'demote') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: 'demote', id: body.id, from: 'facts', target: 'inbox' }) });
      }
      if (body.op === 'remove') {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: 'remove', id: body.id }) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: body.op, id: body.id, target: 'facts', refs: [] }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  const standingItem = () =>
    findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('路径含非 ASCII'));
  const demoteBtn = () => findAllByClass(standingItem(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '撤回');

  check('常驻条目上有「撤回」按钮', Boolean(demoteBtn()));
  demoteBtn().props.onClick({ stopPropagation() {}, preventDefault() {} });
  check('点撤回后**没有**立刻发请求（先确认）', actionCalls.length === 0, JSON.stringify(actionCalls));
  const confirmBar = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('出现行内确认条', Boolean(confirmBar), allText(mounted.tree()).slice(0, 200));
  check(
    '确认条说清后果（回到待你确认、不再发给模型）',
    allText(confirmBar).includes('要撤回这条？') && allText(confirmBar).includes('不再发给模型'),
    allText(confirmBar),
  );

  // 取消 → 什么都不发生
  findAllByClass(confirmBar, 'dsh-memory-delta-mini')
    .find((b) => allText(b).trim() === '取消')
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  check('点取消后确认条消失且不发请求', !findByClass(mounted.tree(), 'dsh-memory-delta-confirm') && actionCalls.length === 0, String(actionCalls.length));

  // 再点一次并确认 → 发 demote
  demoteBtn().props.onClick({ stopPropagation() {}, preventDefault() {} });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-confirm'), 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认撤回'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('确认后发 op=demote + id', actionCalls[0]?.op === 'demote' && actionCalls[0]?.id === 'fact-a', JSON.stringify(actionCalls[0]));
  check(
    '撤回成功后提示"回到待你确认"',
    allText(mounted.tree()).includes('已撤回 fact-a') && allText(mounted.tree()).includes('待你确认'),
    allText(mounted.tree()).slice(0, 260),
  );

  // 候选条目：「删除」→ 同样要确认，且按钮是危险样式
  const inboxItem = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('沙箱禁止命名管道'));
  const removeBtn = findAllByClass(inboxItem, 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '删除');
  check('候选条目上有「删除」按钮', Boolean(removeBtn));
  check('删除按钮是危险样式', String(removeBtn.props.className).includes('is-danger'), String(removeBtn.props.className));
  removeBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const bar3 = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('删除也要先确认', Boolean(bar3) && allText(bar3).includes('要删除这条？'), allText(bar3));
  check('删除的确认文案说明不可恢复', allText(bar3).includes('不可恢复'), allText(bar3));
  findAllByClass(bar3, 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认删除'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('确认后发 op=remove + id', actionCalls.at(-1)?.op === 'remove' && actionCalls.at(-1)?.id === 'cand-1', JSON.stringify(actionCalls.at(-1)));
  check('删除成功后给出提示', allText(mounted.tree()).includes('已删除候选 cand-1'), allText(mounted.tree()).slice(0, 260));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：撤回/删除失败要把原因显示出来 */

section('组件：撤回失败时回显宿主原因');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url) => {
    if (url === '/dsh-memory-delta/action') {
      return Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ ok: false, error: '只能删除 inbox/ 里的候选（这条在 facts/）' }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  const item = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('路径含非 ASCII'));
  findAllByClass(item, 'dsh-memory-delta-mini')
    .find((n) => allText(n).trim() === '撤回')
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-confirm'), 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认撤回'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  const text = allText(mounted.tree());
  check('撤回失败时回显宿主原因', text.includes('撤回失败') && text.includes('只能删除 inbox/'), text.slice(0, 300));
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：工作区规范（可点编辑） */

section('组件：工作区规范');
{
  const originalFetch = globalThis.fetch;
  const sidebar = fakeSidebar();
  const withRules = {
    ...SAMPLE,
    workspaceRules: [
      { name: 'AGENTS.md', exists: true, file: 'D:\\proj\\AGENTS.md', bytes: 1200, mtime: '2026-09-20T05:00:00.000Z' },
      { name: 'AGENTS.local.md', exists: true, file: 'D:\\proj\\AGENTS.local.md', bytes: 800, mtime: '2026-09-20T05:00:00.000Z' },
    ],
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withRules) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: sidebar.service } });
  await flush();

  const headers = headerTexts(mounted.tree()).join(' | ');
  check('「已在用」里有「工作区规范」一节', headers.includes('工作区规范'), headers);
  check('说明它只在本工作区生效、每轮注入', headers.includes('只在本工作区生效') && headers.includes('每轮注入'), headers);
  const text = allText(mounted.tree());
  check('列出两个文件与大小', text.includes('AGENTS.md') && text.includes('AGENTS.local.md') && text.includes('1200 字节'), text.slice(0, 400));

  const editBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '编辑');
  check('有「编辑」按钮（工作区内的文件可直接进编辑器）', Boolean(editBtn));
  editBtn.props.onClick({});
  check('点编辑 → 走 openFile 打开该文件', sidebar.opened[0]?.path === 'D:\\proj\\AGENTS.md', JSON.stringify(sidebar.opened[0]));

  globalThis.fetch = originalFetch;

  // 没有规范文件时给出可操作的空态
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SAMPLE, workspaceRules: [] }) });
  const empty = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  const emptyText = allText(empty.tree());
  check('没有工作区规范时说明"建了就生效"', emptyText.includes('还没有 AGENTS.md') && emptyText.includes('AGENTS.local.md'), emptyText.slice(0, 400));
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：归档条目要列出来并能「取回」 */

section('组件：已归档列出条目 + 取回');
{
  const originalFetch = globalThis.fetch;
  const sidebar = fakeSidebar();
  const calls = [];
  const withArchive = {
    ...SAMPLE,
    counts: { ...SAMPLE.counts, archive: 1 },
    archive: [
      { id: 'retired-fact', type: 'fact', key: 'retired-fact', status: 'expired', date: '2026-09-01', line: '这条不再适用了', file: 'D:\\proj\\memory\\archive\\retired-fact.md' },
    ],
  };
  globalThis.fetch = (url, options) => {
    if (url === '/dsh-memory-delta/action') {
      const body = JSON.parse(options?.body ?? '{}');
      calls.push(body);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: body.op, id: body.id, from: 'archive', target: 'inbox' }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withArchive) });
  };

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: sidebar.service } });
  await flush();

  // 「已归档」默认折叠（2026-09-23）→ 先点开它，再验里面列了条目
  const archiveHead = findByProp(mounted.tree(), 'key', 'stage:archive');
  const archiveToggle = findAllByClass(archiveHead, 'dsh-memory-delta-toggle')[0];
  check('（前置）「已归档」默认是收起的 —— 退场的旧结论不该挤占在用的条目', archiveToggle.props['aria-expanded'] === 'false', String(archiveToggle.props['aria-expanded']));
  archiveToggle.props.onClick({});

  const text = allText(mounted.tree());
  check('已归档组里列出了归档条目本身（不只是条数）', text.includes('这条不再适用了') && text.includes('retired-fact.md'), text.slice(-500));
  check('归档分组头按**分类**分（第一层）：三个默认分类都在', ['已蒸馏', '已废弃', '暂时不用'].every((n) => headerTexts(mounted.tree()).some((hd) => hd.includes(n))), headerTexts(mounted.tree()).join(' | '));

  const restoreBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '取回');
  check('归档条目上有「取回」按钮', Boolean(restoreBtn));
  restoreBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  check('取回也要先确认（点一次不发请求）', calls.length === 0, JSON.stringify(calls));
  const bar = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('确认条说清"回到待你确认、再提升才生效"', allText(bar).includes('要取回这条？') && allText(bar).includes('提升'), allText(bar));
  findAllByClass(bar, 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认取回'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('确认后发 op=restore', calls[0]?.op === 'restore' && calls[0]?.id === 'retired-fact', JSON.stringify(calls[0]));
  check('取回成功后给出提示', allText(mounted.tree()).includes('已取回 retired-fact'), allText(mounted.tree()).slice(0, 300));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：归档时选分类 + 改归档分类（2026-09-23） */

section('组件：归档分类（归档时选 + 事后改）');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  const withArchive = {
    ...SAMPLE,
    archive: [{ id: 'a9', type: 'fact', status: 'superseded', topic: '某个主题', category: '已蒸馏', tags: ['dsh'], line: '一条归档', date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\a9.md' }],
    counts: { ...SAMPLE.counts, archive: 1 },
  };
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url === '/dsh-memory-delta/action') {
      calls.push(body);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: body.op, id: body.id, status: 'expired', category: body.category ?? '已蒸馏', from: 'facts', target: 'archive' }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withArchive) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();

  /**
   * ①-b 「归档分类」下拉里到底能给哪些（用户 2026-09-29 反馈："可选的归档分组里有已过期等，
   * 目前只保留已废弃和暂时不用，其他清理掉"）。
   *
   * 旧实现是 `[两个预设, 其它退场, ...库里用过的所有分类]` —— 于是**库里有 已蒸馏（20 条）/
   * 已过期（旧 host 写下的）**，下拉里就真的能选到它们：
   *   · 「已蒸馏」列出来 = 让人以为"我可以自己声称蒸馏过了"（它是 supersede 的自动归类）；
   *   · 「已过期」列出来 = 在库里分裂出第二个近义分组（现在叫「已废弃」）。
   */
  const optionValues = (node, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) optionValues(n, out);
      return out;
    }
    if (node.type === 'option' && node.props && node.props.value !== undefined) out.push(String(node.props.value));
    optionValues(node.kids ?? node.children, out);
    return out;
  };
  const catDatalist = findByProp(mounted.tree(), 'id', 'dsh-memory-delta-category-options');
  const catOptions = catDatalist ? optionValues(catDatalist) : [];
  check('分类下拉只给「已废弃 / 暂时不用」两个（不再把库里用过的分类一股脑列出来）', catOptions.length === 2 && catOptions.includes('已废弃') && catOptions.includes('暂时不用'), catOptions.join(' | '));
  check('下拉里**没有**「已蒸馏」（它是自动归类，不该给人选）', !catOptions.includes('已蒸馏'), catOptions.join(' | '));
  check('下拉里**没有**「已过期」（旧默认名，会裂出第二个近义分组）', !catOptions.includes('已过期'), catOptions.join(' | '));
  check('下拉里**没有**「其它退场」（内部兜底值，不是给人选的）', !catOptions.includes('其它退场'), catOptions.join(' | '));
  // 但**用户自建**的分类要给回来（否则每次都得重打一遍）
  {
    const orig = globalThis.fetch;
    const custom = { ...withArchive, archive: [...withArchive.archive, { id: 'a10', type: 'fact', status: 'expired', category: '等 V2 再说', tags: [], line: '自建分类的一条', date: '2026-09-12', file: 'D:\\proj\\memory\\archive\\a10.md' }] };
    globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(custom) });
    const m = mountPanel({ scope: { sessionId: 's1b', cwd: 'D:\\proj' } });
    await flush();
    const dl = findByProp(m.tree(), 'id', 'dsh-memory-delta-category-options');
    const opts = dl ? optionValues(dl) : [];
    check('库里**用户自建**的分类仍然给候选', opts.includes('等 V2 再说') && opts.includes('已废弃') && opts.includes('暂时不用') && !opts.includes('已蒸馏'), opts.join(' | '));
    globalThis.fetch = orig;
  }

  // ① 归档时选分类：**默认「已废弃」**（手动归档最常见的理由）+ 可自己写一个
  //    ⚠️「已蒸馏」**不在**预设里 —— 那是"被取代/结论已搬进文档"的自动归类，由 mem supersede 落
  const btns = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini');
  btns.find((b) => allText(b).trim() === '归档').props.onClick({ stopPropagation() {}, preventDefault() {} });
  const bar = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  const presets = findAllByClass(bar, 'dsh-memory-delta-mini').filter((b) => /^✓?\s*(已废弃|暂时不用)$/.test(allText(b).trim()));
  check('手动归档给两个预设：「已废弃」（默认选中）+「暂时不用」', presets.length === 2 && String(presets[0].props.className).includes('is-on') && allText(presets[0]).trim() === '✓ 已废弃', allText(bar));
  check('「已蒸馏」**不是**手动归档的选项（它是取代/蒸馏的自动归类）', !allText(bar).includes('✓ 已蒸馏') && !findAllByClass(bar, 'dsh-memory-delta-mini').some((b) => allText(b).trim() === '已蒸馏'), allText(bar));
  // 「已蒸馏从哪来」的说明搬到了归档按钮的 hover 说明里（确认条只留必要的一句，别挤成一坨）
  const archBtn = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '归档');
  check('归档按钮的 hover 说明里讲清「已蒸馏」从哪来', /已蒸馏/.test(String(archBtn.props.title)) && /supersede/.test(String(archBtn.props.title)), String(archBtn.props.title));
  const firstPreset = presets[0] || null;
  check('选中的那个**看得出被选中**（✓ + is-on + aria-pressed）', Boolean(firstPreset) && allText(firstPreset).trim().startsWith('✓') && firstPreset.props['aria-pressed'] === 'true', `${firstPreset ? allText(firstPreset) : '(没有预设按钮)'}`);
  check('行内说明"现在会归到哪一类"', allText(bar).includes('→ 归到「已废弃」'), allText(bar));
  // 「暂时不用」是给"可能再启用"的条目用的 —— 点它，行内说明跟着变
  // ⚠️ 先取节点再断言 + 判空，别一路链式找：旧实现下这里会是 undefined，
  // 对照组会变成 TypeError 直接中断测试进程（而不是"一条失败"）
  const parkedBtn = findAllByClass(bar, 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '暂时不用');
  if (parkedBtn) parkedBtn.props.onClick({ stopPropagation() {} });
  const barParked = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('可以改选「暂时不用」（可能再启用的那些）', Boolean(parkedBtn) && allText(barParked).includes('→ 归到「暂时不用」') && allText(barParked).includes('✓ 暂时不用'), allText(barParked));
  // 换回默认的「已废弃」，后面的断言沿用这个分类
  const backBtn = findAllByClass(barParked, 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '已废弃');
  if (backBtn) backBtn.props.onClick({ stopPropagation() {} });
  check('可以自己写一个分类（输入框在）', findByClass(bar, 'dsh-memory-delta-topic').kids.some((k) => k.type === 'input'), 'input');
  // 视觉：归档**不是**危险动作（能取回）→ 确认条不刷红（用户实测"一片红，难看而且不清晰"）
  check('归档的确认条**不刷红**（红色留给删除这种不可逆动作）', !String(bar.props.className).includes('is-danger'), String(bar.props.className));
  check('确认归档的按钮也不是红的', !String(findAllByClass(bar, 'dsh-memory-delta-mini').find((b) => allText(b).includes('确认归档')).props.className).includes('is-danger'), 'go');
  // 自己写 → 行内说明与发出的分类都跟着变
  const catInput = findAllByClass(bar, 'dsh-memory-delta-topic').flatMap((d) => d.kids).find((k) => k && k.type === 'input');
  catInput.props.onChange({ target: { value: '演示用分类' } });
  const bar2 = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('自己写的分类会显示在"归到哪一类"里', allText(bar2).includes('→ 归到「演示用分类」'), allText(bar2));
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-confirm'), 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认归档'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('确认归档时把**选中的分类**一起发出去', calls[0]?.op === 'archive' && calls[0]?.category === '演示用分类', JSON.stringify(calls[0]));
  check('回执里说明归到哪一类', allText(mounted.tree()).includes('分类「演示用分类」'), allText(mounted.tree()).slice(0, 200));

  // ② 归档条目行上有「分类」按钮 → 行内输入 → op=category
  openArchive(mounted);
  openArchiveTopic(mounted, 'archive:archive:已蒸馏/某个主题');
  const catBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '分类');
  check('归档条目上有「分类」按钮（常驻条目没有 —— 它还没退场）', Boolean(catBtn), '分类');
  check('常驻条目的按钮里没有「分类」', !findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').some((b) => allText(b).trim() === '分类'), 'standing');
  catBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  const input = findByClass(mounted.tree(), 'dsh-memory-delta-topic').kids.find((k) => k.type === 'input');
  check('行内输入预填当前分类', input?.props?.value === '已蒸馏', String(input?.props?.value));
  {
    const ev = { key: '2', stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    input.props.onKeyDown(ev);
    check('分类输入框的 keydown 不阻止默认行为（否则打不进字）', ev.prevented !== true && ev.stopped === true, JSON.stringify(ev));
  }
  input.props.onChange({ target: { value: '已废弃' } });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-topic'), 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('保存'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  const catCall = calls.find((c) => c.op === 'category');
  check('改分类发 op=category + 新分类', catCall?.id === 'a9' && catCall?.category === '已废弃', JSON.stringify(catCall));

  // ③ 删除候选（不可逆）—— 那一条**必须**是红的
  const delBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '删除');
  if (delBtn) {
    delBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
    const delBar = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
    check('删除候选的确认条**是红的**（不可逆动作才配红色）', String(delBar.props.className).includes('is-danger'), String(delBar.props.className));
  } else {
    check('（跳过）收件箱里没有候选可删', true, 'n/a');
  }
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：常驻条目也能手动归档 */

section('组件：常驻条目的「归档」按钮');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, options) => {
    if (url === '/dsh-memory-delta/action') {
      const body = JSON.parse(options?.body ?? '{}');
      calls.push(body);
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: body.op, id: body.id, status: 'expired', from: 'facts' }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  const item = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('路径含非 ASCII'));
  const archiveBtn = findAllByClass(item, 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '归档');
  check('常驻条目上有「归档」按钮', Boolean(archiveBtn));
  archiveBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  check('归档也要先确认', calls.length === 0 && Boolean(findByClass(mounted.tree(), 'dsh-memory-delta-confirm')), JSON.stringify(calls));
  const bar = findByClass(mounted.tree(), 'dsh-memory-delta-confirm');
  check('确认文案区分"归档"与"取代"（贴在归档按钮的 hover 说明上）', /supersede/.test(String(findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').find((b) => allText(b).trim() === '归档')?.props.title)), 'title');
  findAllByClass(bar, 'dsh-memory-delta-mini')
    .find((b) => allText(b).includes('确认归档'))
    .props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('确认后发 op=archive', calls[0]?.op === 'archive' && calls[0]?.id === 'fact-a', JSON.stringify(calls[0]));
  check('归档成功后提示"搜得到、也能取回"', allText(mounted.tree()).includes('已归档 fact-a') && allText(mounted.tree()).includes('取回'), allText(mounted.tree()).slice(0, 300));

  globalThis.fetch = originalFetch;
}

/* --------------------------- 组件：按日期分组（第三个维度） */

section('组件：类型 / 标签 / 日期 三个维度可切换');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  const seg = findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0];
  const segBtn = (label) => seg.kids.find((n) => allText(n).trim() === label);
  check('头部有四个维度按钮', ['主题', '类型', '标签', '日期'].every((t) => allText(seg).includes(t)), allText(seg));
  check('默认是「主题」选中', String(segBtn('主题').props.className).includes('is-on'), String(segBtn('主题').props.className));

  segBtn('日期').props.onClick({});
  const headers = headerTexts(mounted.tree()).join(' | ');
  // SAMPLE 的 today = 2026-09-17；条目日期是 09-17 / 09-16 / 09-01
  check('切到日期视图：分组头变成日期', headers.includes('2026-09-17') && headers.includes('2026-09-16') && headers.includes('2026-09-01'), headers);
  check('今天的组带人话标注', headers.includes('2026-09-17（今天）'), headers);
  check('新的日期排前面（09-17 在 09-01 之前）', headers.indexOf('2026-09-17') < headers.indexOf('2026-09-01'), headers);
  check('日期视图里不再按类型分组', !headers.includes('（facts）') && !headers.includes('（decisions）'), headers);
  const text = allText(mounted.tree());
  check('日期视图里条目自己标出是事实还是决策', text.includes('事实') && text.includes('决策'), text.slice(0, 500));

  // 切回去不影响其它维度
  segBtn('类型').props.onClick({});
  check('能切回类型视图', headerTexts(mounted.tree()).join(' | ').includes('（facts）'), headerTexts(mounted.tree()).join(' | '));

  globalThis.fetch = originalFetch;
}

/* ------------------- 组件：主题归纳（默认维度）+ 行内「归类」+ 三阶段共用维度 */

section('组件：按主题归纳与「归类」按钮');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    // 动作路由的真实回执形状：`{ ok, op, id, topic }`（topic 为 null = 已清除）
    const payload =
      url === '/dsh-memory-delta/action'
        ? { ok: true, op: body?.op, id: body?.id, topic: body?.topic ? body.topic : null }
        : SAMPLE;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  // 默认主题视图：命名组在前、未归类在后；条目行上**不再重复**标主题（分组头已经说了）
  const headers = headerTexts(mounted.tree()).join(' | ');
  check('默认按主题分组：命名组与「未归类」都在（且同层内命名组在前）', Boolean(sectionByKey(mounted, 'standing:topic:环境与沙箱')) && Boolean(sectionByKey(mounted, 'standing:topic:\u0000untopic')) && orderedSectionKeys(mounted.tree()).indexOf('standing:topic:环境与沙箱') < orderedSectionKeys(mounted.tree()).indexOf('standing:topic:\u0000untopic'), orderedSectionKeys(mounted.tree()).join(' > '));
  check('未归类组给一句"怎么做"', headers.includes('归类'), headers);
  check('主题视图里条目行不重复标主题', findAllByClass(mounted.tree(), 'is-topic').length === 0, String(findAllByClass(mounted.tree(), 'is-topic').length));

  // 换成类型视图：条目行要自己标出主题（那时分组头是事实/决策，主题得看行）
  selectDimension(mounted, '类型');
  const chips = findAllByClass(mounted.tree(), 'is-topic');
  check('类型视图里条目行标出主题', chips.length >= 1 && allText(chips[0]).includes('环境与沙箱'), chips.map((c) => allText(c)).join('|'));

  // 「归类」：行内输入（已有主题做候选）→ 保存 → 发 op=topic
  // ⚠️ 按**条目内容**定位那一行：面板上每个条目都有「归类」，抓到第一个会点错行
  const targetRow = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').find((n) => allText(n).includes('记忆的事实层只能由人确认后写入'));
  check('找到目标条目行（dec-b）', Boolean(targetRow), allText(targetRow ?? {}).slice(0, 120));
  const topicBtn = findAllByClass(targetRow, 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '归类');
  check('条目上有「归类」按钮', Boolean(topicBtn), findAllByClass(targetRow, 'dsh-memory-delta-mini').map((n) => allText(n)).join('|'));
  topicBtn.props.onClick({ stopPropagation() {} });
  const row = findByClass(mounted.tree(), 'dsh-memory-delta-topic');
  const input = row && row.kids.find((k) => k.type === 'input');
  check('点「归类」展开行内输入', Boolean(input), row ? collectStrings(row.kids, []).join('|') : 'no-row');
  check('输入框带已有主题候选（datalist）', input?.props?.list === 'dsh-memory-delta-topic-options', String(input?.props?.list));
  {
    // 同样的坑：输入框上的按键处理器不能 preventDefault（见「整理文件名」那一节的说明）
    const ev = { key: '7', stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    input.props.onKeyDown(ev);
    check('归类输入框的 keydown 不阻止默认行为', ev.prevented !== true && ev.stopped === true, JSON.stringify(ev));
  }
  {
    const options = findByProp(mounted.tree(), 'id', 'dsh-memory-delta-topic-options');
    // 假 React 是 `h(type, props, ...kids)`，所以传进去的数组会变成 kids[0] —— 摊平一层再取
    const values = options ? options.kids.flat().filter(Boolean).map((o) => o.props?.value) : [];
    check('候选里有库里已有的主题', values.includes('环境与沙箱'), JSON.stringify(values));
  }

  input.props.onChange({ target: { value: 'DSH 插件开发' } });
  const save = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '保存');
  check('输入行有「保存」', Boolean(save));
  save.props.onClick({ stopPropagation() {} });
  await flush();
  const topicCall = calls.find((c) => c.body && c.body.op === 'topic');
  check('归类发的是 op=topic（复用动作路由）', Boolean(topicCall) && topicCall.body.id === 'dec-b' && topicCall.body.topic === 'DSH 插件开发', JSON.stringify(topicCall));
  check('归类成功后给一句回执', allText(mounted.tree()).includes('已归类'), allText(mounted.tree()).slice(0, 200));

  globalThis.fetch = originalFetch;
}

section('组件：维度作用于三个阶段（待你确认 / 已在用 / 已归档）');
{
  const originalFetch = globalThis.fetch;
  // 三个阶段各有两个主题 —— 主题分组头应当**在每个阶段内部**出现
  const THREE = {
    ...SAMPLE,
    inbox: [
      { id: 'i1', type: 'fact', topic: 'DSH 插件开发', tags: ['dsh'], line: '候选一', date: '2026-09-17', file: 'D:\\proj\\memory\\inbox\\i1.md' },
      { id: 'i2', type: 'decision', topic: 'DSH 技能', tags: [], line: '候选二', date: '2026-09-17', file: 'D:\\proj\\memory\\inbox\\i2.md' },
    ],
    archive: [
      // 三条覆盖三种情况：两条**不写 topic**（应落到归档默认分类「已废弃」/「已蒸馏」），一条自己归过类
      { id: 'a1', type: 'fact', status: 'expired', tags: ['dsh'], line: '老的坑一', date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\a1.md' },
      { id: 'a2', type: 'decision', status: 'superseded', tags: [], line: '老的坑二', date: '2026-09-09', file: 'D:\\proj\\memory\\archive\\a2.md' },
      { id: 'a3', type: 'fact', status: 'superseded', topic: '我自己建的主题', tags: ['dsh'], line: '老的坑三', date: '2026-09-08', file: 'D:\\proj\\memory\\archive\\a3.md' },
    ],
    counts: { ...SAMPLE.counts, inbox: 2, archive: 3 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(THREE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();

  check('已在用里按主题分了组', Boolean(findByProp(mounted.tree(), 'key', 'standing:topic:环境与沙箱')), headerTexts(mounted.tree()).join(' | '));
  check('待你确认里也按主题分了组（不再平铺）', Boolean(findByProp(mounted.tree(), 'key', 'inbox:topic:DSH 插件开发')) && Boolean(findByProp(mounted.tree(), 'key', 'inbox:topic:DSH 技能')), headerTexts(mounted.tree()).join(' | '));

  // 归档层 = **分类 → 主题 → 条目** 三层（用户 2026-09-23 定的结构，主题行默认收起）
  openArchive(mounted);
  const headers2 = headerTexts(mounted.tree()).join(' | ');
  check('第一层是分类：没写 category 的过期条目落「已废弃」', Boolean(findByProp(mounted.tree(), 'key', 'archive:archive:已废弃')), headers2);
  check('第一层是分类：没写 category 的取代条目落「已蒸馏」', Boolean(findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏')), headers2);
  const catSup = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏');
  // 主题行**默认收起**：点开之前，主题里的条目不在树里
  const subClosed = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/我自己建的主题');
  check('第二层是主题行：默认**收起**，点开之前看不到它里面的条目', Boolean(subClosed) && !allText(mounted.tree()).includes('老的坑三'), allText(subClosed || { kids: [] }).slice(0, 80));
  openArchiveTopic(mounted, 'archive:archive:已蒸馏/我自己建的主题');
  const subSection = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/我自己建的主题');
  // 主题行**只显示自己的名字**（不拼 `分类 › 主题` —— 用户反馈那样"已过期 下面一堆 已过期>…"很违和）；
  // 完整路径仍在分组的 hover 提示里，信息没丢
  check('第二层是主题行：缩进在分类下面（标题只写主题名，不带分类前缀）', Boolean(subSection) && headerTexts(subSection).some((hd) => hd.startsWith('我自己建的主题') && !hd.includes('已蒸馏 ›')), headerTexts(subSection || { kids: [] }).join(' / '));
  check('点开之后才看到这条条目', allText(subSection).includes('老的坑三'), allText(subSection || { kids: [] }).slice(0, 80));
  const subToggle = findAllByClass(subSection, 'dsh-memory-delta-toggle')[0];
  check('完整路径 `分类 › 主题` 仍在 hover 提示里', String(subToggle.props.title).includes('已蒸馏 › 我自己建的主题'), String(subToggle.props.title));
  check('分类头上说明了这一类为什么退场', allText(catSup).includes('搬进文档') || allText(catSup).includes('出处'), allText(catSup).slice(0, 140));
  check('头部**不再**有「退场原因」档位（用户反馈不需要）', !allText(findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0]).includes('退场原因'), allText(findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0]));

  // 换维度：三个阶段一起跟着变
  selectDimension(mounted, '类型');
  check('切到类型：待你确认与已在用都改按类型分组', Boolean(findByProp(mounted.tree(), 'key', 'inbox:type:facts')) && Boolean(findByProp(mounted.tree(), 'key', 'standing:type:facts')), headerTexts(mounted.tree()).join(' | '));
  check('切到类型：归档层也跟着（不再是固定视角）', Boolean(findByProp(mounted.tree(), 'key', 'archive:type:facts')), headerTexts(mounted.tree()).join(' | '));
  check('切到类型后归档里不再有主题分组头（视角已让位）', !findByProp(mounted.tree(), 'key', 'archive:exit:已蒸馏'), headerTexts(mounted.tree()).join(' | '));

  globalThis.fetch = originalFetch;
}

section('组件：归档分类是**容器**（分类头总在、条数报整类、小主题挂在它体内）');
{
  const originalFetch = globalThis.fetch;
  /**
   * 夹具照着**真实库**的形状做（用户 2026-09-23 反馈的 bug 就是这个形状）：
   *  · 「已蒸馏」20 条**全在子主题里** → 旧实现"分类下没有直接条目就不出分类头" → **整类消失**
   *  · 「已废弃」1 条直接挂 + 2 条在主题行里 → 旧实现分类头只报 1 条（看着像"这一类只有一条"）
   */
  const CATSTORE = {
    ...SAMPLE,
    inbox: [],
    archive: [
      { id: 's1', type: 'fact', key: 's1', status: 'superseded', topic: 'DSH 插件开发', tags: ['dsh'], date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\s1.md', line: '蒸馏一' },
      { id: 's2', type: 'fact', key: 's2', status: 'superseded', topic: 'DSH 插件开发', tags: ['dsh'], date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\s2.md', line: '蒸馏二' },
      { id: 's3', type: 'fact', key: 's3', status: 'superseded', topic: '记忆机制本身', tags: ['dsh'], date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\s3.md', line: '蒸馏三' },
      { id: 'e1', type: 'fact', key: 'e1', status: 'expired', tags: ['dsh'], date: '2026-09-11', file: 'D:\\proj\\memory\\archive\\e1.md', line: '过期直接一条' },
      { id: 'e2', type: 'fact', key: 'e2', status: 'expired', topic: '环境与沙箱', tags: ['dsh'], date: '2026-09-11', file: 'D:\\proj\\memory\\archive\\e2.md', line: '过期子主题一' },
      { id: 'e3', type: 'fact', key: 'e3', status: 'expired', topic: '环境与沙箱', tags: ['dsh'], date: '2026-09-11', file: 'D:\\proj\\memory\\archive\\e3.md', line: '过期子主题二' },
    ],
    counts: { ...SAMPLE.counts, inbox: 0, archive: 6 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(CATSTORE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  openArchive(mounted);

  const heads = headerTexts(mounted.tree()).join(' | ');
  const sup = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏');
  const exp = findByProp(mounted.tree(), 'key', 'archive:archive:已废弃');
  /** 某个小节**自己**的分组头条数（DFS 先命中它自己的头，再进体里的子主题）。 */
  const countOf = (sec) => allText(findByClass(sec, 'dsh-memory-delta-count'));

  // ① 分类头**无条件出现**：这一类哪怕一条直接条目都没有，也得出头（否则整类看着像消失了）
  check('分类头总在：条目全在子主题里的「已蒸馏」也有分组头', Boolean(sup), heads);
  // ② 条数是**整类**（含小主题里的），不是"直接挂在它下面的那几条"
  check('分类头的条数报整类：「已蒸馏」= 3（3 条都在子主题里）', Boolean(sup) && countOf(sup) === '3', `${countOf(sup)} / ${allText(sup).slice(0, 120)}`);
  check('分类头的条数报整类：「已废弃」= 3（1 条直接 + 2 条在子主题里），不是 1', Boolean(exp) && countOf(exp) === '3', `${countOf(exp)} / ${allText(exp).slice(0, 120)}`);
  // ③ 主题行**挂在分类体内**（嵌套），不再跟分类头平级排成一长串
  check('主题行嵌套在分类体内（不是平级跟在后面）', Boolean(findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/DSH 插件开发')) && Boolean(findByProp(mounted.tree(), 'key', 'archive:archive:已废弃/环境与沙箱')), orderedSectionKeys(mounted.tree()).join(' > '));
  check('没主题的条目直接列在分类下（不用点开）', allText(exp).includes('过期直接一条'), allText(exp).slice(0, 200));
  // 主题行里的条目点开才见（用户 2026-09-29 定）
  openArchiveTopic(mounted, 'archive:archive:已蒸馏/DSH 插件开发');
  openArchiveTopic(mounted, 'archive:archive:已蒸馏/记忆机制本身');
  openArchiveTopic(mounted, 'archive:archive:已废弃/环境与沙箱');
  const supOpen = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏');
  const expOpen = findByProp(mounted.tree(), 'key', 'archive:archive:已废弃');
  check('点开主题后，主题里的条目挂在**同一个分类容器**里', allText(supOpen).includes('蒸馏一') && allText(supOpen).includes('蒸馏三') && allText(expOpen).includes('过期子主题一'), allText(supOpen).slice(0, 200));
  // ④ 「选本组」选的是**整类**（含主题里的），与分组头的条数一致 —— 否则按钮说 1 条、头说 3 条
  const expBar = findByClass(expOpen, 'dsh-memory-delta-groupbar');
  const supBar = findByClass(supOpen, 'dsh-memory-delta-groupbar');
  check('「选本组」按整类算：「已废弃」给 3 条', allText(expBar).includes('选本组 3 条'), allText(expBar));
  check('「选本组」按整类算：没有直接条目的「已蒸馏」也给 3 条', allText(supBar).includes('选本组 3 条'), allText(supBar));
  // ⑤ 大类主题视觉上分得开：分类头 is-category、体内主题行 is-nested（不再叠缩进）
  check('分类头带 is-category（比主题行更重的标题）', String(supOpen.props.className).includes('is-category'), String(supOpen.props.className));
  const nested = findByProp(supOpen, 'key', 'archive:archive:已蒸馏/DSH 插件开发');
  check('容器体内的主题行带 is-nested（缩进由容器体给，不叠一层）', String(nested.props.className).includes('is-nested'), String(nested.props.className));
  // ⑥ 收起分类头 = 整类（连同主题行）一起收
  const catToggle = findAllByClass(supOpen, 'dsh-memory-delta-toggle')[0];
  catToggle.props.onClick({});
  await flush();
  check('收起分类头后，它的主题行也一起收起来（真嵌套）', !findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/DSH 插件开发') && Boolean(findByProp(mounted.tree(), 'key', 'archive:archive:已废弃')), orderedSectionKeys(mounted.tree()).join(' > '));
  // ⑦ **三个**默认分类永远在（用户 2026-09-29 定："空的就是 0 条"）
  const onlyExpired = {
    ...CATSTORE,
    archive: CATSTORE.archive.filter((e) => e.status !== 'superseded'),
    counts: { ...SAMPLE.counts, inbox: 0, archive: 4 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(onlyExpired) });
  const m2 = mountPanel({ scope: { sessionId: 's2', cwd: 'D:\\proj' } });
  await flush();
  openArchive(m2);
  const supEmpty = findByProp(m2.tree(), 'key', 'archive:archive:已蒸馏');
  check('一条「已蒸馏」都没有时，分类头照样在，条数报 0', Boolean(supEmpty) && countOf(supEmpty) === '0', `${countOf(supEmpty)} / ${headerTexts(m2.tree()).join(' | ')}`);
  check('0 条的分类不出「选本组 0 条」这种没意义的工具条', !findByClass(supEmpty, 'dsh-memory-delta-groupbar'), allText(supEmpty));
  // 「暂时不用」是第三个默认分类：没有条目时也常驻，并说清它跟「已废弃」的区别
  const parkedEmpty = findByProp(m2.tree(), 'key', 'archive:archive:暂时不用');
  check('「暂时不用」也是常驻默认分类（0 条也在）', Boolean(parkedEmpty) && countOf(parkedEmpty) === '0', `${countOf(parkedEmpty)} / ${headerTexts(m2.tree()).join(' | ')}`);
  check('「暂时不用」的说明讲清"还会再启用"（否则跟「已废弃」分不清）', allText(parkedEmpty).includes('暂时用不上') && allText(parkedEmpty).includes('取回'), allText(parkedEmpty).slice(0, 120));
  check('「已废弃」的说明讲清"不会再启用"', /不会/.test(allText(findByProp(m2.tree(), 'key', 'archive:archive:已废弃'))), allText(findByProp(m2.tree(), 'key', 'archive:archive:已废弃')).slice(0, 120));
  // ⑧ 旧默认名 `已过期`（v1.2.x 写进文件的那些）按「已废弃」归组，不会裂成两个分组
  const legacy = {
    ...CATSTORE,
    archive: CATSTORE.archive.map((e) => (e.id === 'e1' ? { ...e, category: '已过期' } : e)),
    counts: { ...SAMPLE.counts, inbox: 0, archive: 6 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(legacy) });
  const m3 = mountPanel({ scope: { sessionId: 's3', cwd: 'D:\\proj' } });
  await flush();
  openArchive(m3);
  check('老条目里的 `category: 已过期` 并入「已废弃」', Boolean(findByProp(m3.tree(), 'key', 'archive:archive:已废弃')) && !findByProp(m3.tree(), 'key', 'archive:archive:已过期'), headerTexts(m3.tree()).join(' | '));
  globalThis.fetch = originalFetch;
}

section('组件：每个阶段都照当前维度分组（不做"单组就不出头"的特殊处理）');
{
  const originalFetch = globalThis.fetch;
  // 只有一条候选、且没主题。**曾经**这种情况不加分组头，结果真实数据上表现为
  // "待你确认只有类型看得出分组"（用户反馈）—— 现在一致性优先：单组也照样出那个头，
  // 顺带说明"这一组是什么"。
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  check('单条候选的收件箱也照维度出分组头（「未归类」）', Boolean(sectionByKey(mounted, 'inbox:topic:\u0000untopic')), headerTexts(mounted.tree()).join(' | '));
  check('候选本身照常列出来', allText(mounted.tree()).includes('沙箱禁止命名管道'), allText(mounted.tree()).slice(0, 300));
  // 换维度也一样：日期视图下同一天也算一组
  selectDimension(mounted, '日期');
  check('换到日期视图，收件箱同样跟着走', Boolean(sectionByKey(mounted, 'inbox:date:2026-09-17')), orderedSectionKeys(mounted.tree()).join(' > '));
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：勾选 + 批量操作 + 主题改名 + 按主题搜 */

section('组件：勾选与批量操作');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    const payload =
      url === '/dsh-memory-delta/action'
        ? { ok: true, op: body?.op, action: body?.action, total: (body?.ids || []).length, succeeded: body?.ids || [], failed: [] }
        : SAMPLE;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  // 每条都有勾选框（⚠️ `findAllByClass` 是子串匹配，`...-item-head` 也会被算进来 → 用整词筛）
  const boxes = findAllByClass(mounted.tree(), 'dsh-memory-delta-check');
  const items = findAllByClass(mounted.tree(), 'dsh-memory-delta-item').filter((n) => n.props.className.split(/\s+/).includes('dsh-memory-delta-item'));
  check('每条条目都有勾选框', boxes.length === items.length && boxes.length >= 3, `${boxes.length} 勾选框 / ${items.length} 条目`);
  check('没勾选时不显示批量条', findByClass(mounted.tree(), 'dsh-memory-delta-batch') === null, 'batch bar');

  // 勾一条 → 出现批量条
  const firstBox = boxes[0];
  firstBox.props.onChange({});
  const bar = findByClass(mounted.tree(), 'dsh-memory-delta-batch');
  check('勾选后出现批量工具条', Boolean(bar), 'batch bar');
  check('批量条报出已选条数', allText(bar).includes('已选 1 条'), allText(bar));
  check('勾选框不会连带着打开文件（自己停冒泡）', typeof firstBox.props.onClick === 'function', 'onClick 存在');

  // 清空 → 批量条消失
  findAllByClass(bar, 'dsh-memory-delta-mini').find((n) => allText(n).includes('清空勾选')).props.onClick({ stopPropagation() {} });
  check('清空勾选后批量条消失', findByClass(mounted.tree(), 'dsh-memory-delta-batch') === null, 'batch bar');

  // 「选本组 N 条」= 一次选整组（这就是"按主题/类型/标签/日期批量操作"的入口）
  const groupSelect = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('选本组'));
  check('主题分组头上有「选本组」', Boolean(groupSelect), '选本组');
  groupSelect.props.onClick({ stopPropagation() {} });
  check('选本组后条数变成本组条数（2 条）', allText(findByClass(mounted.tree(), 'dsh-memory-delta-batch')).includes('已选 2 条'), allText(findByClass(mounted.tree(), 'dsh-memory-delta-batch')));

  // 批量归类：输入 → 保存 → op=batch action=topic
  findByClass(mounted.tree(), 'dsh-memory-delta-batch');
  const topicBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-batch'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('归类'));
  topicBtn.props.onClick({ stopPropagation() {} });
  const topicInput = findByClass(mounted.tree(), 'dsh-memory-delta-topic').kids.find((k) => k.type === 'input');
  {
    const ev = { key: '9', stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    topicInput.props.onKeyDown(ev);
    check('批量归类输入框的 keydown 不阻止默认行为', ev.prevented !== true && ev.stopped === true, JSON.stringify(ev));
  }
  topicInput.props.onChange({ target: { value: 'DSH 技能' } });
  const saveTopic = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-topic'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('保存归类'));
  saveTopic.props.onClick({ stopPropagation() {} });
  await flush();
  const batchCall = calls.find((c) => c.body && c.body.op === 'batch');
  check('批量归类发的是 op=batch + action=topic', batchCall?.body.action === 'topic' && batchCall.body.topic === 'DSH 技能' && batchCall.body.ids.length === 2, JSON.stringify(batchCall));
  check('批量成功后给回执并清空勾选', allText(mounted.tree()).includes('批量归类：2 条完成') && findByClass(mounted.tree(), 'dsh-memory-delta-batch') === null, allText(mounted.tree()).slice(0, 160));

  // 危险动作（撤回/归档/删除）走行内确认条，不是直接执行
  const standingBoxes = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-check');
  standingBoxes[0].props.onChange({});
  const demoteBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-batch'), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '撤回');
  demoteBtn.props.onClick({ stopPropagation() {} });
  check('批量撤回先要确认（不会直接动手）', !calls.some((c) => c.body && c.body.action === 'demote') && allText(findByClass(mounted.tree(), 'dsh-memory-delta-batch')).includes('要批量撤回这 1 条'), allText(findByClass(mounted.tree(), 'dsh-memory-delta-batch')));
  const goBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-batch'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('确认撤回'));
  goBtn.props.onClick({ stopPropagation() {} });
  await flush();
  check('确认后才真的批量撤回', calls.some((c) => c.body && c.body.op === 'batch' && c.body.action === 'demote'), JSON.stringify(calls.filter((c) => c.body && c.body.op === 'batch').slice(-1)));

  // 批量**归档**也要能选/新建分类（2026-09-29：以前批量那条路没分类入口，全落进「已废弃」）
  {
    const before = calls.length;
    const boxes = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-check');
    boxes[0].props.onChange({});
    const archBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-batch'), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '归档');
    archBtn.props.onClick({ stopPropagation() {} });
    const bar = findByClass(mounted.tree(), 'dsh-memory-delta-batch');
    // ⚠️ 先取节点再断言，**不要**一路链式 find（旧实现下这里会是 null，
    // 对照组跑起来就变成 TypeError 直接中断测试进程，而不是"一条失败"）
    const catBox = findByClass(bar, 'dsh-memory-delta-topic');
    check('批量归档的确认条里有分类选择（预设 + 可自己写）', Boolean(catBox) && allText(bar).includes('✓ 已废弃') && (catBox ? catBox.kids.some((k) => k.type === 'input') : false), allText(bar));
    check('批量归档的确认条说明"全归到哪一类"', allText(bar).includes('→ 全归到「已废弃」'), allText(bar));
    const catInput = catBox ? catBox.kids.find((k) => k.type === 'input') : null;
    if (catInput) catInput.props.onChange({ target: { value: '演示用分类' } });
    const bar2 = findByClass(mounted.tree(), 'dsh-memory-delta-batch');
    check('批量归档自己写的分类会显示出来', allText(bar2).includes('→ 全归到「演示用分类」'), allText(bar2));
    const goArch = findAllByClass(bar2, 'dsh-memory-delta-mini').find((n) => allText(n).includes('确认归档'));
    if (goArch) goArch.props.onClick({ stopPropagation() {} });
    await flush();
    const archCall = calls.slice(before).filter((c) => c.body && c.body.op === 'batch').slice(-1)[0];
    check('批量归档把选中的分类一起发出去', archCall?.body.action === 'archive' && archCall.body.category === '演示用分类', JSON.stringify(archCall));
  }

  globalThis.fetch = originalFetch;
}

section('组件：批量部分失败要如实说出来');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    const payload =
      url === '/dsh-memory-delta/action'
        ? { ok: true, op: 'batch', action: body?.action, total: 2, succeeded: [body?.ids?.[0]], failed: [{ id: body?.ids?.[1], error: '同一个 key（x）上已经有 active 条目：y' }] }
        : SAMPLE;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  findAllByClass(sectionByKey(mounted, 'inbox:topic:\u0000untopic'), 'dsh-memory-delta-check')[0].props.onChange({});
  const promoteBtn = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-batch'), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '提升');
  promoteBtn.props.onClick({ stopPropagation() {} });
  await flush();
  const text = allText(mounted.tree());
  check('部分失败时同时报成功与失败条数', /成功 1 条、失败 1 条/.test(text), text.slice(0, 240));
  check('失败原因原样显示（不是"点了没反应"）', text.includes('同一个 key'), text.slice(0, 240));
  globalThis.fetch = originalFetch;
}

section('组件：主题改名与按主题搜');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    const payload =
      url === '/dsh-memory-delta/action'
        ? { ok: true, op: body?.op, from: body?.from, to: body?.to, changed: 2 }
        : url === '/dsh-memory-delta/search'
          ? { ok: true, query: body?.query, where: 'all', topic: body?.topic ?? null, total: 1, truncated: false, matches: [{ id: 'x', where: 'facts', line: '打桩的命中', snippet: '打桩的命中', score: 1 }] }
          : SAMPLE;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  // 改主题名：分组头 → 输入 → 改名（走 op=topic-rename，全库同名主题一起改）
  const renameBtn = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('改主题名'));
  check('主题分组头上有「改主题名」', Boolean(renameBtn), '改主题名');
  renameBtn.props.onClick({ stopPropagation() {} });
  const input = findByClass(mounted.tree(), 'dsh-memory-delta-topic').kids.find((k) => k.type === 'input');
  check('改名输入框预填当前主题名', input?.props?.value === '环境与沙箱', String(input?.props?.value));
  {
    // 用户实际踩到的就是这个输入框：数字/退格打不进去（keydown 里 preventDefault 吃了默认插入）
    const ev = { key: '2', stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    input.props.onKeyDown(ev);
    check('改主题名输入框的 keydown 不阻止默认行为', ev.prevented !== true && ev.stopped === true, JSON.stringify(ev));
  }
  input.props.onChange({ target: { value: '沙箱与环境' } });
  const goRename = findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-topic'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('改名'));
  goRename.props.onClick({ stopPropagation() {} });
  await flush();
  const renameCall = calls.find((c) => c.body && c.body.op === 'topic-rename');
  check('改名发的是 op=topic-rename（from/to）', renameCall?.body.from === '环境与沙箱' && renameCall.body.to === '沙箱与环境', JSON.stringify(renameCall));
  check('改名后给回执（说明改了几条）', /主题「环境与沙箱」→「沙箱与环境」（改了 2 条/.test(allText(mounted.tree())), allText(mounted.tree()).slice(0, 200));

  // 搜这组：搜索请求要带上主题筛选
  const searchBtn = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('搜这组'));
  check('主题分组头上有「搜这组」', Boolean(searchBtn), '搜这组');
  findByClass(mounted.tree(), 'dsh-memory-delta-search-input').props.onChange({ target: { value: '沙箱' } });
  await wait(320);
  searchBtn.props.onClick({ stopPropagation() {} });
  await wait(320);
  const scoped = calls.filter((c) => c.url === '/dsh-memory-delta/search' && c.body.topic);
  check('「搜这组」把主题带进了搜索请求', scoped.length >= 1 && scoped.at(-1).body.topic === '环境与沙箱', JSON.stringify(calls.filter((c) => c.url === '/dsh-memory-delta/search').slice(-2)));
  const text = allText(mounted.tree());
  check('搜索视图里显示出主题筛选条', text.includes('主题：环境与沙箱'), text.slice(0, 240));
  const clearTopic = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => allText(n).includes('取消主题筛选'));
  check('主题筛选可以取消', Boolean(clearTopic), '取消主题筛选');
  clearTopic.props.onClick({ stopPropagation() {} });
  await wait(320);
  check('取消后搜索请求不再带主题', calls.filter((c) => c.url === '/dsh-memory-delta/search').at(-1).body.topic === undefined, JSON.stringify(calls.filter((c) => c.url === '/dsh-memory-delta/search').at(-1)));

  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：截断提示 / 切工作区（2026-09-23 审计 P2） */

section('组件：条数被截断时必须说出来（不能让"库里就这么点"成为错觉）');
{
  const originalFetch = globalThis.fetch;
  // 宿主的上限是 常驻 200 / 候选 50 / 归档 50，而 counts 报的是**真实总数** ——
  // 面板必须把"没列出来的部分"讲清楚，否则「取回」这类承诺会静默失效。
  const TRUNCATED = {
    ...SAMPLE,
    entries: SAMPLE.entries.slice(0, 1),
    inbox: SAMPLE.inbox.slice(0, 1),
    archive: [
      { id: 'a1', type: 'fact', topic: '旧主题', status: 'expired', tags: ['dsh'], line: '只列出来的一条归档', date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\a1.md' },
    ],
    counts: { ...SAMPLE.counts, active: 3, inbox: 4, archive: 7 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(TRUNCATED) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  openArchive(mounted); // 归档默认折叠（2026-09-23）
  const text = allText(mounted.tree());
  check('常驻条目被截断时给出条数与去向', /还有 2 条常驻条目没列出来/.test(text), text.slice(0, 200));
  check('候选被截断时也说出来', /还有 3 条候选没列出来/.test(text), text.slice(0, 200));
  check('归档被截断时说明缺的是更老的、以及怎么找到它们', /还有 6 条归档没列出来/.test(text) && /更老的/.test(text) && /restore/.test(text), text.slice(0, 240));
  check('流程条报的是真实总数（不是列表长度）', /已在用 3/.test(allText(findByClass(mounted.tree(), 'dsh-memory-delta-flow'))), allText(findByClass(mounted.tree(), 'dsh-memory-delta-flow')));
  globalThis.fetch = originalFetch;
}

section('组件：会话切了工作区要跟着换库');
{
  const originalFetch = globalThis.fetch;
  const stateCalls = [];
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url === '/dsh-memory-delta/state') stateCalls.push(body);
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\projA' } });
  await flush();
  check('首次按 scope.cwd 拉数据', stateCalls[0]?.workspace === 'D:\\projA', JSON.stringify(stateCalls));

  // 宿主复用页签实例、只换 scope（审计给了 better-sidebar 侧的源码证据）——
  // `workspace` 是 useState(cwd) 只取一次的旧值，没有跟随逻辑就会一直停在旧库。
  mounted.setProps({ scope: { sessionId: 's2', cwd: 'D:\\projB' } });
  await flush();
  check('scope.cwd 变了 → 立刻按新工作区重拉', stateCalls.some((c) => c.workspace === 'D:\\projB'), JSON.stringify(stateCalls));
  check('新请求确实发生了（不是只改了 state）', stateCalls.length >= 2, String(stateCalls.length));
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：检索时序与截断（2026-09-23 审计 P3） */

section('组件：检索的时序纪律（重复请求 / 过期响应 / 失败可重试）');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  /** 让某个查询**挂着不返回**，用来制造"旧响应后到"。 */
  const pending = new Map();
  const okResult = (q) =>
    ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, query: q, where: 'all', total: 1, truncated: false, lineDropped: 0, matches: [{ id: `hit-${q}`, where: 'facts', line: `命中 ${q}`, snippet: `命中 ${q}`, score: 1 }] }) });
  globalThis.fetch = (url, options) => {
    if (url !== '/dsh-memory-delta/search') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
    const body = JSON.parse(options?.body ?? '{}');
    calls.push({ query: body.query, topic: body.topic, at: Date.now() });
    if (pending.has(body.query)) {
      return new Promise((resolve) => {
        pending.get(body.query).push(() => resolve(okResult(body.query)));
      });
    }
    if (body.query === '会失败的词') return Promise.reject(new Error('沙箱里连不上'));
    return Promise.resolve(okResult(body.query));
  };

  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const box = () => findByClass(mounted.tree(), 'dsh-memory-delta-search-input');

  // ① 同一句话不重复打请求：过去去重键读的是**渲染闭包**里的值，而防抖定时器持有旧闭包
  //    → "输入后立刻回车"会发两次（一次来自定时器、一次来自回车）。
  box().props.onChange({ target: { value: '时序' } });
  box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  check('输入后立刻回车只发一次请求（不看闭包里的旧状态）', calls.filter((c) => c.query === '时序').length === 1, JSON.stringify(calls));
  await wait(320); // 让防抖那一次也过去
  check('防抖到点后也不会补发第二次', calls.filter((c) => c.query === '时序').length === 1, JSON.stringify(calls));
  check('（对照）结果确实渲染出来了', allText(mounted.tree()).includes('命中 时序'), allText(mounted.tree()).slice(0, 160));

  // ② 失败之后必须能重试：旧代码把"搜过"记在 state 上，失败也算搜过 → 再按回车发不出去，
  //    界面永远停在错误上，只能改字。
  box().props.onChange({ target: { value: '会失败的词' } });
  box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  check('搜索失败时回显宿主的原因', allText(mounted.tree()).includes('沙箱里连不上'), allText(mounted.tree()).slice(0, 200));
  const failCount = calls.filter((c) => c.query === '会失败的词').length;
  box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  check('失败之后按回车能重试（失败不算"搜过"）', calls.filter((c) => c.query === '会失败的词').length === failCount + 1, `${failCount} → ${calls.filter((c) => c.query === '会失败的词').length}`);

  // ③ 乱序返回：先发的慢请求后到，不能覆盖后发的结果（否则输入框写着 A、结果区是 B）
  pending.set('慢的那个', []);
  const slowCalls = [];
  box().props.onChange({ target: { value: '慢的那个' } });
  box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  box().props.onChange({ target: { value: '快的那个' } });
  box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  await flush();
  check('（前置）后发的结果先渲染出来', allText(mounted.tree()).includes('命中 快的那个'), allText(mounted.tree()).slice(0, 200));
  for (const release of pending.get('慢的那个')) release();
  await flush();
  await flush();
  const afterStale = allText(mounted.tree());
  check('过期响应被丢弃（不覆盖更新的结果）', afterStale.includes('命中 快的那个') && !afterStale.includes('命中 慢的那个'), afterStale.slice(0, 200));
  check('（对照）两个请求都真的发出去了', calls.some((c) => c.query === '慢的那个') && calls.some((c) => c.query === '快的那个'), JSON.stringify(calls.map((c) => c.query)));

  globalThis.fetch = originalFetch;
}

section('组件：检索被截断时必须说出来（宿主早就在报，客户端以前直接丢）');
{
  const originalFetch = globalThis.fetch;
  const scenarios = {
    封顶: { truncated: true, lineDropped: 0, total: 137, matches: [{ id: 'h1', where: 'facts', line: '第一条命中', score: 1 }] },
    折叠: { truncated: true, lineDropped: 4, total: 3, matches: [{ id: 'h2', where: 'facts', line: '第二条命中', score: 1 }] },
    完整: { truncated: false, lineDropped: 0, total: 1, matches: [{ id: 'h3', where: 'facts', line: '第三条命中', score: 1 }] },
  };
  let mode = '封顶';
  globalThis.fetch = (url, options) => {
    if (url !== '/dsh-memory-delta/search') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
    const body = JSON.parse(options?.body ?? '{}');
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, query: body.query, where: 'all', ...scenarios[mode] }) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const box = () => findByClass(mounted.tree(), 'dsh-memory-delta-search-input');
  const search = async (word) => {
    box().props.onChange({ target: { value: word } });
    box().props.onKeyDown({ key: 'Enter', preventDefault() {} });
    await flush();
    return allText(mounted.tree());
  };

  const capped = await search('封顶的那个');
  check('条数被封顶时说清"只列了最高的 N 条 / 共多少"', /只列了相关度最高的 1 条/.test(capped) && /共 137 条/.test(capped), capped.slice(0, 240));
  check('截断提示块真的渲染出来了（`.dsh-memory-delta-trunc`）', findByClass(mounted.tree(), 'dsh-memory-delta-trunc') !== null, 'trunc');
  check('给出收窄的下一步（换词 / 按主题搜 / CLI 看流水全量）', /mem recall --where journal/.test(capped), capped.slice(0, 300));

  mode = '折叠';
  const folded = await search('折叠的那个');
  check('流水/会话命中被降权折叠时也说清条数', /另有 4 条流水/.test(folded), folded.slice(0, 240));

  mode = '完整';
  const full = await search('完整的那个');
  check('结果完整时不给截断提示（不能变成常驻噪音）', findByClass(mounted.tree(), 'dsh-memory-delta-trunc') === null, full.slice(0, 200));
  globalThis.fetch = originalFetch;
}

section('组件：主题**只有一级**（撤掉两级）+ 归档按分类分组');
{
  const originalFetch = globalThis.fetch;
  const FLAT = {
    ...SAMPLE,
    entries: [
      { id: 'p1', type: 'fact', key: 'p1', status: 'active', topic: 'DSH 插件开发', tags: ['dsh'], date: '2026-09-17', file: 'D:\\proj\\memory\\facts\\p1.md', line: '一级主题的条目' },
      { id: 'c1', type: 'fact', key: 'c1', status: 'active', topic: 'DSH 插件开发/面板', tags: ['dsh'], date: '2026-09-17', file: 'D:\\proj\\memory\\facts\\c1.md', line: '名字里真的带斜杠那条' },
      { id: 'c2', type: 'fact', key: 'c2', status: 'active', topic: 'DSH 插件开发/宿主', tags: ['dsh'], date: '2026-09-17', file: 'D:\\proj\\memory\\facts\\c2.md', line: '名字里真的带斜杠第二条' },
    ],
    inbox: [],
    archive: [
      // 三条覆盖三种情况：没主题的按退场原因落默认分类、有主题的用你自己写的
      { id: 'a-sup', type: 'fact', key: 'a-sup', status: 'superseded', tags: ['dsh'], date: '2026-09-10', file: 'D:\\proj\\memory\\archive\\a-sup.md', line: '被取代的那条' },
      { id: 'a-exp', type: 'fact', key: 'a-exp', status: 'expired', tags: ['dsh'], date: '2026-09-11', file: 'D:\\proj\\memory\\archive\\a-exp.md', line: '过期的那条' },
      { id: 'a-own', type: 'fact', key: 'a-own', status: 'superseded', topic: '我自己建的主题', tags: ['dsh'], date: '2026-09-12', file: 'D:\\proj\\memory\\archive\\a-own.md', line: '我自己归过类的那条' },
    ],
    counts: { ...SAMPLE.counts, active: 3, inbox: 0, archive: 3 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(FLAT) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();

  // ⚠️ 撤掉两级主题（用户 2026-09-29："两级主题 bug 有点多，还是换回一级主题吧"）：
  //   `DSH 插件开发/面板` 从"父+子两条分组"变成**一个平级的分组名**（斜杠只是普通字符），
  //   于是分组头不再需要"报谁的条数 / 谁缩进在谁下面"这一整类判断题。
  const headers = headerTexts(mounted.tree()).join(' | ');
  check('主题是平级的：没有分隔符的主题就是一条分组', Boolean(findByProp(mounted.tree(), 'key', 'standing:topic:DSH 插件开发')), headers);
  check('带 `/` 的主题**不再拆两级**，而是一个普通主题名', Boolean(findByProp(mounted.tree(), 'key', 'standing:topic:DSH 插件开发/面板')) && Boolean(findByProp(mounted.tree(), 'key', 'standing:topic:DSH 插件开发/宿主')), headers);
  const slashGroup = findByProp(mounted.tree(), 'key', 'standing:topic:DSH 插件开发/面板');
  check('平级主题**没有** is-child（不再缩进成"子主题"）', !String(slashGroup.props.className).includes('is-child'), String(slashGroup.props.className));
  check('分组头显示完整主题名（不再只显示"子名"）', headerTexts(slashGroup).some((hd) => hd.startsWith('DSH 插件开发/面板')), headerTexts(slashGroup).join(' / '));
  const slashToggle = findAllByClass(slashGroup, 'dsh-memory-delta-toggle')[0];
  check('平级主题的 hover 里**不再**拼 `父 › 子`', !String(slashToggle.props.title).includes('›'), String(slashToggle.props.title));
  check('分组只装自己的条目', allText(slashGroup).includes('名字里真的带斜杠那条') && !allText(slashGroup).includes('一级主题的条目'), allText(slashGroup).slice(0, 120));

  // 归档层：分类 = 你写的 或 按退场原因推的默认 —— 这就是"已蒸馏/已废弃 作为默认分类"的实现
  openArchive(mounted);
  const ah = headerTexts(mounted.tree()).join(' | ');
  check('没写分类的归档按退场原因落「已蒸馏」/「已废弃」', ah.includes('已蒸馏') && ah.includes('已废弃'), ah);
  const sup = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏');
  const exp = findByProp(mounted.tree(), 'key', 'archive:archive:已废弃');
  check('三层结构：两个默认分类都在', Boolean(sup) && Boolean(exp), ah);
  check('默认分类里直接列出**没主题**的条目（不用点开就看得到）', allText(sup).includes('被取代的那条') && allText(exp).includes('过期的那条'), `${allText(sup).slice(0, 40)} / ${allText(exp).slice(0, 40)}`);
  // 有主题的 → 分类下先出**主题行**，点开才见条目
  const ownRow = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/我自己建的主题');
  check('带主题的归档：分类下先出主题行', Boolean(ownRow) && String(ownRow.props.className).includes('is-nested'), String(ownRow && ownRow.props.className));
  check('主题行默认收起，它里面的条目先不出现', !allText(mounted.tree()).includes('我自己归过类的那条'), allText(ownRow || { kids: [] }).slice(0, 80));
  openArchiveTopic(mounted, 'archive:archive:已蒸馏/我自己建的主题');
  const own = findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏/我自己建的主题');
  check('点开主题才看到它那条，且只装它自己那条', allText(own).includes('我自己归过类的那条') && !allText(own).includes('被取代的那条'), allText(own).slice(0, 120));
  check('分类头说清了"这一类为什么退场"', allText(findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏')).includes('搬进文档') || allText(findByProp(mounted.tree(), 'key', 'archive:archive:已蒸馏')).includes('出处'), allText(sup).slice(0, 140));
  globalThis.fetch = originalFetch;
}

section('组件：勾选残留与阶段判定（审计 P3）');
{
  const originalFetch = globalThis.fetch;
  const state = { entries: SAMPLE.entries.slice(), inbox: SAMPLE.inbox.slice(), archive: [] };
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url === '/dsh-memory-delta/action') return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, op: body.op, action: body.action, total: (body.ids ?? []).length, succeeded: body.ids ?? [], failed: [] }) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SAMPLE, entries: state.entries, inbox: state.inbox, archive: state.archive }) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();

  // 勾一条常驻（fact-a，主题「环境与沙箱」）+ 一条候选（cand-1，收件箱）
  const standingBox = findAllByClass(sectionByKey(mounted, 'standing:topic:环境与沙箱'), 'dsh-memory-delta-check')[0];
  standingBox.props.onChange({});
  const inboxBox = findAllByClass(sectionByKey(mounted, 'inbox:topic:\u0000untopic'), 'dsh-memory-delta-check')[0];
  inboxBox.props.onChange({});
  const bar = () => findByClass(mounted.tree(), 'dsh-memory-delta-batch');
  const miniTexts = (node) => findAllByClass(node, 'dsh-memory-delta-mini').map((n) => allText(n).trim());

  check('先勾两条', /已选 2 条/.test(allText(bar())), allText(bar()));
  // 混选（候选 + 常驻）→ 只对"任何阶段都成立"的动作开放
  check('混选时「提升」被禁用（它只对候选成立）', findAllByClass(bar(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '提升')?.props.disabled === true, miniTexts(bar()).join(','));
  const refreshButton = () => findAllByClass(mounted.tree(), 'dsh-memory-delta-btn').find((n) => allText(n).includes('读取中') || allText(n).includes('刷新'));

  // 刷新后其中一条已经被别处搬走 → 残留的勾选**不该**还计入"已选 N 条"，也不该让按钮误判
  state.entries = SAMPLE.entries.filter((e) => e.id !== 'fact-a');
  state.inbox = SAMPLE.inbox.slice();
  refreshButton().props.onClick({});
  await flush();
  check('刷新后残留的勾选被剔除（已选 1 条）', /已选 1 条/.test(allText(bar())), allText(bar()));
  check(
    '剩下的那条是候选 → 「提升」可用（残留的勾选不能把整批按钮拖成禁用）',
    findAllByClass(bar(), 'dsh-memory-delta-mini').find((n) => allText(n).trim() === '提升')?.props.disabled === false,
    JSON.stringify(findAllByClass(bar(), 'dsh-memory-delta-mini').map((n) => [allText(n).trim(), n.props.disabled])),
  );

  // 让那条候选也消失（模拟"别处已经处理掉了"）→ 按钮必须一律禁用，而不是兜底当成常驻
  state.inbox = [];
  refreshButton().props.onClick({});
  await flush();
  check('条目全都不在了 → 批量条消失（不再拿"已选 N 条"骗人）', bar() === null, allText(mounted.tree()).slice(0, 200));
  globalThis.fetch = originalFetch;
}

section('组件：条目行只显示文件名（不显示路径）—— 截图隐私 + 去噪');
{
  const originalFetch = globalThis.fetch;
  const LONG = {
    ...SAMPLE,
    entries: [
      {
        ...SAMPLE.entries[1],
        id: 'long-path',
        file: 'D:\\idea2023\\ai\\workspace\\very-deep\\memory\\facts\\2026-09-23-a-quite-long-generated-file-name.md',
      },
    ],
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(LONG) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  // ⚠️ 必须**按 id 定位**那个条目再取它的路径行：收件箱那个候选也有一条 `.dsh-memory-delta-file`，
  //    按 className 抓第一个会抓到它（`inbox/cand-1.md`），断言的其实是别人
  const longItem = findByProp(mounted.tree(), 'key', 'long-path');
  const node = findAllByClass(longItem, 'dsh-memory-delta-file')[0];
  const shown = allText(node);
  /**
   * 用户 2026-09-29 让"用现在的面板换掉老截图"时发现的：条目行当时显示的是**路径尾巴**
   * （`…-o23\ai\memory\decisions\openspec-attribution.md`）—— 而这张截图是要进公开仓库 / 市场页的。
   * "库：D:\…"那一行我们早就特意裁掉了（截图脚本的 `--crop-local-path`），条目行却把路径漏了出去。
   * 现在只显示**文件名**，完整路径留在 hover 的 title 里（点整行还能直接打开文件，信息没丢）。
   */
  check('只显示文件名', shown === '2026-09-23-a-quite-long-generated-file-name.md', shown);
  check('行里**不含任何目录分隔符**（不泄露本地路径）', !shown.includes('\\') && !shown.includes('/'), shown);
  check('完整路径仍在 hover 的 title 里（不逼人去翻文件树）', String(node.props.title) === 'D:\\idea2023\\ai\\workspace\\very-deep\\memory\\facts\\2026-09-23-a-quite-long-generated-file-name.md', String(node.props.title));
  // 全局扫一遍：**所有**条目行的路径文字都不该带分隔符（别在别处又漏一个）
  const allFileRows = findAllByClass(mounted.tree(), 'dsh-memory-delta-file').map((n) => allText(n));
  check('整个面板里所有条目行都不带路径', allFileRows.length > 0 && allFileRows.every((s) => !s.includes('\\') && !s.includes('/')), allFileRows.join(' | '));
  globalThis.fetch = originalFetch;
}

section('组件：动作失败后按钮不能卡在「保存中…」（审计 P3）');
{
  const originalFetch = globalThis.fetch;
  const actionCalls = [];
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : {};
    if (url === '/dsh-memory-delta/action') {
      actionCalls.push(body);
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ ok: false, error: '记忆库操作失败（磁盘或权限问题…）：EISDIR' }) });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...SAMPLE, entries: [], inbox: [SAMPLE.inbox[0]] }) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  const topicButton = findAllByClass(sectionByKey(mounted, 'inbox:topic:\u0000untopic'), 'dsh-memory-delta-mini').find((n) => /归类|改主题/.test(allText(n)));
  check('（前置）候选行上有「归类」入口', Boolean(topicButton), '归类');
  topicButton.props.onClick({ stopPropagation() {} });
  const topicInput = findByClass(mounted.tree(), 'dsh-memory-delta-topic').kids.find((k) => k.type === 'input');
  topicInput.props.onChange({ target: { value: '写不进去的主题' } });
  findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-topic'), 'dsh-memory-delta-mini').find((n) => allText(n).includes('保存')).props.onClick({ stopPropagation() {} });
  // ⚠️ 必须 await flush()：动作是**异步**的（fetch → .catch → .then 收尾），
  //    点完立刻断言只能看到"进行中"那一帧（第一版就这么写错了，断言的是空话）
  await flush();
  const text = allText(mounted.tree());
  check('点保存真的发了一次 op=topic（带上输入的主题）', actionCalls.length === 1 && actionCalls[0].op === 'topic' && actionCalls[0].topic === '写不进去的主题', JSON.stringify(actionCalls));
  check('失败原因显示出来（含错误码，能对上日志）', /EISDIR/.test(text), text.slice(0, 400));
  check('失败之后按钮回到「保存」（不是永远「保存中…」）', !text.includes('保存中…'), text.slice(0, 240));
  check('失败之后还能再点一次保存', findAllByClass(findByClass(mounted.tree(), 'dsh-memory-delta-topic'), 'dsh-memory-delta-mini').some((n) => allText(n).includes('保存')), '保存按钮');
  globalThis.fetch = originalFetch;
}

/* --------------------- 组件：搜索失败要回显宿主的原因 */

section('组件：搜索失败');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url) =>
    url === '/dsh-memory-delta/search'
      ? Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ ok: false, error: '不认识的 where：nope（只支持 all / facts …）' }) })
      : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  findByClass(mounted.tree(), 'dsh-memory-delta-search-input').props.onChange({ target: { value: 'x' } });
  await wait(320);
  const text = allText(mounted.tree());
  check('搜索失败时回显宿主原因', text.includes('搜索失败') && text.includes('不认识的 where'), text.slice(0, 260));
  globalThis.fetch = originalFetch;
}

/* --------------------------- 组件：按标签分组（自动归纳的廉价那半） */

section('组件：类型 ↔ 标签 分组切换');
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();

  const seg = findAllByClass(mounted.tree(), 'dsh-memory-delta-seg')[0];
  const tagBtn = seg.kids.find((n) => allText(n).includes('标签'));
  check('头部有「类型 / 标签」切换', allText(seg).includes('类型') && allText(seg).includes('标签'), allText(seg));
  tagBtn.props.onClick({});
  const headers = headerTexts(mounted.tree()).join(' | ');
  check('切到标签视图：分组头变成标签名', headers.includes('node') && headers.includes('未加标签'), headers);
  check('标签视图里没有再按类型分组', !headers.includes('（facts）'), headers);
  const text = allText(mounted.tree());
  check('标签视图里条目自己标出是事实还是决策', text.includes('事实') && text.includes('决策'), text.slice(0, 400));

  globalThis.fetch = originalFetch;
}

/* ------------------------------------------------- 组件：超预算要标红 */

section('组件：超预算');
{
  const originalFetch = globalThis.fetch;
  const over = { ...SAMPLE, bytes: 4096, due: [], counts: { ...SAMPLE.counts, due: 0 } };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(over) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const text = allText(mounted.tree());
  check('超出预算时明确标出', text.includes('注入 4096 / 3072 字节') && text.includes('超出预算'), text.slice(0, 240));
  // 告警要说人话：超了什么 / 为什么有上限 / 怎么办（用户要求"别让使用者一脸懵"）
  check('告警说清"超了什么"（几条、合计多少、超多少）', /3 条常驻合计 4096 字节.*超 1024/.test(text), text.slice(0, 400));
  check('告警说清"为什么有上限"（每轮都发给模型、换算成 token）', text.includes('每一轮会话都会发给模型') && text.includes('tokens/轮'), text.slice(0, 600));
  check('告警说清"不会丢东西"', text.includes('不会丢东西') && text.includes('不会截断'), text.slice(0, 600));
  check(
    '告警给出可执行的三条办法（归档/撤回、首行写短、调大 maxBytes）',
    text.includes('归档') && text.includes('结论首行') && text.includes('maxBytes'),
    text.slice(0, 800),
  );
  check(
    '没有到期项时说清楚"什么时候才会出现"',
    text.includes('没有到复核期的记忆') && text.includes('verify_when 到期后才会出现'),
    text.slice(0, 400),
  );
  globalThis.fetch = originalFetch;
}

/* ------------------------- 组件：归档层要露个面（不然像凭空消失） */

section('组件：建议归档区（勾选 / 默认高置信 / 分类下拉）');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  const withSuggest = {
    ...SAMPLE,
    bytes: 4687,
    archiveSuggestions: {
      overBudget: false,
      bytes: 4687,
      budget: 5000,
      suggestions: [
        { id: 'demo-done', key: 'demo-done', type: 'fact', line: '这条已实测验证完毕', date: '2026-12-07', bytes: 62, confidence: 'high', reasons: ['首行写着“已…”'], hits: [{ id: 'done-word', confidence: 'high', category: '已蒸馏' }], category: '已蒸馏', checked: true },
        { id: 'demo-snap', key: 'demo-snap', type: 'fact', line: '截至 12-07 有 2 条', date: '2026-12-07', bytes: 60, confidence: 'medium', reasons: ['像时点快照'], hits: [{ id: 'snapshot-word', confidence: 'medium', category: '已废弃' }], category: '已废弃', checked: false },
      ],
      totals: { count: 2, high: 1, checked: 1, savedBytes: 62, category: '已蒸馏', categories: [{ label: '已蒸馏', count: 1 }, { label: '已废弃', count: 1 }, { label: '暂时不用', count: 0 }] },
    },
  };
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    const payload = url === '/dsh-memory-delta/action' ? { ok: true, op: 'batch', action: body?.action, succeeded: body?.ids || [], failed: [] } : withSuggest;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  openSuggest(mounted);
  const text = allText(mounted.tree());
  check('建议区渲染出来（标题带条数）', /建议归档 2 条/.test(text), text.slice(0, 200));
  check('每条建议标出归类（→ 已蒸馏）', text.includes('→ 已蒸馏') && text.includes('→ 已废弃'), text.slice(0, 300));
  {
    // hover 全名（2026-12-18 用户要的）：行内文字被 CSS 省略号截短，title 要能看全
    const tipRows = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-row');
    const tip = String(tipRows[0]?.props?.title || '');
    check('建议行 hover 的 title 第一行是完整结论', tip.split('\n')[0] === '这条已实测验证完毕', JSON.stringify(tip));
    check('建议行 hover 的 title 还带 id / 分类 / 理由', tip.includes('id：demo-done') && tip.includes('已蒸馏') && tip.includes('首行写着“已…”'), JSON.stringify(tip));
    const tipLine = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-line')[0];
    check('结论 span 自己也有 title（省略号截短时可 hover 看全文）', String(tipLine?.props?.title) === '这条已实测验证完毕', JSON.stringify(tipLine?.props?.title));
    const tipWhy = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-why')[0];
    check('理由 span 的 title 是完整理由串', String(tipWhy?.props?.title).includes('首行写着“已…”'), JSON.stringify(tipWhy?.props?.title));
  }

  const boxes = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-row').map((row) => row.kids.find((k) => k.type === 'input'));
  check('高置信默认勾上', boxes[0]?.props?.checked === true, JSON.stringify(boxes.map((b) => b && b.props && b.props.checked)));
  check('中置信默认不勾', boxes[1]?.props?.checked === false);

  // 分类下拉：默认取 totals.category，改了就按改的传
  const select = mounted.tree().kids ? findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => n.type === 'select') : null;
  check('工具行里有分类下拉', Boolean(select));
  check('下拉默认选中建议的分类', select?.props?.value === '已蒸馏', String(select?.props?.value));
  select.props.onChange({ target: { value: '暂时不用' } });
  const archiveBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter((n) => n.type === 'button').find((n) => allText(n).includes('归档选中'));
  check('按钮文案跟着勾选数走', allText(archiveBtn).includes('归档选中 1 条'), allText(archiveBtn));
  archiveBtn.props.onClick({ stopPropagation() {} });
  await flush();
  const batchCall = calls.find((c) => c.body && c.body.op === 'batch' && c.body.action === 'archive');
  check('批量归档带上用户选的分类', batchCall?.body?.category === '暂时不用', JSON.stringify(batchCall?.body));
  check('批量归档用的是勾选的那条', Array.isArray(batchCall?.body?.ids) && batchCall.body.ids.length === 1 && batchCall.body.ids[0] === 'demo-done', JSON.stringify(batchCall?.body?.ids));

  // 手动触发：建议区自带「重新扫描」（等价头部刷新，只读本机文件）
  const before = calls.length;
  const rescan = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter((n) => n.type === 'button').find((n) => allText(n).includes('重新扫描'));
  check('建议区有「重新扫描」按钮', Boolean(rescan));
  rescan.props.onClick({ stopPropagation() {} });
  await flush();
  const rescanned = calls.slice(before).find((c) => c.url !== '/dsh-memory-delta/action');
  check('点「重新扫描」会重新拉一次状态（重算建议）', Boolean(rescanned), JSON.stringify(calls.slice(before)));
  globalThis.fetch = originalFetch;
}

section('组件：建议归档可折叠 + 暂不归档 / 恢复（2026-12-18 用户要的）');
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  const withSuggest = {
    ...SAMPLE,
    bytes: 4687,
    archiveSuggestions: {
      overBudget: false,
      bytes: 4687,
      budget: 5000,
      dismissedCount: 2,
      suggestions: [
        { id: 'demo-done', key: 'demo-done', type: 'fact', line: '这条已实测验证完毕', date: '2026-12-07', bytes: 62, confidence: 'high', reasons: ['首行写着“已…”'], hits: [{ id: 'done-word', confidence: 'high', category: '已蒸馏' }], checked: true, category: '已蒸馏' },
        { id: 'demo-snap', key: 'demo-snap', type: 'fact', line: '截至 12-07 有 2 条', date: '2026-12-07', bytes: 60, confidence: 'medium', reasons: ['像时点快照'], hits: [{ id: 'snapshot-word', confidence: 'medium', category: '已废弃' }], checked: false, category: '已废弃' },
      ],
      totals: { count: 2, high: 1, checked: 1, savedBytes: 62, category: '已蒸馏', categories: [{ label: '已蒸馏', count: 1 }, { label: '已废弃', count: 1 }, { label: '暂时不用', count: 0 }] },
    },
  };
  globalThis.fetch = (url, options) => {
    const body = options && options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    const payload = url === '/dsh-memory-delta/action'
      ? { ok: true, op: body?.op, count: 1 }
      : withSuggest;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' }, hostCtx: { betterSidebar: fakeSidebar().service } });
  await flush();
  const sugEl = findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest')[0];
  const toggle = findAllByClass(sugEl, 'dsh-memory-delta-toggle')[0];
  check('建议归档默认收起（aria-expanded=false）', Boolean(toggle) && toggle.props['aria-expanded'] === 'false');
  check('收起时不渲染建议行', findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-row').length === 0);
  check('收起时标题仍带条数（不用展开就知道有多少）', allText(sugEl).includes('建议归档 2 条'));
  check('有已忽略时显示「恢复已忽略的 2 条」', allText(sugEl).includes('恢复已忽略的 2 条'));
  toggle.props.onClick({ stopPropagation() {}, preventDefault() {} });
  await flush();
  check('点标题展开，出现建议行', findAllByClass(mounted.tree(), 'dsh-memory-delta-suggest-row').length === 2);
  const dismissBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter((n) => n.type === 'button').find((n) => allText(n).includes('暂不归档'));
  check('每行有「暂不归档」按钮', Boolean(dismissBtn));
  if (dismissBtn) {
    dismissBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
    await flush();
  }
  const dismissCall = calls.find((c) => c.body && c.body.op === 'dismiss-suggestions');
  check('点「暂不归档」发 op:dismiss-suggestions（ids 数组）', Boolean(dismissCall) && Array.isArray(dismissCall.body.ids) && dismissCall.body.ids[0] === 'demo-done', JSON.stringify(dismissCall));
  const restoreBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter((n) => n.type === 'button').find((n) => allText(n).includes('恢复已忽略'));
  check('「恢复已忽略」按钮可点', Boolean(restoreBtn));
  if (restoreBtn) {
    restoreBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
    await flush();
  }
  check('点恢复发 op:restore-suggestions', calls.some((c) => c.body && c.body.op === 'restore-suggestions'));
  globalThis.fetch = originalFetch;
}

section('组件：建议归档空态仍然出现（2026-12-09 反馈）');
{
  const originalFetch = globalThis.fetch;
  const emptySuggest = {
    ...SAMPLE,
    bytes: 4960,
    archiveSuggestions: {
      overBudget: false,
      bytes: 4960,
      budget: 5000,
      suggestions: [],
      totals: { count: 0, high: 0, checked: 0, savedBytes: 0, category: '已蒸馏', categories: [{ label: '已蒸馏', count: 0 }, { label: '已废弃', count: 0 }, { label: '暂时不用', count: 0 }] },
    },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(emptySuggest) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  openSuggest(mounted);
  const text = allText(mounted.tree());
  check('空态也有「建议归档」标题（不再整块消失）', text.includes('建议归档'), text.slice(0, 240));
  check('空态说清"没有命中"而不是消失', /没有命中的候选/.test(text), text.slice(0, 400));
  check('空态仍给「让模型补建议」入口', text.includes('让模型补建议'), text.slice(0, 500));
  globalThis.fetch = originalFetch;
}

section('组件：状态行标出归档条数');
{
  const originalFetch = globalThis.fetch;
  const withArchive = { ...SAMPLE, counts: { ...SAMPLE.counts, archive: 4 } };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withArchive) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const text = allText(mounted.tree());
  check('流程条标出「已归档 N」', text.includes('已归档 4'), text.slice(0, 240));
  check('归档组说明说清"不再发给模型、可搜索、能取回"', /不再发给模型/.test(text) && /取回/.test(text), text.slice(0, 600));
  globalThis.fetch = originalFetch;

  // 没有归档时也要看到这一层存在（否则被取代的东西像凭空消失），但说清它是空的
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  const clean = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const cleanText = allText(clean.tree());
  check('没有归档时仍然显示「已归档」这一层', cleanText.includes('已归档') && cleanText.includes('（archive）'), cleanText.slice(0, 300));
  openArchive(clean);
  check('没有归档时说清什么时候才会有', allText(clean.tree()).includes('还没有归档') && allText(clean.tree()).includes('不再发给模型'), allText(clean.tree()).slice(0, 400));
  globalThis.fetch = originalFetch;
}

/* ------------------------------------------------------- 组件：空态文案 */

section('组件：空态文案（没有任何数据时不能让人以为是坏了）');
{
  const originalFetch = globalThis.fetch;
  // 空收件箱最容易让人误会成"面板读的是文件夹吗/是不是坏了"—— 文案必须说清它为什么空
  const empty = { ...SAMPLE, due: [], inbox: [], counts: { ...SAMPLE.counts, due: 0, inbox: 0 } };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(empty) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const text = allText(mounted.tree());
  check(
    '空收件箱时说明"模型写了才会出现，空着正常"',
    text.includes('没有待确认的候选') && text.includes('memory_write') && text.includes('空着是正常的'),
    text.slice(0, 400),
  );
  check(
    '空收件箱时依然说清"确认后才生效"',
    text.includes('你点头才生效') && text.includes('提升到 facts/ decisions/'),
    text.slice(0, 600),
  );
  globalThis.fetch = originalFetch;
}

/* ------------------------------- 组件：已在用为空时，两份规范仍要在（用户 2026-09-29 报的 bug） */

section('组件：「已在用」空态**不能吃掉**全局规范 / 工作区规范');
{
  const originalFetch = globalThis.fetch;
  /**
   * 用户报的原话："已在用下没有记忆时，全局规范和工作区规范都没有显示"。
   *
   * 根因：空态分支把**整个分组正文**换成了那句"还没有已确认的记忆"，
   * 而这两份规范是跟列表**并列**的东西（它们不依赖库里有没有常驻条目 —— 那是 DSH 每轮注入的文件）。
   * 与"父级是容器"是同一类坑：**空态是列表的空态，不是这个分组内容的空态。**
   */
  const noStanding = {
    ...SAMPLE,
    entries: [],
    due: [],
    // ⚠️ 必须带上 global / workspaceRules：**正是这两块**在空态下被吃掉了（用户报的就是它们不见了）
    global: {
      displayPath: '~/.dsh/AGENTS.md',
      exists: true,
      bytes: 4861,
      lines: 130,
      mtime: '2026-09-29T05:00:00.000Z',
      preview: ['# 全局记忆', '', '- 中文交流，直接给结论'],
      truncated: true,
      source: { name: 'global-AGENTS.md', bytes: 4861, mtime: '2026-09-29T04:00:00.000Z' },
    },
    workspaceRules: [
      { name: 'AGENTS.md', exists: true, bytes: 900, lines: 30, mtime: '2026-09-29T05:00:00.000Z', preview: ['# 工作区'], truncated: false },
      { name: 'AGENTS.local.md', exists: true, bytes: 500, lines: 20, mtime: '2026-09-29T05:00:00.000Z', preview: ['# 本地'], truncated: false },
    ],
    counts: { ...SAMPLE.counts, active: 0, facts: 0, decisions: 0, due: 0 },
  };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(noStanding) });
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  const text = allText(mounted.tree());
  check('常驻 0 条时，「全局规范」照样显示', Boolean(sectionByKey(mounted, 'stage:global')), headerTexts(mounted.tree()).join(' | '));
  check('常驻 0 条时，「工作区规范」照样显示', Boolean(sectionByKey(mounted, 'stage:wsrules')), headerTexts(mounted.tree()).join(' | '));
  check('两份规范仍然在「已在用」这个分组里（不是被挪到别处）', Boolean(findByProp(sectionByKey(mounted, 'stage:standing'), 'key', 'stage:global')) && Boolean(findByProp(sectionByKey(mounted, 'stage:standing'), 'key', 'stage:wsrules')), orderedSectionKeys(mounted.tree()).join(' > '));
  check('空态文案也还在（说清"怎么才会有"）', text.includes('还没有已确认的记忆') && text.includes('你点一下提升就会到这里'), text.slice(0, 400));
  check('分组头的说明改成"现在只有下面这两份规范"（不再假装还有条目）', headerTexts(mounted.tree()).some((hd) => hd.includes('现在只有下面这两份规范')), headerTexts(mounted.tree()).join(' | '));
  // 反过来：有常驻条目时也必须在（别为了修这个把另一支弄坏）
  const withStanding = { ...noStanding, entries: SAMPLE.entries, counts: { ...SAMPLE.counts, active: SAMPLE.entries.length } };
  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withStanding) });
  const m2 = mountPanel({ scope: { sessionId: 's2', cwd: 'D:\\proj' } });
  await flush();
  check('有常驻条目时两份规范同样在（两支都要对）', Boolean(sectionByKey(m2, 'stage:global')) && Boolean(sectionByKey(m2, 'stage:wsrules')), headerTexts(m2.tree()).join(' | '));
  check('有常驻条目时分组头说的是"这就是它记住了的部分"（不是空态那句）', headerTexts(m2.tree()).some((hd) => hd.includes('这就是"它记住了"的部分')), headerTexts(m2.tree()).join(' | '));
  globalThis.fetch = originalFetch;
}

/* ------------------------------------------------------- 组件：错误态 */

section('组件：fetch 抛错 / ok:false');
{
  const originalFetch = globalThis.fetch;

  globalThis.fetch = () => Promise.reject(new Error('Failed to fetch'));
  const a = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  let thrownA = null;
  try {
    await flush();
  } catch (error) {
    thrownA = error;
  }
  check('fetch 抛错时不向外抛异常', thrownA === null, thrownA ? String(thrownA.message) : '');
  const textA = allText(a.tree());
  check('fetch 抛错时有明确错误行', textA.includes('读取记忆库失败') && textA.includes('Failed to fetch'), textA.slice(0, 240));
  check('错误态有可操作的提示（同步 + 重启）', textA.includes('重启 DSH'), textA.slice(0, 320));
  check('错误块真的渲染出来了', hasClassName(a.tree(), 'dsh-memory-delta-error'));

  globalThis.fetch = () =>
    Promise.resolve({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ ok: false, error: '只允许来自本机回环地址的请求' }),
    });
  const b = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  check('HTTP 非 2xx 时回显宿主的错误文案', allText(b.tree()).includes('只允许来自本机回环地址的请求'), allText(b.tree()).slice(0, 240));

  globalThis.fetch = () =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: false, error: '读取记忆库失败：EACCES' }) });
  const c = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  check('ok:false 时也显示错误', allText(c.tree()).includes('EACCES'), allText(c.tree()).slice(0, 240));

  globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new Error('bad json')) });
  const d = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();
  check('响应不是 JSON 时也不炸', allText(d.tree()).includes('读取记忆库失败'), allText(d.tree()).slice(0, 240));

  globalThis.fetch = originalFetch;
}

/* --------------------------------------------- 组件：scope 里没有 cwd */

section('组件：scope 里没有 cwd（从响应反推 workspace）');
{
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    calls.push(JSON.parse(options.body ?? '{}'));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(SAMPLE) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1' } });
  await flush();
  check(
    '第一次请求不带 workspace（让宿主退回插件配置的 root）',
    calls.length >= 1 && calls[0].workspace === undefined,
    JSON.stringify(calls[0] ?? null),
  );
  check('从响应的 workspace 反推出后续请求的参数', calls.length >= 2 && calls[1].workspace === 'D:\\proj', JSON.stringify(calls));
  check('反推之后仍然渲染成功', allText(mounted.tree()).includes('已在用 3'), allText(mounted.tree()).slice(0, 200));
  globalThis.fetch = originalFetch;
}

/* ------------------------- 组件：模型建议的主题（用户主动触发 + 逐条确认） */

section('组件：模型建议的主题');
{
  const calls = [];
  const originalFetch = globalThis.fetch;
  // 模拟宿主过滤后的数据：只留"与现状不同"的那条（宿主负责过滤，客户端只负责渲染）
  const withSug = {
    ...SAMPLE,
    topicSuggestions: [{ id: 'dec-b', topic: '记忆机制本身', why: '讲的是记忆写入规则' }],
  };
  globalThis.fetch = (url, options) => {
    if (url === '/dsh-memory-delta/action') calls.push(JSON.parse(options.body ?? '{}'));
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(withSug) });
  };
  const mounted = mountPanel({ scope: { sessionId: 's1', cwd: 'D:\\proj' } });
  await flush();

  // 两个分组头（已在用 / 待你确认）各有一个「让模型归类」
  const tools = findAllByClass(mounted.tree(), 'dsh-memory-delta-section-tools');
  check('「已在用」「待你确认」分组头各给一个「让模型归类」', tools.length === 2, String(tools.length));
  check(
    '按钮文案与提示都写明"会花 token、由人触发"',
    tools.every((t) => allText(t).includes('让模型归类')) &&
      tools.every((t) => String((findAllByClass(t, 'dsh-memory-delta-mini')[0] ?? {}).props?.title ?? '').includes('token')),
    JSON.stringify(tools.map((t) => allText(t))),
  );

  // 建议行：落在对应条目下，点一下 = op:topic
  const text = allText(mounted.tree());
  check('建议行的文案是「模型建议：」', text.includes('模型建议'), text.slice(0, 300));
  check('建议带主题名', text.includes('记忆机制本身'), text.slice(0, 300));
  check('没有建议的条目不会凭空多出一行', text.split('模型建议：').length - 1 === 1, String(text.split('模型建议：').length - 1));

  const sugBtn = findAllByClass(mounted.tree(), 'is-suggest')[0];
  check('建议行给了一个可点的主题按钮', Boolean(sugBtn), JSON.stringify((mounted.tree().kids ?? []).length));
  if (sugBtn) sugBtn.props.onClick({ stopPropagation() {} });
  await flush();
  const call = calls.find((b) => b.op === 'topic');
  check('点建议 = 既有 op:topic（带 id + 主题，一条一条确认）', call?.id === 'dec-b' && call?.topic === '记忆机制本身', JSON.stringify(calls));

  // 点「让模型归类」：浏览器不给剪贴板时退回只读 textarea（提示词里要指向建议文件）
  const classifyBtn = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter(
    (n) => n.type === 'button' && allText(n).includes('让模型归类'),
  )[0];
  let threw = null;
  try {
    classifyBtn.props.onClick({ stopPropagation() {} });
    await flush();
  } catch (error) {
    threw = error;
  }
  check('点「让模型归类」不抛异常', threw === null, threw ? String(threw.message) : '');
  const ta = findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').find((n) => n.type === 'textarea');
  check(
    '剪贴板不可用时退回只读 textarea（提示词指向 .topic-candidates.json 且只写建议）',
    Boolean(ta) && String(ta.props?.value ?? '').includes('.topic-candidates.json') && String(ta.props?.value ?? '').includes('不要改条目'),
    ta ? String(ta.props?.value ?? '').slice(0, 160) : 'no textarea',
  );

  // 两个分组头**各存各的反馈**：点一个不该把另一个也点亮（用户 2026-12-10 报的联动）
  const taCount = () => findAllByClass(mounted.tree(), 'dsh-memory-delta-mini').filter((n) => n.type === 'textarea').length;
  check('只有点过的那个分组头出回退 textarea（不联动）', taCount() === 1, String(taCount()));
  const toolsAfter = findAllByClass(mounted.tree(), 'dsh-memory-delta-section-tools');
  findAllByClass(toolsAfter[1], 'dsh-memory-delta-mini').find((n) => n.type === 'button').props.onClick({ stopPropagation() {} });
  await flush();
  check('两个分组头都点过 → 各一个 textarea（两份状态互不影响）', taCount() === 2, String(taCount()));

  // 刷新：反馈必须复位，否则「已复制 ✓」会一直挂着、也没法再点一次复制
  findAllByClass(mounted.tree(), 'dsh-memory-delta-btn')[0].props.onClick({});
  await flush();
  check('刷新后复制反馈复位（textarea 不残留）', taCount() === 0, String(taCount()));
  globalThis.fetch = originalFetch;
}

/* --------------------------------------------------------------- 插件信息卡（学 dsh-context） */

{
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  check('插件信息卡：有标题与三行信息（插件 / GitHub / 插件设置）', CLIENT_SOURCE.includes('function pluginInfoCard(') && CLIENT_SOURCE.includes("'插件信息'") && CLIENT_SOURCE.includes("'GitHub'") && CLIENT_SOURCE.includes("'插件设置'") && CLIENT_SOURCE.includes("'打开插件设置'"));
  check('插件信息卡：插件名与版本对得上 package.json', CLIENT_SOURCE.includes("name: 'dsh-memory-delta'") && CLIENT_SOURCE.includes("version: '" + pkg.version + "'"), '版本不同步：package.json=' + pkg.version);
  check('插件信息卡：GitHub 仓库链接正确', CLIENT_SOURCE.includes("github: 'lpf20200901/dsh-memory-delta'") && CLIENT_SOURCE.includes("'https://github.com/' + PLUGIN_INFO.github"));
  check('插件信息卡：设置按钮走 pluginNavigation.openBundle', CLIENT_SOURCE.includes("owner.get('pluginNavigation')") && CLIENT_SOURCE.includes('nav.openBundle(name)'));
  check('插件信息卡：组件树里确实挂了它（带 openSettings）', CLIENT_SOURCE.includes('pluginInfoCard(props && props.openSettings)') && CLIENT_SOURCE.includes('Object.assign({}, props, { hostCtx, openSettings })'));
}

/* --------------------------------------------------------------- 汇总 */

console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
