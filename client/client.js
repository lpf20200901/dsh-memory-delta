/* eslint-disable */
/**
 * dsh-memory-delta 的**客户端半边**：在 DSH 的 better-sidebar 里注册一个「记忆」页签。
 *
 * ⚠️ 这个文件是**手写的、零构建的** client bundle，不是普通 ES 模块：
 *   · 它被浏览器当 **classic script** 直接执行，所以**不能有 `import` / `export`**；
 *   · 顶部必须调用 `window.__ModuleLoader__.load({ id, factory })` 向宿主注册自己
 *     （格式照抄 `dsh-better-sidebar/lib/client.js` 的头尾）；
 *   · factory 收到的 `require` 走宿主的**冻结共享模块表**（React、Cordis、静态 UI 库）。
 *     本文件只用 `react` 与 `react-dom`，它们都在基座里，所以 `package.json` 的
 *     `dsh.client.external` 不需要声明任何东西（基座之外才要列）。
 *   · 模块副作用只有在宿主**物化**这个 factory 时才跑 —— 也就是说，没被用到的时候
 *     这里一行都不会执行。
 *
 * 页签本身刻意做得**很朴素**：状态行 + 待复核 + 常驻条目 + 收件箱 + 刷新按钮。
 * 不做仪表盘 / 健康度看板 / 图表 / 轮询 —— 这个面板是"让用户对记忆库有底"的，
 * 不是监控台。数据只在挂载时和点「刷新」时各拉一次。
 *
 * 数据从哪来：宿主路由 `POST /dsh-memory-delta/state`（见 `src/panel.mjs`）。
 * workspace 的取法见 `requestState()` 的注释。
 */

window.__ModuleLoader__.load({
  // ⚠️ id 必须是**包名**：宿主用"解析出的包名"作为浏览器模块身份，
  // 写成别的（比如改名前那个 dsh-memory）会直接对不上，页签静默不出现。
  id: 'dsh-memory-delta',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;
    // createRoot 备而不用：宿主给的是"把元素交给它渲染"的约定，我们只交出元素树。
    // 留这一行是为了说明**渲染权在宿主**，页签组件不该自己去 appendChild。
    require('react-dom');

    const STATE_URL = '/dsh-memory-delta/state';
    // 检索：和 `mem recall` / 插件工具 memory_search **同一份实现**（宿主侧复用 searchLibrary）
    const SEARCH_URL = '/dsh-memory-delta/search';
    // 写记忆库的动作（收件箱提升 / 安全改名）—— 宿主侧复用 CLI 的 promoteEntry / renameEntry。
    const ACTION_URL = '/dsh-memory-delta/action';
    const PLUGIN_ID = 'dsh-memory-delta';
    const STYLE_ID = 'dsh-memory-delta/memory-tab.css';

    // 「插件信息」卡（学 dsh-context）：插件名/版本、GitHub 仓库、插件设置入口。
    // version 必须与 package.json 一致 —— client-tests 有断言钉住。
    const PLUGIN_INFO = {
      name: 'dsh-memory-delta',
      version: '1.5.0',
      github: 'lpf20200901/dsh-memory-delta',
      slogan: '跨会话记忆：模型只写候选，你点头才常驻 · 欢迎 Star ⭐',
    };

    /* ------------------------------------------------------------ 样式 */

    const CSS = `
.dsh-memory-delta-tab {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 16px;
  gap: 10px;
  color: var(--dsw-alias-label-primary, #1f1f1f);
  font-family: var(--dsw-font-family, system-ui, sans-serif);
  font-size: 12px;
  line-height: 1.5;
  box-sizing: border-box;
}
.dsh-memory-delta-head {
  display: flex;
  /* 四个维度按钮 + 标题 + 刷新，侧栏很窄时会挤到一行放不下 → 允许换行，
     不要让"日期"被压出可视区（宁可换行，也不要横着溢出） */
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  position: sticky;
  top: 0;
  padding: 4px 0 6px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  z-index: 1;
}
.dsh-memory-delta-title { font-weight: 600; }
.dsh-memory-delta-btn {
  margin-left: auto;
  cursor: pointer;
  padding: 2px 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));
  background: transparent;
  color: inherit;
  font: inherit;
}
.dsh-memory-delta-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); }
.dsh-memory-delta-btn:disabled { opacity: .5; cursor: default; }
.dsh-memory-delta-row { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; }
.dsh-memory-delta-muted { color: var(--dsw-alias-label-secondary, #6b6b6b); }
.dsh-memory-delta-dim { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.dsh-memory-delta-warn { color: var(--dsw-alias-state-warn-label, #b26a00); font-weight: 600; }
.dsh-memory-delta-error {
  color: var(--dsw-alias-state-error-primary, #c62828);
  border: 1px solid var(--dsw-alias-state-error-secondary, rgba(198,40,40,.35));
  border-radius: 6px;
  padding: 6px 8px;
}
.dsh-memory-delta-path { word-break: break-all; }
/* 文件夹名（facts / decisions / inbox）—— 用等宽字体，和中文标题区分开，方便对照磁盘上的目录 */
.dsh-memory-delta-slug {
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: .92em;
  font-weight: 400;
}

/* ---------------------------------------------------------------- 层级
   分节 = 一行「分组头」（可点，带箭头）+ 缩进的条目体。
   之前用原生 <details> 又隐藏了 ::-webkit-details-marker，结果**没有任何可展开的标志**
   —— 用户根本不知道能点。现在自绘箭头（CSS 三角），展开时旋转 90°。 */
.dsh-memory-delta-section { border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18)); padding-top: 6px; }
/* 二级分组（归档层里的主题行）：缩进一格 + 左侧竖线 + **小一号字**，一眼看出它挂在上面那个分类下面。
   层级靠位置与样式表达，**不靠重复父名**（用户 2026-09-23 反馈："已过期 下面一堆 已过期>…"很违和）。 */
.dsh-memory-delta-section.is-child { margin-left: 12px; padding-left: 8px; border-left: 2px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28)); }
.dsh-memory-delta-section.is-child .dsh-memory-delta-section-title { font-size: 11px; font-weight: 500; color: var(--dsw-alias-label-secondary, #6b6b6b); }
.dsh-memory-delta-section.is-child .dsh-memory-delta-section-hint { display: none; }
.dsh-memory-delta-section.is-child .dsh-memory-delta-count { font-size: 10px; }
/* 归档层的分类头（已蒸馏 / 已废弃 / 暂时不用 / 你自己写的）是**容器**：它体内挂着若干小主题。
   条数报的是**整类**（含主题里的），所以给它比主题行更重的标题 —— 一眼分出"大类"和"小类"。
   ⚠️ CSS 注释里不能出现反引号（模板字符串会当场 SyntaxError）。 */
.dsh-memory-delta-section.is-category > .dsh-memory-delta-section-head .dsh-memory-delta-section-title { font-weight: 700; }
/* 容器体内的小主题：缩进与竖线由容器体提供，自己不再叠一层；小节之间的横线也去掉（靠间距分） */
.dsh-memory-delta-section.is-category > .dsh-memory-delta-body > .dsh-memory-delta-section { border-top: 0; }
.dsh-memory-delta-section.is-child.is-nested { margin-left: 0; padding-left: 0; border-left: 0; }
.dsh-memory-delta-section-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
/* 分组头右侧的小工具（「让模型归类」）：分组头本身很满，工具单独一列、靠右 */
.dsh-memory-delta-section-tools {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  margin-left: auto;
}
/* 条目行下的「模型建议：主题」 —— 一行、低调，点主题就是应用 */
.dsh-memory-delta-suggestion {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 3px;
  font-size: 11px;
}
.dsh-memory-delta-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 3px 4px;
  margin: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.dsh-memory-delta-toggle:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); }
.dsh-memory-delta-toggle:focus-visible { outline: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.5)); outline-offset: 1px; }
.dsh-memory-delta-caret {
  flex: none;
  width: 0;
  height: 0;
  border-left: 5px solid currentColor;
  border-top: 4px solid transparent;
  border-bottom: 4px solid transparent;
  opacity: .65;
  transform-origin: 2px 4px;
  transition: transform .12s ease;
}
.dsh-memory-delta-caret.is-open { transform: rotate(90deg); }
.dsh-memory-delta-section-title { flex: none; }
.dsh-memory-delta-section-hint { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-memory-delta-count {
  flex: none;
  min-width: 18px;
  padding: 0 5px;
  border-radius: 8px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.16));
  font-weight: 400;
  font-size: 11px;
  text-align: center;
}
.dsh-memory-delta-body {
  margin: 2px 0 4px 15px;
  padding-left: 8px;
  border-left: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 小按钮：提升 / 整理文件名（只保留"要写库/要判断"的动作，纯跳转类的按钮都去掉了） */
.dsh-memory-delta-mini {
  flex: none;
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #6b6b6b);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.dsh-memory-delta-mini:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14)); color: inherit; }
/* 危险动作的按钮与行内确认条 —— 只做视觉区分，真正的闸门是"必须点两次" */
.dsh-memory-delta-mini.is-danger {
  border-color: var(--dsw-alias-state-error-secondary, rgba(198,40,40,.45));
  color: var(--dsw-alias-state-error-primary, #c62828);
}
/* 危险动作的确认条（删除）。⚠️ 颜色**留给真正危险的**（remove）：
   demote / restore / archive 都可逆（归档还能取回），一律刷红只会让人麻木、还难看。
   ⚠️ 这段在模板字符串里 —— **注释里不能出现反引号**（会提前闭合 CSS 模板，实测踩过两次）。 */
.dsh-memory-delta-confirm {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 4px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45));
  border-left-width: 3px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
}
.dsh-memory-delta-confirm.is-danger {
  border-color: var(--dsw-alias-state-error-secondary, rgba(198,40,40,.35));
  border-left-width: 3px;
  background: transparent;
}
.dsh-memory-delta-confirm-text { font-size: 11px; line-height: 1.5; }
/* 动作按钮与"选分类"横向排一行，可换行；说明文字独占一行（别和按钮挤在一起） */
.dsh-memory-delta-confirm-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.dsh-memory-delta-confirm-row > .dsh-memory-delta-topic { display: flex; gap: 4px; align-items: center; flex: 1 1 auto; }
.dsh-memory-delta-confirm-tip { font-size: 10px; line-height: 1.4; }
.dsh-memory-delta-seg { display: flex; gap: 4px; margin-left: auto; align-items: center; }
.dsh-memory-delta-seg + .dsh-memory-delta-btn { margin-left: 6px; }
.dsh-memory-delta-seg > button {
  padding: 1px 8px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #6b6b6b);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.dsh-memory-delta-seg > button.is-on {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18));
  color: inherit;
  font-weight: 600;
}
/* 行内小按钮的**选中态** —— 别省：归档确认条里选「已废弃 / 暂时不用」时，
   没有这条规则就是"点了没反应"（is-on 的样式原先只写给头部维度按钮，实测被用户抓到）。
   用边框 + 底色 + 加粗三重表达（主题里色差小，只靠底色会看不出来）。 */
.dsh-memory-delta-mini.is-on {
  border-color: var(--dsw-alias-label-primary, currentColor);
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18));
  font-weight: 600;
}

/* 条目：整行可点 = 打开这个 .md；缩进 + 右侧竖线已经把它和分组头分层 */
.dsh-memory-delta-item {
  margin: 0;
  padding: 3px 5px;
  border-radius: 5px;
  cursor: pointer;
}
.dsh-memory-delta-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12)); }
.dsh-memory-delta-item:focus-visible { outline: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.5)); outline-offset: -1px; }
.dsh-memory-delta-item-head { display: flex; align-items: center; gap: 6px; }
.dsh-memory-delta-badge {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 10px;
  line-height: 15px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  color: var(--dsw-alias-label-secondary, #6b6b6b);
}
.dsh-memory-delta-badge.is-decision { border-style: dashed; }
.dsh-memory-delta-key {
  flex: none;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #6b6b6b);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 55%;
}
.dsh-memory-delta-meta { margin-left: auto; display: flex; align-items: center; gap: 6px; flex: none; }
.dsh-memory-delta-tag {
  padding: 0 4px;
  border-radius: 4px;
  font-size: 10px;
  line-height: 15px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14));
  color: var(--dsw-alias-label-secondary, #6b6b6b);
}
/* 主题（人指定的归纳）与 tags（关键词）**视觉上必须能分开**：
   主题是"这条属于哪一堆"，所以给它边框 + 主色，别让两者看着一样 */
.dsh-memory-delta-tag.is-topic {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
}
.dsh-memory-delta-file {
  margin-top: 1px;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 10px;
  color: var(--dsw-alias-label-tertiary, #8c8c8c);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 只显示**文件名**（不显示目录）：完整路径在 title（hover）里。
     ⚠️ 别退回去显示路径尾巴：面板截图是要进公开仓库 / 市场页的，
     路径会带出本地工作区根（实测新截图里是 …-o23\ai\memory\decisions\…），
     而"库：D:\…"那一行我们早就特意裁掉了（--crop-local-path）—— 两处口径要一致。
     也别用 CSS 的 direction: rtl 去截左边：RTL 段落里 bidi 会把数字开头的名字**重排**。
     ⚠️ 这条注释本身也不能出现反引号 —— 整块 CSS 是一个模板字符串，出现反引号当场 SyntaxError。 */
  text-align: left;
}
.dsh-memory-delta-due {
  border: 1px solid var(--dsw-alias-state-warn-primary, rgba(178,106,0,.4));
  border-radius: 6px;
  padding: 6px 8px;
}
.dsh-memory-delta-due-line { display: flex; gap: 6px; align-items: baseline; margin-top: 4px; }
.dsh-memory-delta-due-line:first-of-type { margin-top: 0; }
.dsh-memory-delta-flag { white-space: nowrap; font-weight: 600; }
.dsh-memory-delta-line { word-break: break-word; }
.dsh-memory-delta-verify { margin-left: 10px; }
.dsh-memory-delta-empty { padding: 2px 0; }
.dsh-memory-delta-note {
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  border-radius: 6px;
  padding: 4px 8px;
  color: var(--dsw-alias-label-secondary, #6b6b6b);
}
.dsh-memory-delta-ok { border-color: var(--dsw-alias-state-success-secondary, rgba(46,125,50,.35)); }
/* 检索被截断的说明：和普通提示同一块风格（顶部留一点间距，接在命中列表后面） */
.dsh-memory-delta-trunc { margin-top: 3px; }
/* 搜索框：一行占满，和分组头同一层的视觉重量 */
/* 超预算告警：不是一行红字，而是一块"说人话"的告警（超了什么 / 为什么 / 怎么办）
   ⚠️ 底色**不铺**：主题里 state-warn-secondary 是实心琥珀，铺上去后正文（浅色）几乎看不清
   （实测截图发现的）。改成"透明底 + 描边 + 左侧粗 accent + 彩色标题"，深浅主题都读得清。 */
.dsh-memory-delta-over {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-state-warn-primary, rgba(178,106,0,.55));
  border-left-width: 3px;
  background: transparent;
  color: inherit;
  line-height: 1.6;
}
.dsh-memory-delta-over-title { font-weight: 600; color: var(--dsw-alias-state-warn-label, #b26a00); }
.dsh-memory-delta-over-fix { color: var(--dsw-alias-label-secondary, #6b6b6b); }
.dsh-memory-delta-over-list { margin: 0; padding-left: 16px; color: var(--dsw-alias-label-secondary, #6b6b6b); }
.dsh-memory-delta-search { display: flex; align-items: center; gap: 6px; }
/* 建议归档：和超预算告警同一套视觉语言（描边 + 左侧 accent），但用中性色 ——
   它不是"出事了"，而是"可以更省"；只有真超预算时才由上面的告警块负责吓人。 */
.dsh-memory-delta-suggest {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45));
  border-left-width: 3px;
  background: transparent;
  color: inherit;
  line-height: 1.6;
}
.dsh-memory-delta-suggest-title { font-weight: 600; }
.dsh-memory-delta-suggest-head { display: flex; align-items: center; gap: 6px; }
.dsh-memory-delta-suggest-body { display: flex; flex-direction: column; gap: 4px; }
.dsh-memory-delta-suggest-dismiss { flex: none; }
.dsh-memory-delta-suggest-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dsh-memory-delta-suggest-list { display: flex; flex-direction: column; gap: 2px; }
.dsh-memory-delta-suggest-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 1px 0;
  cursor: pointer;
}
.dsh-memory-delta-suggest-line {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-memory-delta-suggest-why { flex: 0 0 auto; max-width: 46%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-memory-delta-search > input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font: inherit;
}
.dsh-memory-delta-search > input::placeholder { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
.dsh-memory-delta-search > input:focus { outline: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.5)); outline-offset: 0; }
.dsh-memory-delta-snippet { color: var(--dsw-alias-label-secondary, #6b6b6b); }
/* 流程条：把"这几组在流程里的前后关系"摆在一行里，不用读小字注释 */
.dsh-memory-delta-flow {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 4px;
  padding: 4px 7px;
  border-radius: 6px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
  color: var(--dsw-alias-label-secondary, #6b6b6b);
  font-size: 11px;
}
.dsh-memory-delta-flow-now { color: var(--dsw-alias-label-primary, #1f1f1f); font-weight: 600; }
.dsh-memory-delta-flow-dim { color: var(--dsw-alias-label-tertiary, #8c8c8c); }
/* 全局规范的预览：等宽 + 可滚动 + 不撑破面板（它是 Markdown 原文，不是渲染后的） */
.dsh-memory-delta-preview {
  margin: 4px 0 0;
  padding: 6px 8px;
  max-height: 260px;
  overflow: auto;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06));
  color: var(--dsw-alias-label-secondary, #6b6b6b);
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 10.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.dsh-memory-delta-where {
  flex: none;
  font-size: 10px;
  line-height: 15px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  color: var(--dsw-alias-label-secondary, #6b6b6b);
}
/* 「整理文件名」与「归类」的内联输入行：都是"让人自己填一个值"的小动作，
/* 勾选框：批量操作的入口。缩到最小、别抢注意力，但要一直看得见（否则不知道能选） */
.dsh-memory-delta-check {
  flex: none;
  width: 12px;
  height: 12px;
  margin: 0 2px 0 0;
  accent-color: var(--dsw-alias-brand-primary, #4a7dff);
  cursor: pointer;
}
/* 分组头下面那条小工具条（选本组 / 改主题名 / 搜这组）：一行、可换行、低调 */
.dsh-memory-delta-groupbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin: 2px 0 3px;
}
/* 批量工具条：勾选后出现，粘在顶部（滚动时也能操作） */
.dsh-memory-delta-batch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  margin: 2px 0 4px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.06));
  font-size: 11px;
}
.dsh-memory-delta-batch-count { font-weight: 600; margin-right: 2px; }
/* 「整理文件名」与「归类」的内联输入行：都是"让人自己填一个值"的小动作，
   共用同一套样式（两者都刻意**不猜**：猜错文件名会改全库引用，猜错主题会造出同义主题） */
.dsh-memory-delta-rename,
.dsh-memory-delta-topic { display: flex; gap: 4px; margin-top: 3px; }
.dsh-memory-delta-rename > input,
.dsh-memory-delta-topic > input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4));
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: inherit;
  font: inherit;
  font-family: var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
}
.dsh-memory-delta-info{margin-top:6px;border:1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35));border-radius:10px;background:var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06));padding:9px 11px}
.dsh-memory-delta-info-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:4px}
.dsh-memory-delta-info-title{font-weight:600}
.dsh-memory-delta-info-slogan{color:var(--dsw-alias-brand-primary,#4da3ff);font-size:12px;text-decoration:none}
.dsh-memory-delta-info-slogan:hover{text-decoration:underline}
.dsh-memory-delta-info-row{display:flex;align-items:baseline;gap:10px;padding:2px 0;color:inherit;text-decoration:none;cursor:pointer;background:transparent;border:0;font:inherit;text-align:left}
.dsh-memory-delta-info-row:hover .dsh-memory-delta-info-value{text-decoration:underline}
.dsh-memory-delta-info-label{width:64px;flex:none;opacity:.65}
.dsh-memory-delta-info-value{word-break:break-all}
.dsh-memory-delta-info-btn{width:100%}
`;

    /** 样式只注入一次（宿主也可能加载多个 dsh-memory-delta 实例，靠 STYLE_ID 去重）。 */
    let styleInjected = false;
    function ensureStyles() {
      styleInjected = true;
      try {
        if (typeof document === 'undefined') return;
        if (document.querySelector('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']') !== null) return;
        const tag = document.createElement('style');
        tag.dataset.plugin = PLUGIN_ID;
        tag.dataset.pluginCss = STYLE_ID;
        tag.textContent = CSS;
        document.head.appendChild(tag);
      } catch (error) {
        // 样式注入失败不该让页签打不开（宿主侧结构可能变了）
        console.error('[dsh-memory-delta] 注入样式失败', error);
      }
    }

    /* ------------------------------------------------------------ 取数 */

    /**
     * workspace 从哪来 —— 依据 `dsh-better-sidebar` 的 `TabComponentProps`：
     * `props.scope` 是 `SessionScope = { sessionId, cwd?, repoRoot? }`
     * （`lib/types/client/api.d.ts` 的 `interface SessionScope`），
     * 其中 `cwd` 就是该会话的工作目录，正是我们需要的 workspace。
     *
     * `cwd` 是可选的（客户端列表摘要里未必带），所以兜底顺序是：
     *   1. `scope.cwd`（首选）；
     *   2. 上一次成功响应里的 `state.workspace`（宿主已经从 root/scope 反推过）；
     *   3. 都不带 —— 仍然发一次不带 workspace 的请求：宿主会退回插件配置的 root，
     *      并在响应里回 `workspace`/`root`，我们据此把后续请求修正过来。
     */
    function requestState(workspace, signal) {
      const body = workspace ? { workspace } : {};
      return fetch(STATE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }).then(async (res) => {
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        if (!res.ok) {
          const reason = data && data.error ? data.error : `HTTP ${res.status}`;
          throw new Error(reason);
        }
        if (!data || typeof data !== 'object') throw new Error('宿主返回的不是 JSON 对象');
        if (data.ok === false) throw new Error(data.error || '宿主报告读取失败');
        return data;
      });
    }

    /* ------------------------------------------------------------ 渲染辅助 */

    /** 超期/临期的人话说法（与 `src/due.mjs` 的 `duePhrase` 同一个口径）。 */
    function overduePhrase(days) {
      if (typeof days !== 'number' || !isFinite(days)) return '已到期';
      if (days > 0) return `已超期 ${days} 天`;
      if (days < 0) return `还有 ${-days} 天`;
      return '今天到期';
    }

    const row = (key, children) => h('div', { className: 'dsh-memory-delta-row', key }, children);

    /**
     * 检索记忆库。
     *
     * 分词/打分/片段**全在宿主**（`searchLibrary` → `src/search.mjs`）—— 面板搜出来的顺序与
     * 片段必须和 `mem recall`、模型看到的 `memory_search` 一模一样，否则就会出现
     * "我明明记过这条，界面却搜不到"这种最难查的分歧。
     */
    function requestSearch(query, workspace, topic) {
      const payload = { query };
      if (workspace) payload.workspace = workspace;
      // 主题筛选：只在这个主题里搜（分组头的「搜这组」）
      if (topic) payload.topic = topic;
      return fetch(SEARCH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(async (res) => {
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        if (!res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || `HTTP ${res.status}`);
        }
        return data;
      });
    }

    /** 命中所在的层 —— 界面上的中文名（与 `（facts）` 那种目录名对照）。 */
    const WHERE_LABEL = {
      facts: '事实',
      decisions: '决策',
      inbox: '收件箱',
      archive: '归档',
      journal: '流水',
      sessions: '会话',
      index: '索引',
    };

    /** 只取文件名（`D:\...\facts\sandbox-no-egress.md` → `sandbox-no-egress.md`）。 */
    function baseNameOf(file) {
      const s = String(file || '');
      const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
      return i >= 0 ? s.slice(i + 1) : s;
    }

    /**
     * 「未归类 / 未加标签 / 没有日期」这三个**哨兵值**。
     *
     * 分组用的是"拿一个字符串当 Map 键"，取值函数没拿到就退回哨兵。哨兵必须**不可能撞上真实取值**：
     * 以前直接写字面量 `'__untopic__'`，那样库里只要真有一条主题叫这个名字就会被并进"未归类"。
     * 用 `\u0000` 前缀（frontmatter 里不可能出现）从根上排除，宿主侧 `normalizeTopic` 也拒收。
     */
    const NO_TOPIC = '\u0000untopic';
    const NO_TAG = '\u0000untagged';
    const NO_DATE = '\u0000nodate';

    /**
     * 归档层的**默认分类**：条目没写 `category` 时按"为什么退场"落进哪一类。
     *
     * 与宿主的 `ARCHIVE_CATEGORY_DEFAULT` 必须一致（真正会用到的值由宿主在 payload 里算好 ——
     * 客户端这份只是渲染兜底：万一字段缺失也不至于显示成空白）。
     */
    const ARCHIVE_CATEGORY_DEFAULT = { superseded: '已蒸馏', expired: '已废弃' };
    const ARCHIVE_CATEGORY_OTHER = '其它退场';
    /**
     * 「已归档」下**永远显示**的分组（哪怕 0 条）—— 与宿主 `ARCHIVE_CATEGORY_ALWAYS` 一致。
     *
     * 三个都是"为什么退场"的常见答案（用户 2026-09-29 补的第三个：`暂时不用`）：
     *   · 已蒸馏   —— 结论已经搬进文档 / 被新版本顶上（自动归类，不是手选的）
     *   · 已废弃   —— 彻底没用了，不会再启用
     *   · 暂时不用 —— 这个工作区暂时用不上，但换个业务/项目可能又要（想再用就「取回」→「提升」）
     * 少显示哪一个，用户就会以为"这类东西不存在"。
     */
    const ARCHIVE_CATEGORY_ALWAYS = ['已蒸馏', '已废弃', '暂时不用'];
    /** 第三个默认分类（没有对应的 status，见宿主 `ARCHIVE_CATEGORY_PARKED` 的注释）。 */
    const ARCHIVE_CATEGORY_PARKED = ARCHIVE_CATEGORY_ALWAYS[2];
    /** v1.2.x 的旧默认名 → 新默认名（老库里的 `已过期` 直接按「已废弃」归组，不用预先迁移）。 */
    const LEGACY_CATEGORY_ALIAS = { 已过期: '已废弃' };
    /**
     * 手动归档时能选的**预设分类**。
     *
     * ⚠️ 「已蒸馏」**不在**预设里（用户 2026-09-23 定的）：它是"被取代 / 结论已经搬进文档"
     * 这件事的**自动归类**，由 `mem supersede`（或 `archive --superseded-by`）落下来。
     * 也就是说：
     *   人手动归档 → 默认「已废弃」（彻底没用），或选「暂时不用」（可能再启用），或自己写一个；
     *   蒸馏 / 取代 → 由那条命令自动落「已蒸馏」。
     * 把「已蒸馏」也做成按钮会让人误以为"我可以声称这条已经蒸馏过了"，而蒸馏是有实际动作的。
     */
    const ARCHIVE_PRESET_CATEGORIES = ['已废弃', '暂时不用'];

    /**
     * 复制到剪贴板。非安全上下文（`http://` 非 localhost）或没权限时**静默返回 false**，
     * 由按钮自己把失败说出来 —— 这里不弹 alert（面板里弹原生框会卡住无头截图）。
     */
    const copyText = async (text) => {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          return true;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
        document.body.removeChild(ta);
        return !!ok;
      } catch {
        return false;
      }
    };

    /**
     * 「让模型补建议」的提示词（用户 2026-12-09 提的：规则会漏，手动能不能你补）。
     *
     * 插件自己**不调模型、不联网**（那是它全部设计前提），所以这里只负责把"要模型做的事"
     * 写成一段可粘贴的话；模型按它写 `<库根>/.archive-candidates.json`，面板读那个文件进候选。
     * 关键纪律写进提示词：**只写候选、不动库**，等用户勾选。
     *
     * 2026-12-10 用户追问："建议归档下模型建议按钮补充上建议归档类型了没" —— 加了 `category`，
     * 让模型顺手说清该退到哪一档（面板的下拉仍是最终决定，模型写错/不写都退回默认）。
     */
    const promptForModel = (root) => {
      const dir = String(root || '').replace(/[\\/]+$/, '');
      const file = `${dir}\\.archive-candidates.json`;
      return [
        `帮我整理记忆库：读 ${dir} 下「已在用」的条目，挑出该归档的`,
        '（已被取代 / 时点快照已过期 / 问题已修或项目已落地 / 离线才需要的参照实现），',
        `把 id、一句话理由和归档类型写进 ${file}，格式 [{"id":"...","why":"...","category":"已蒸馏"}]。`,
        'category 只能填这三种之一：已蒸馏（被取代/已落地）、已废弃（过期/不再成立）、暂时不用（离线才需要）；',
        '拿不准就留空。',
        '不要直接归档，也不要动其它文件 —— 我只在侧边栏里勾选确认。',
      ].join('');
    };

    /**
     * 「让模型归类」的提示词（用户 2026-12-10 拍板：**用户主动触发**，不自动跑）。
     *
     * 为什么由人点而不是插件自动跑：归类要模型读懂语义，花 token；插件自己不调模型，
     * 面板只在人点按钮时复制这段提示词 —— 发不发、什么时候发，由人决定。
     * 模型写完 `.topic-candidates.json`，面板把它渲染成条目行下的「建议：主题」，**一条一条确认**。
     * 关键纪律与归档那条一致：**只写建议、不改条目**。
     */
    const classifyPrompt = (root) => {
      const dir = String(root || '').replace(/[\\/]+$/, '');
      return [
        `帮我给记忆库做主题归类：库根 ${dir}。`,
        `1. 读 ${dir}\\facts\\*.md 与 ${dir}\\decisions\\*.md 的 frontmatter（id、topic、type）和正文首行；inbox\\*.md 的候选也一起看。`,
        '2. 给没有主题、或主题跟内容对不上的条目起一个短名：优先复用已有的主题（不超过 12 个字），确实都不合适才新建。',
        `3. 把结果写成 ${dir}\\.topic-candidates.json，格式 [{"id":"...","topic":"...","why":"一句话理由"}]。只写这一个文件，不要改条目。`,
        '4. 写完回一句"已写入 N 条建议"，我会在面板里逐条确认。',
      ].join('\n');
    };

    /**
     * 归档层的**分类 → 主题行 → 条目**三层（用户 2026-09-23 定，2026-09-29 简化成一级主题）：
     *
     *   已归档 → 「已蒸馏 / 已废弃 / 暂时不用 / 你自建的」→ 主题行（点开才见条目）→ 条目
     *
     * 为什么分两层而不是像别的阶段那样只按一个维度分：归档条目已经不影响模型了，
     * 这时最有用的两个问题依次是"它为什么退场"（决定还能不能取回、值不值得看）
     * 和"它讲的是什么话题"（在那堆里找具体一条）。挤成一层就只能回答其中一个。
     */
    const archiveCategoryOf = (e) => {
      const own = e && typeof e.category === 'string' ? e.category.trim() : '';
      // 旧默认名（`已过期`）按新名归组 —— 老条目不用先迁移，也不会跟「已废弃」裂成两组
      if (own) return LEGACY_CATEGORY_ALIAS[own] || own;
      const byStatus = ARCHIVE_CATEGORY_DEFAULT[e && e.status];
      return byStatus || ARCHIVE_CATEGORY_OTHER;
    };

    /**
     * 主题**只有一级**（2026-09-29 用户决定撤掉两级）。
     *
     * 曾经试过"主题名里带分隔符就是两级"（`DSH 插件开发/面板` → 父 + 子），零迁移、
     * 不加字段的好处是真的，但**代价在界面**：父分组要不要出、条数算不算子级、
     * 分组头位置在真实数据上反复踩坑（用户原话"两级主题 bug 有点多，还是换回一级主题吧"）。
     * 现在的模型最简单也最不会错：**主题名就是一个字符串**，同名就是一组。
     * 名字里真带了 `/` 也只是普通字符（老库里这么写过的，会原样显示成一个主题名，
     * 用「改主题名」批量改掉即可）。
     */

    /**
     * 只取路径里的**文件名**。
     *
     * 为什么不在行里显示路径（哪怕只是尾部）：面板截图会进公开仓库与市场页，
     * 路径会带出本地工作区根；而且行里已经有类型（事实/决策）和 id —— 目录那一段是纯噪音。
     * 完整路径在 hover 的 `title` 里，点整行还能直接打开文件，所以信息一点没丢。
     *
     * ⚠️ 别用 CSS 的 `direction: rtl` 去"从左边截"：RTL 段落里 bidi 规则会把
     * `2026-09-23-xxx` 这种数字开头的名字**重排**，显示出来是错的名字。
     */
    const baseName = (p) => {
      const str = String(p == null ? '' : p);
      const cut = Math.max(str.lastIndexOf('/'), str.lastIndexOf('\\'));
      return cut >= 0 ? str.slice(cut + 1) : str;
    };

    /**
     * 分节：一行「分组头」（**可点**，带自绘箭头）+ 缩进的条目体。
     *
     * 折叠状态由父组件的 `collapsed` 管（不受控的 `<details>` 在 React 里
     * 会被 `open` 属性来回覆盖，刷新后弹回全展开）。
     *
     * @param {object} spec `{ key, title, slug, count, hint, open, onToggle, className, titleAttr }`
     *   `slug` 是磁盘上的文件夹名（facts / decisions / inbox）；没有对应目录的分组传 null。
     *   `titleAttr` 是 hover 提示（归档层的主题行用它补全 `分类 › 主题`，而标题本身只显示主题名）。
     * @param {Array|null} [headTools] 分组头右侧的小工具（如「让模型归类」），不参与折叠开关。
     */
    function section(spec, children, headTools = null) {
      const { key, title, slug, count, hint, open, onToggle, className, titleAttr } = spec;
      return h(
        'div',
        { className: className ? `dsh-memory-delta-section ${className}` : 'dsh-memory-delta-section', key },
        h(
          'div',
          { className: 'dsh-memory-delta-section-head' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-memory-delta-toggle',
              onClick: onToggle,
              'aria-expanded': open ? 'true' : 'false',
              title: `${open ? '收起' : '展开'}${titleAttr ? ` · ${titleAttr}` : ''}`,
            },
            h('span', { className: open ? 'dsh-memory-delta-caret is-open' : 'dsh-memory-delta-caret' }, null),
            h('span', { className: 'dsh-memory-delta-section-title' }, title),
            slug ? h('span', { className: 'dsh-memory-delta-dim dsh-memory-delta-slug' }, `（${slug}）`) : null,
            hint ? h('span', { className: 'dsh-memory-delta-dim dsh-memory-delta-section-hint' }, hint) : null,
            h('span', { className: 'dsh-memory-delta-count' }, String(count)),
          ),
          headTools && headTools.length
            ? h('div', { className: 'dsh-memory-delta-section-tools' }, headTools.filter(Boolean))
            : null,
        ),
        open ? h('div', { className: 'dsh-memory-delta-body' }, children) : null,
      );
    }

    /**
     * 一条记忆。
     *
     * **整行可点 = 打开这条记忆的 .md**（走 `ctx.betterSidebar.openFile`）。
     * `showType` 只在"按标签分组"时开 —— 那时分组头是标签，条目得自己说明是事实还是决策。
     * `actions` 是行内按钮（提升 / 整理文件名），它们**必须自己 stopPropagation**，
     * 否则点按钮会连带触发整行的"打开文件"。
     */
    function item(e, opts) {
      const file = typeof e.file === 'string' && e.file ? e.file : null;
      const tags = Array.isArray(e.tags) ? e.tags : [];
      const typeLabel = e.type === 'decision' ? '决策' : e.type === 'fact' ? '事实' : null;
      const canOpen = Boolean(file) && typeof opts.onOpen === 'function';
      const actions = Array.isArray(opts.actions) ? opts.actions.filter(Boolean) : [];
      return h(
        'div',
        {
          className: 'dsh-memory-delta-item',
          key: e.id,
          role: canOpen ? 'button' : undefined,
          tabIndex: canOpen ? 0 : undefined,
          title: file ? `打开 ${file}` : undefined,
          onClick: canOpen ? () => opts.onOpen(file) : undefined,
        },
        h(
          'div',
          { className: 'dsh-memory-delta-item-head' },
          // 勾选框：批量操作的入口。自己挡住冒泡（否则点勾选会打开文件），
          // 用 `onChange` 而不是 `onClick` 切换（受控 checkbox 点一下会同时触发两者 → 会被切换两次）
          opts.select
            ? h('input', {
                type: 'checkbox',
                className: 'dsh-memory-delta-check',
                checked: Boolean(opts.select.checked),
                'aria-label': '选择这条',
                onClick: (ev) => {
                  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
                },
                onChange: () => opts.select.onToggle(),
              })
            : null,
          opts.showWhere && e.where
            ? h('span', { className: 'dsh-memory-delta-where' }, WHERE_LABEL[e.where] || e.where)
            : null,
          opts.showType && typeLabel
            ? h(
                'span',
                { className: e.type === 'decision' ? 'dsh-memory-delta-badge is-decision' : 'dsh-memory-delta-badge' },
                typeLabel,
              )
            : null,
          e.key ? h('span', { className: 'dsh-memory-delta-key' }, e.key) : null,
          h(
            'span',
            { className: 'dsh-memory-delta-meta' },
            // 主题只在"没按主题分组"时显示 —— 那时分组头就是主题，再标一遍是纯噪音
            opts.showTopic && e.topic ? h('span', { className: 'dsh-memory-delta-tag is-topic', title: `主题：${e.topic}` }, String(e.topic)) : null,
            tags.slice(0, 3).map((t) => h('span', { className: 'dsh-memory-delta-tag', key: t }, String(t))),
            e.date ? h('span', { className: 'dsh-memory-delta-dim' }, String(e.date)) : null,
            actions,
            // 不再给「打开」小标签：整行本来就可点（hover 有底色 + title 提示），标签只是噪音
          ),
        ),
        h('div', { className: 'dsh-memory-delta-line' }, e.line),
        // 搜索结果里带命中片段（含上下文，比首行更有信息量）；相关度只放进 title，不占视觉
        opts.showSnippet && e.snippet && e.snippet !== e.line
          ? h('div', { className: 'dsh-memory-delta-snippet', title: typeof e.score === 'number' ? `score ${e.score}` : undefined }, e.snippet)
          : null,
        // **只显示文件名**，完整路径放在 title（hover）—— 见 baseName 的注释（截图隐私 + 去噪）
        file ? h('div', { className: 'dsh-memory-delta-file', title: file }, baseName(file)) : null,
        // 模型建议的主题（由 `groupedBody` 的调用方塞进来 —— 它要能调 `doTopic`，那在父组件里）
        opts.suggestionRow || null,
        opts.extraRow || null,
      );
    }

    /* ------------------------------------------------------------ 页签组件 */

    function pluginInfoCard(onOpen) {
      var repo = 'https://github.com/' + PLUGIN_INFO.github;
      var row = function (key, label, value, href, title) {
        return h('a', {
          key: key, className: 'dsh-memory-delta-info-row', href: href, target: '_blank', rel: 'noreferrer', title: title || '',
        }, [
          h('span', { key: 'l', className: 'dsh-memory-delta-info-label' }, label),
          h('span', { key: 'v', className: 'dsh-memory-delta-info-value' }, value),
        ]);
      };
      return h('div', { key: 'plugininfo', className: 'dsh-memory-delta-info' }, [
        h('div', { key: 'h', className: 'dsh-memory-delta-info-head' }, [
          h('span', { key: 't', className: 'dsh-memory-delta-info-title' }, '插件信息'),
          h('a', { key: 's', className: 'dsh-memory-delta-info-slogan', href: repo, target: '_blank', rel: 'noreferrer' }, PLUGIN_INFO.slogan),
        ]),
        row('name', '插件', PLUGIN_INFO.name + ' (v' + PLUGIN_INFO.version + ')', repo + '#readme', '到 GitHub 看这个插件'),
        row('gh', 'GitHub', PLUGIN_INFO.github, repo, PLUGIN_INFO.github),
        h('button', {
          key: 'set', type: 'button', className: 'dsh-memory-delta-info-row dsh-memory-delta-info-btn',
          onClick: function () { if (typeof onOpen === 'function') onOpen(PLUGIN_INFO.name); },
        }, [
          h('span', { key: 'l', className: 'dsh-memory-delta-info-label' }, '插件设置'),
          h('span', { key: 'v', className: 'dsh-memory-delta-info-value' }, '打开插件设置'),
        ]),
      ]);
    }

    function MemoryPanel(props) {
      const scope = (props && props.scope) || {};
      const cwd = typeof scope.cwd === 'string' && scope.cwd ? scope.cwd : null;

      const [state, setState] = useState(null);
      const [error, setError] = useState(null);
      const [busy, setBusy] = useState(false);
      // 请求用的 workspace：先信 scope.cwd，scope 里没有就等宿主回话后再修正
      const [workspace, setWorkspace] = useState(cwd);

      const load = useCallback(
        (ws) => {
          setBusy(true);
          requestState(ws)
            .then((data) => {
              setState(data);
              setError(null);
              // 建议区的默认勾选 = 宿主判的"高置信"；每次拉状态都重置（列表本身会变）。
              const sug = data && data.archiveSuggestions;
              if (sug && Array.isArray(sug.suggestions)) {
                // 不在这里改 picks：默认勾选是**渲染期从 data 推的**（`suggestPicked === null` 时），
                // 这样"数据到了"和"勾选被重置"就不会互相打架（见 suggestBlock 里的推导）。
                setSuggestPicked(null);
              } else {
                setSuggestPicked(null);
              }
              // 分类下拉每次都回到"建议的默认值"（用户改过的那次选择不跨刷新保留）。
              setSuggestCategory(null);
              // 复制反馈是一次性的：刷新后回到按钮原样（否则「已复制 ✓」会一直挂着、刷新也不复原）。
              setSuggestPromptMsg('');
              setTopicPromptMsgs({});
              // 反推修正：宿主回的 workspace 才是权威（scope 里可能压根没有 cwd）。
              // 只在**真的变了**的时候才 set，否则每次挂载都会因为 workspace 变化多打一次请求。
              if (!ws && typeof data.workspace === 'string' && data.workspace) {
                setWorkspace((prev) => (prev === data.workspace ? prev : data.workspace));
              }
            })
            .catch((err) => {
              setError(err && err.message ? err.message : String(err));
            })
            .then(() => setBusy(false));
        },
        [],
      );

      // 挂载时拉一次；**不轮询** —— 这个面板是"看一下"用的，不是监控。
      useEffect(() => {
        ensureStyles();
        load(workspace);
        // workspace 变化时重新拉（例如会话切了工作区）
      }, [workspace]);

      /**
       * 会话切了工作区（或页签被宿主复用）时，`props.scope.cwd` 会变，而 `workspace` 是
       * `useState(cwd)` **只取一次**的旧值 —— 上面那条 effect 只依赖 `workspace`，
       * 所以它永远不会因为 cwd 变化而重跑：面板会一直显示（并用它发起写请求）**旧库**。
       * 审计给了 better-sidebar 复用页签实例的源码证据（key 是静态串、scope 来自当前活动会话）。
       * 这里补一条：cwd 变了就跟着换，换了自然触发上面那条 effect 重新拉。
       */
      useEffect(() => {
        if (cwd && cwd !== workspace) setWorkspace(cwd);
      }, [cwd]);

      const onRefresh = () => load(workspace);

      /**
       * 折叠状态：**由我们持有**，默认全展开。
       *
       * 之前用 `<details open>`：`open` 是受控属性，任何一次重渲染（比如点刷新）都会
       * 把用户刚收起来的分组重新弹开，而且原生 marker 又被样式藏了 ——
       * 结果是"看不出能点、点了也记不住"。
       */
      // 「全局规范」与「已归档」默认**折叠**：前者是工作区外的整篇指令文件（展开会把面板淹掉、
      // 也可能把里面的个人信息带进截图）；后者是已经退场的旧结论 —— 它们不再发给模型，
      // 界面上只需要"知道有多少、需要时点开"，默认摊开会把真正在用的 15 条挤到看不见。
      const [collapsed, setCollapsed] = useState({ 'stage:global': true, 'stage:archive': true });
      /**
       * 归纳维度：**三个阶段共用**（待你确认 / 已在用 / 已归档 都跟随它）。
       *
       * 默认 `topic`（主题）—— 主题是**人**指定的归纳（`mem set --topic` / 面板「归类」），
       * 因为类型只回答"该放哪边"，标签又被书写习惯带偏（实测库里 27 条有 21 条的 tags[0]
       * 是 dsh / dsh-memory / dsh-memory-delta 三个几乎同义的桶），只有主题真的把条目**归纳到一起**。
       */
      const [groupBy, setGroupBy] = useState('topic');
      /**
       * 归档层的分组维度。
       *
       * 归档层**也跟随头部的 主题/类型/标签/日期**（用户要求"选主题时归档也按主题分"），
       * 而"主题"这一档在归档层用的是 `archiveTopicOf`：没写主题的按退场原因落到
       * 「已蒸馏」/「已废弃」/「暂时不用」，写了的用你给的主题 —— 所以**你可以在「已归档」下自建大主题**。
       */
      const archiveDimension = () => (groupBy === 'topic' ? 'archive' : groupBy);
      const [topicing, setTopicing] = useState(null);
      /**
       * **勾选**（批量操作的入口）：`{ [id]: true }`。
       *
       * 为什么用勾选而不是"整组按钮"：用户要的两件事其实是同一件 ——
       * "按主题/类型/标签/日期成批处理"（选整组）与"挑出具体几条标记主题"（选部分）。
       * 勾选 + 一条批量工具条能同时满足，而且只有一套心智模型。
       */
      const [selected, setSelected] = useState({});
      /**
       * 「建议归档」的勾选：`{ [id]: true }`，与上面的 `selected` **互不相干** ——
       * 前者是"宿主判的、建议退场的"，后者是"你手动挑出来要批量做事的"。
       * 两者共用一个 selected 会让"全选建议"顺手把常驻列表也勾上（危险且意外）。
       * `null` = 还没动过（用宿主给的默认：高置信勾上、中置信不勾）。
       */
      const [suggestPicked, setSuggestPicked] = useState(null);
      const [suggestCategory, setSuggestCategory] = useState(null);
      /** 「让模型补建议」按钮的反馈（`''` = 没点过；`'copied'` / `'failed'`；刷新即复位）。 */
      const [suggestPromptMsg, setSuggestPromptMsg] = useState('');
      /**
       * 「让模型归类」按钮的反馈，**按分组存**（`{ standing: 'copied' }`）。
       * ⚠️ 曾经是一整个字符串 —— 两个分组头共用，点一个另一个也显示「已复制 ✓」（用户 2026-12-10 报）。
       */
      const [topicPromptMsgs, setTopicPromptMsgs] = useState({});
      /** 批量归类的行内输入（`{ value }`，null = 没打开）。 */
      const [batchTopic, setBatchTopic] = useState(null);
      /** 归档确认里选的分类（默认「已废弃」，可改成「暂时不用」或自己写）。 */
      const [archiveCategoryInput, setArchiveCategoryInput] = useState(ARCHIVE_PRESET_CATEGORIES[0]);
      /** 「改归档分类」的行内输入：`{ id, value }`。 */
      const [categorizing, setCategorizing] = useState(null);
      /** 主题归类（分组头「改主题名」）：`{ from, value }`。 */
      const [renamingTopic, setRenamingTopic] = useState(null);
      /** 按主题搜：`null` = 不限主题。 */
      const [searchTopic, setSearchTopic] = useState(null);
      /** 上一次请求实际用的主题（`runSearch` 用它去重；不然切主题后同词会被当成重复请求跳过）。 */
      const [searchedTopic, setSearchedTopic] = useState(null);
      /**
       * 检索的去重键与请求序号。
       * ⚠️ 必须放 ref：用 state 会被**渲染闭包**卡住（防抖定时器持有旧闭包 → 同词发两次），
       * 而且去重键要能"失败后重置"（state 在 catch 里改要等下一次渲染才生效）。
       */
      const lastSearchKey = useRef(null);
      const searchSeq = useRef(0);
      const [actionError, setActionError] = useState(null);
      const [notice, setNotice] = useState(null);
      // 搜索：query 是输入框内容，results 是宿主回的命中（null = 还没搜/已清空）
      const [query, setQuery] = useState('');
      const [results, setResults] = useState(null);
      const [searchedQuery, setSearchedQuery] = useState(null);
      const [searching, setSearching] = useState(false);
      const [searchError, setSearchError] = useState(null);
      // 「整理文件名」的内联输入：{ id, value }。改名会同时改 frontmatter 的 id 与别处的引用，
      // 所以**不猜名字**（猜错就是一次全库引用改写），让用户自己填。
      const [renaming, setRenaming] = useState(null);
      const [pendingId, setPendingId] = useState(null);
      /**
       * 危险动作的**行内确认条**：`{ id, op, label, hint }`。
       *
       * 为什么不用浏览器原生 `confirm()`：它阻塞页面、跟界面风格不搭，
       * 而且**无头截图会卡在那里**（我们靠截图出产品图）。行内确认既好测也好看。
       */
      const [confirming, setConfirming] = useState(null);
      /**
       * 收尾清 `pendingId`。**每个动作的最后一步都要走它**，包括 catch 那一支 ——
       * 以前是 `.then(() => setPendingId(null))` 逐处手写，漏一处那个按钮就永远停在"保存中…"
       * （而且 `pendingId` 只有一个槽位，`batch`/`topic` 互相同住一个变量，更容易串）。
       */
      const clearPending = () => setPendingId(null);
      /**
       * 折叠状态。默认值**不是全局一致的**：阶段头（全局规范 / 已归档）与归档层的**主题行**
       * 默认收起，其余（分类头、其下条目、主题/类型/标签/日期各分组）默认展开。
       *
       * ⚠️ 所以取反必须按**当前有效状态**来算，不能写 `!prev[key]` ——
       * 默认收起的分组 `prev[key]` 是 `undefined`，`!undefined === true` 只会再置成"收起"，
       * 于是点了没反应。`fallbackOpen` 由调用方（`renderGroup`）按分组自己的默认值给。
       */
      const toggleSection = (key, fallbackOpen = true) =>
        setCollapsed((prev) => ({ ...prev, [key]: isOpen(key, fallbackOpen) }));
      const isOpen = (key, fallbackOpen = true) =>
        collapsed[key] === undefined ? fallbackOpen : !collapsed[key];

      const hostCtx = props.hostCtx || props.ctx || null;

      /**
       * 点条目 → 在侧边栏编辑器里打开这条记忆的 `.md`。
       *
       * 用的是 better-sidebar 的**官方**客户端 API（`BetterSidebarService.openFile`，
       * v0.12.0+ 的能力位 `openFile`）：它内部是 `openTab({type:'editor', path})`，
       * 同一个文件重复点击会聚焦已有页签（tab id 由路径派生）。
       * 这样"改内容/归档/删除"就不必在面板里再造一套 —— 交给现成的编辑器。
       */
      const openMemoryFile = (file) => {
        const svc = hostCtx && hostCtx.betterSidebar;
        if (!svc || typeof svc.openFile !== 'function') {
          setActionError('这个版本的 better-sidebar 没有 openFile 接口，打不开文件（可以到记忆库目录里手动打开）。');
          return;
        }
        try {
          svc.openFile(scope, file, baseNameOf(file));
          setActionError(null);
        } catch (err) {
          setActionError(`打开失败：${err && err.message ? err.message : String(err)}`);
        }
      };

      const actionWorkspace = () =>
        state && typeof state.workspace === 'string' && state.workspace ? state.workspace : workspace;

      /**
       * 跑一次检索。
       *
       * 三条时序纪律（审计 2026-09-23 实测出的三个毛病）：
       *   1. **去重键放 ref、且只在"真的发出去"时写**：以前读的是渲染闭包里的 `searchedQuery`，
       *      而防抖定时器持有旧闭包 → 输入后立刻回车会**同词发两次**；而且失败后仍算"搜过"，
       *      按回车再也发不出去（界面永远停在错误上，只能改字）。
       *   2. **请求带序号**：乱序返回时旧响应会把新结果覆盖掉（输入框写着 A、结果区是 B）。
       *   3. 主题筛选参与去重键：切主题要能重搜。
       */
      const runSearch = (raw, topicOverride) => {
        const q = String(raw ?? '').trim();
        if (!q) {
          setResults(null);
          setSearchedQuery(null);
          setSearchError(null);
          lastSearchKey.current = null;
          return;
        }
        // 主题筛选：`topicOverride` 是"刚点了搜这组"那一路传进来的新主题（状态还没生效，不能用闭包里的）
        const topic = topicOverride !== undefined ? topicOverride : searchTopic;
        const key = `${q}\u0000${topic ?? ''}`;
        if (key === lastSearchKey.current) return;
        const seq = searchSeq.current + 1;
        searchSeq.current = seq;
        lastSearchKey.current = key;
        setSearchedQuery(q);
        setSearchedTopic(topic);
        setSearching(true);
        requestSearch(q, actionWorkspace(), topic)
          .then((data) => {
            if (seq !== searchSeq.current) return; // 过期响应：更新的请求已经在路上，别覆盖
            setResults({
              total: data.total || 0,
              matches: Array.isArray(data.matches) ? data.matches : [],
              query: q,
              topic: data.topic ?? null,
              // 宿主早就在报这两个信号，以前客户端**直接丢掉** —— 于是"搜索结果 20"看起来就是全部
              truncated: data.truncated === true,
              lineDropped: Number(data.lineDropped) || 0,
            });
            setSearchError(null);
          })
          .catch((err) => {
            if (seq !== searchSeq.current) return;
            lastSearchKey.current = null; // 失败不算"搜过" → 再按回车能重试
            setResults(null);
            setSearchError(err && err.message ? err.message : String(err));
          })
          .then(() => {
            if (seq === searchSeq.current) setSearching(false);
          });
      };

      // 输入停顿 200ms 自动搜（回车立即搜）：不轮询、不每次按键都砸一遍磁盘。
      // 主题筛选也进依赖：切主题就该重搜一次（否则界面显示的是上一个主题的结果）。
      useEffect(() => {
        const q = query.trim();
        if (!q) {
          setResults(null);
          setSearchedQuery(null);
          setSearchError(null);
          return undefined;
        }
        const timer = setTimeout(() => runSearch(q), 200);
        return () => clearTimeout(timer);
      }, [query, searchTopic]);

      /** 确认条上的动词（"要<动词>这条？"）。 */
      const CONFIRM_VERB = { demote: '撤回', archive: '归档', restore: '取回', remove: '删除' };

      /** 用户点了「确认 X」之后，按 op 分派到对应动作（危险动作只有这一个出口）。 */
      const runConfirmed = (op, id) => {
        if (op === 'remove') return removeCandidate(id);
        if (op === 'demote') return demote(id);
        if (op === 'archive') return archive(id, archiveCategoryInput);
        if (op === 'restore') return restore(id);
        setConfirming(null);
        return undefined;
      };

      /** 行内按钮必须挡住冒泡 —— 否则点「提升」会连带触发整行的"打开文件"。 */
      const stop = (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      };

      /**
       * 只挡冒泡、**绝不动默认行为** —— 包着输入框的容器与输入框自己的按键事件必须用这个。
       *
       * ⚠️ 真机踩到（用户 2026-09-22："改主题名只能追加、数字加不进去"）：
       * 这里原来用的是 `stop()`（它顺手 `preventDefault()`），而 keydown 的**默认行为就是"把字符插进输入框"**——
       * 于是直接键入的数字/退格全被吃掉；中文反而能进去（输入法上屏走的是合成事件，不是 keydown 的默认行为）。
       * 表现就是"能追加中文、打不了数字、也删不掉预填的旧名字"。**输入框上的按键处理器只能用 halt。**
       */
      const halt = (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
      };

      /**
       * 写记忆库的动作（宿主侧复用 CLI 的 `promoteEntry` / `renameEntry`）。
       * 成功后**重新拉一次状态** —— 面板显示的内容必须立刻和磁盘一致。
       */
      const callAction = (payload) => {
        const ws = actionWorkspace();
        return fetch(ACTION_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(ws ? { ...payload, workspace: ws } : payload),
        }).then(async (res) => {
          let data = null;
          try {
            data = await res.json();
          } catch {
            data = null;
          }
          if (!res.ok || !data || data.ok === false) throw new Error((data && data.error) || `HTTP ${res.status}`);
          return data;
        });
      };

      const promote = (e) => {
        setPendingId(e.id);
        return callAction({ op: 'promote', id: e.id })
          .then((r) => {
            setActionError(null);
            setNotice(`已提升 ${r.id} → ${r.target}/，下一轮会话起参与注入`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`提升失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /**
       * **撤回**：常驻 → 候选。和"取代"是两件事（取代进归档；撤回只是"先不当真"）。
       * 它会改冻结层，所以走行内确认。
       */
      const demote = (id) => {
        setConfirming(null);
        setPendingId(id);
        return callAction({ op: 'demote', id })
          .then((r) => {
            setActionError(null);
            setNotice(`已撤回 ${r.id}：回到「待你确认」，下一轮起不再发给模型`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`撤回失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** 删除候选：不可恢复，所以必须过确认条。 */
      const removeCandidate = (id) => {
        setConfirming(null);
        setPendingId(id);
        return callAction({ op: 'remove', id })
          .then((r) => {
            setActionError(null);
            setNotice(`已删除候选 ${r.id}`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`删除失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** **归档**：不再适用又没有替代 → archive/（区别于"取代"）。 */
      const archive = (id, category) => {
        setConfirming(null);
        setPendingId(id);
        return callAction(category ? { op: 'archive', id, category } : { op: 'archive', id })
          .then((r) => {
            setActionError(null);
            setNotice(`已归档 ${r.id}（${r.status}｜分类「${r.category || archiveCategoryOf(r)}」）：不再发给模型，但搜得到、也能取回`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`归档失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** 改**归档分类**（「已归档 → 已蒸馏/已废弃/暂时不用/自建」那一层）。只对归档里的条目有效。 */
      const setCategory = (id, category) => {
        setPendingId(id);
        return callAction({ op: 'category', id, category })
          .then((r) => {
            setCategorizing(null);
            setActionError(null);
            setNotice(`已把 ${r.id} 归到「${r.category}」`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`改归档分类失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** **取回**：archive/ → 待你确认（再确认一次才会重新生效）。 */
      const restore = (id) => {
        setConfirming(null);
        setPendingId(id);
        return callAction({ op: 'restore', id })
          .then((r) => {
            setActionError(null);
            setNotice(`已取回 ${r.id}：回到「待你确认」，再点「提升」才会重新生效`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`取回失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      const startRename = (e) => {
        const base = baseNameOf(e.file || '').replace(/\.md$/, '');
        setRenaming((prev) => (prev && prev.id === e.id ? null : { id: e.id, value: e.key && e.key !== base ? e.key : '' }));
      };

      const doRename = (id, to) => {
        const value = String(to || '').trim();
        if (!value) {
          setActionError('改名失败：新文件名不能为空（建议给一条语义键，比如 sandbox-no-pipe）');
          return Promise.resolve();
        }
        setPendingId(id);
        return callAction({ op: 'rename', id, to: value })
          .then((r) => {
            setRenaming(null);
            setActionError(null);
            setNotice(`已改名 ${r.from} → ${r.to}${r.refs && r.refs.length ? `（同步了 ${r.refs.length} 处引用）` : ''}`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`改名失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /**
       * 这条记忆的文件名"需要整理"吗？
       * 没给 key 的条目拿到的是 `<日期>-<截断的结论>.md`（截断还截在词中间），
       * 而有 key 的条目应当以 key 作文件名 —— 面板把这件事**显示出来**并给一个入口。
       */
      const needsTidy = (e) => {
        const base = baseNameOf(e.file || '').replace(/\.md$/, '');
        if (!base) return false;
        if (e.key) return base !== e.key;
        return /^\d{4}-\d{2}-\d{2}/.test(base);
      };

      /** 收件箱条目上的「提升到 facts/ decisions/」按钮。 */
      const promoteButton = (e) => {
        const target = e.type === 'decision' ? 'decisions' : e.type === 'fact' ? 'facts' : null;
        if (!target) return null;
        return h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
            title: `提升到 ${target}/（确认后才成为常驻记忆）`,
            onClick: (ev) => {
              stop(ev);
              promote(e);
            },
          },
          pendingId === e.id ? '提升中…' : `提升到 ${target}/`,
        );
      };

      /** 条目上的「整理文件名」按钮（id + 文件名 + 引用一起改）。 */
      const tidyButton = (e) =>
        needsTidy(e)
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-memory-delta-mini',
                title: '把文件名改成规范 slug：同时改 frontmatter 的 id、文件名与别处的引用（等价于 mem rename）',
                onClick: (ev) => {
                  stop(ev);
                  startRename(e);
                },
              },
              renaming && renaming.id === e.id ? '取消' : '整理文件名',
            )
          : null;

      /**
       * 常驻条目上的「撤回」按钮 —— 双向迁移的另一半（常驻 → 候选）。
       * 会改冻结层，所以先弹**行内确认条**，不直接动手。
       */
      const demoteButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
            title: '撤回：回到「待你确认」，下一轮起不再发给模型（不等于取代 —— 取代是进归档）',
            onClick: (ev) => {
              stop(ev);
              setConfirming(
                confirming && confirming.id === e.id
                  ? null
                  : {
                      id: e.id,
                      op: 'demote',
                      label: '确认撤回',
                      hint: '撤回后它回到「待你确认」，不再发给模型；想再放回去点一次「提升」就行。',
                    },
              );
            },
          },
          confirming && confirming.id === e.id && confirming.op === 'demote' ? '取消' : '撤回',
        );

      /**
       * 常驻条目上的「归档」按钮 —— 这条不再适用、**又没有新版本顶上来**时用。
       * 与「撤回」的区别：撤回是"先不当真"（还能再提升回来），归档是"退场"（进 archive/，仍可搜、可取回）。
       */
      const archiveButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
                    title: '归档后不再发给模型，但搜得到、也能「取回」。'
                      + '若它其实是被新结论取代了，请用 mem supersede <旧> <新> 建立双向链接（那样会自动归到「已蒸馏」）',
            onClick: (ev) => {
              stop(ev);
              // 每次打开确认条都把分类**重置回默认**（上次给别人选过「已蒸馏」不该带到这一条）
              setArchiveCategoryInput(ARCHIVE_PRESET_CATEGORIES[0]);
              setConfirming(
                confirming && confirming.id === e.id
                  ? null
                  : {
                      id: e.id,
                      op: 'archive',
                      label: '确认归档',
                      // 提示句尽量短：确认条里还要放"选分类"，长句子会把那一行挤乱。
                      // 「有替代请用 supersede」这种进阶说明放按钮的 title（hover 才看）。
                      hint: '归档后不再发给模型，但搜得到、也能取回。',
                    },
              );
            },
          },
          confirming && confirming.id === e.id && confirming.op === 'archive' ? '取消' : '归档',
        );

      /** 归档条目上的「取回」按钮 —— 归档不是终点。 */
      const restoreButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
            title: '取回：archive/ → 待你确认（status 复位为 active，等你再确认一次）',
            onClick: (ev) => {
              stop(ev);
              setConfirming(
                confirming && confirming.id === e.id
                  ? null
                  : { id: e.id, op: 'restore', label: '确认取回', hint: '取回后它回到「待你确认」，再点「提升」才会重新生效。' },
              );
            },
          },
          confirming && confirming.id === e.id && confirming.op === 'restore' ? '取消' : '取回',
        );

      /** 候选条目上的「删除」按钮 —— 不可恢复，同样走确认条。 */
      const removeButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini is-danger',
            disabled: pendingId === e.id,
            title: '删除这个候选（文件会被删掉，不可恢复）',
            onClick: (ev) => {
              stop(ev);
              setConfirming(
                confirming && confirming.id === e.id
                  ? null
                  : {
                      id: e.id,
                      op: 'remove',
                      label: '确认删除',
                      hint: '这个候选的文件会被直接删掉，不可恢复（常驻条目不能这样删，请用「撤回」或取代）。',
                    },
              );
            },
          },
          confirming && confirming.id === e.id && confirming.op === 'remove' ? '取消' : '删除',
        );

      /** 行内确认条：危险动作的第二道闸（替代浏览器原生 confirm —— 那个会卡住无头截图）。 */
      const confirmRow = (e) =>
        confirming && confirming.id === e.id
          ? h(
              'div',
              {
                // ⚠️ 红色只给**真正危险**的动作（删除）：归档/撤回/取回都可逆，一律刷红会让人麻木、也难看
                className: confirming.op === 'remove' ? 'dsh-memory-delta-confirm is-danger' : 'dsh-memory-delta-confirm',
                key: `${e.id}:confirm`,
                onClick: stop,
              },
              h(
                'span',
                { className: 'dsh-memory-delta-confirm-text' },
                `要${CONFIRM_VERB[confirming.op] || '执行'}这条？${confirming.hint}`,
              ),
              // 归档的分类选择**独占一行**（它是"这条归到哪一类"的输入，不是确认/取消那种按钮）
              confirming.op === 'archive'
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-topic', key: 'cat' },
                    ...ARCHIVE_PRESET_CATEGORIES.map((cat) =>
                      h(
                        'button',
                        {
                          type: 'button',
                          key: `cat:${cat}`,
                          className: archiveCategoryInput === cat ? 'dsh-memory-delta-mini is-on' : 'dsh-memory-delta-mini',
                          'aria-pressed': archiveCategoryInput === cat ? 'true' : 'false',
                          title: `归档分类选「${cat}」`,
                          onClick: (ev) => {
                            stop(ev);
                            setArchiveCategoryInput(cat);
                          },
                        },
                        // ⚠️ 选中要**看得见**：光加 is-on 不够（那条样式原先只写给头部维度按钮，
                        // 用户实测"选了看不出哪个"）—— 再加一个 ✓，颜色/字重之外还有符号表达。
                        archiveCategoryInput === cat ? `✓ ${cat}` : cat,
                      ),
                    ),
                    h('input', {
                      value: archiveCategoryInput && !ARCHIVE_PRESET_CATEGORIES.includes(archiveCategoryInput) ? archiveCategoryInput : '',
                      // 候选 = 库里**已经用过**的分类（含你自建的）—— 直接选现成的，或写一个新的
                      list: 'dsh-memory-delta-category-options',
                      placeholder: '或选/写一个分类（新的就是新建）',
                      'aria-label': '归档分类',
                      onChange: (ev) => setArchiveCategoryInput(ev && ev.target ? ev.target.value : ''),
                      onKeyDown: (ev) => halt(ev),
                    }),
                  )
                : null,
              // 动作按钮一行；下面那行只说"会归到哪一类 / 已蒸馏从哪来"（说明不该和按钮抢地方）
              h(
                'div',
                { className: 'dsh-memory-delta-confirm-row', key: 'row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: confirming.op === 'remove' ? 'dsh-memory-delta-mini is-danger' : 'dsh-memory-delta-mini',
                    disabled: pendingId === e.id,
                    onClick: (ev) => {
                      stop(ev);
                      runConfirmed(confirming.op, e.id);
                    },
                  },
                  pendingId === e.id ? '处理中…' : confirming.label,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-memory-delta-mini',
                    onClick: (ev) => {
                      stop(ev);
                      setConfirming(null);
                    },
                  },
                  '取消',
                ),
                confirming.op === 'archive'
                  ? h(
                      'span',
                      { className: 'dsh-memory-delta-dim dsh-memory-delta-confirm-tip', key: 'now' },
                      `→ 归到「${archiveCategoryInput || ARCHIVE_PRESET_CATEGORIES[0]}」`,
                    )
                  : null,
              ),
            )
          : null;

      /** 展开的内联改名输入行。 */
      const renameRow = (e) =>
        renaming && renaming.id === e.id
          ? h(
              'div',
              { className: 'dsh-memory-delta-rename', key: `${e.id}:rename`, onClick: halt },
              h('input', {
                value: renaming.value,
                placeholder: '新文件名（字母/数字/._-，建议用语义键）',
                'aria-label': '新文件名',
                onChange: (ev) => setRenaming({ id: e.id, value: ev && ev.target ? ev.target.value : '' }),
                onKeyDown: (ev) => {
                  halt(ev);
                  if (ev && ev.key === 'Enter') doRename(e.id, renaming.value);
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-memory-delta-mini',
                  disabled: pendingId === e.id,
                  onClick: (ev) => {
                    stop(ev);
                    doRename(e.id, renaming.value);
                  },
                },
                pendingId === e.id ? '改名中…' : '改',
              ),
            )
          : null;

      /* ------------------------------------------------------- 归档分类 */
      /**
       * 归档条目上的「分类」按钮 + 行内输入。
       *
       * 作用范围**只有归档层**（`setArchiveCategory` 在宿主侧也会拒绝非归档条目）：
       * 分类回答的是"它为什么退场"，常驻条目还没退场，不该被问这个问题 ——
       * 否则它就会变成第二个 topic 字段。
       */
      const startCategory = (e) => {
        setConfirming(null);
        setRenaming(null);
        setTopicing(null);
        setCategorizing((prev) => (prev && prev.id === e.id ? null : { id: e.id, value: archiveCategoryOf(e) }));
      };

      const categoryButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
            title: `改归档分类（现在是「${archiveCategoryOf(e)}」）—— 它决定这条排在「已归档」下的哪一类`,
            onClick: (ev) => {
              stop(ev);
              startCategory(e);
            },
          },
          '分类',
        );

      const categoryRow = (e) =>
        categorizing && categorizing.id === e.id
          ? h(
              'div',
              { className: 'dsh-memory-delta-topic', key: `${e.id}:category`, onClick: halt },
              h('input', {
                value: categorizing.value,
                list: 'dsh-memory-delta-category-options',
                placeholder: '归档分类，例如 已废弃 / 暂时不用',
                'aria-label': '归档分类',
                onChange: (ev) => setCategorizing({ id: e.id, value: ev && ev.target ? ev.target.value : '' }),
                onKeyDown: (ev) => {
                  halt(ev);
                  if (ev && ev.key === 'Enter') setCategory(e.id, categorizing.value);
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-memory-delta-mini',
                  disabled: pendingId === e.id,
                  onClick: (ev) => {
                    stop(ev);
                    setCategory(e.id, categorizing.value);
                  },
                },
                pendingId === e.id ? '保存中…' : '保存',
              ),
            )
          : null;

      /* ---------------------------------------------------------------- 归类 */
      // 主题是**人**的归纳（模型不写它），所以只给一个内联输入 —— 复用「整理文件名」那套交互，
      // 不造完整 CRUD：点「归类」→ 填一个主题名（已有主题做候选）→ 保存。
      const startTopic = (e) => {
        setConfirming(null);
        setRenaming(null);
        setTopicing((prev) => (prev && prev.id === e.id ? null : { id: e.id, value: typeof e.topic === 'string' ? e.topic : '' }));
      };

      const doTopic = (id, topic) => {
        setPendingId(id);
        return callAction({ op: 'topic', id, topic: String(topic || '') })
          .then((r) => {
            setTopicing(null);
            setActionError(null);
            setNotice(r.topic ? `已归类 ${r.id} → 「${r.topic}」` : `已清除 ${r.id} 的主题（回到「未归类」）`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`归类失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** 条目行上的「归类」按钮（三种阶段都有 —— 归档层恰恰是最需要归纳的那一层）。 */
      const topicButton = (e) =>
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            disabled: pendingId === e.id,
            title: e.topic ? `改主题（现在是「${e.topic}」）` : '归类：给这条指定一个主题（面板按主题归纳）',
            onClick: (ev) => {
              stop(ev);
              startTopic(e);
            },
          },
          e.topic ? '改主题' : '归类',
        );

      /** 展开的内联「归类」输入行；`datalist` 给的是**库里已有的主题**，避免同义主题越写越多。 */
      const topicRow = (e) =>
        topicing && topicing.id === e.id
          ? h(
              'div',
              { className: 'dsh-memory-delta-topic', key: `${e.id}:topic`, onClick: halt },
              h('input', {
                value: topicing.value,
                list: 'dsh-memory-delta-topic-options',
                placeholder: '主题名，例如 DSH 插件开发（留空 = 未归类）',
                'aria-label': '主题',
                onChange: (ev) => setTopicing({ id: e.id, value: ev && ev.target ? ev.target.value : '' }),
                onKeyDown: (ev) => {
                  halt(ev);
                  if (ev && ev.key === 'Enter') doTopic(e.id, topicing.value);
                },
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-memory-delta-mini',
                  disabled: pendingId === e.id,
                  onClick: (ev) => {
                    stop(ev);
                    doTopic(e.id, topicing.value);
                  },
                },
                pendingId === e.id ? '保存中…' : '保存',
              ),
            )
          : null;

      /* ------------------------------------------------------------ 勾选与批量 */

      /** 原始勾选（可能含已经不存在的 id —— 见 `activeSelection`）。 */
      /**
       * 这条在哪个阶段（批量按钮据此判断"这个动作对整批都成立吗"）。
       *
       * ⚠️ 找不到时必须回 `null`，**不能兜底成 `standing`**：勾选是"跨阶段"的（可以勾一部分候选
       * 再勾一部分常驻），而列表随时会变（刷新后条目可能已经被别处提升/归档）。旧代码兜底成
       * `standing`，于是"只在常驻条目上成立"的动作对一个其实已经不在列表里的 id 也判定可用 ——
       * 点了整批失败、原因还看不懂。现在认不出来就一律不可用。
       */
      const layerOfId = (id) => {
        if ((Array.isArray(state && state.inbox) ? state.inbox : []).some((e) => e && e.id === id)) return 'inbox';
        if ((Array.isArray(state && state.archive) ? state.archive : []).some((e) => e && e.id === id)) return 'archive';
        if ((Array.isArray(state && state.entries) ? state.entries : []).some((e) => e && e.id === id)) return 'standing';
        return null;
      };

      /**
       * 当前界面上真实存在的条目 id 集合（三个阶段合起来）。
       *
       * 勾选状态是**跨视图存活**的（切维度、切阶段、刷新都不清），所以它会残留：
       * 勾了 A 与 B，刷新后 B 已经被别处提升走了 —— 这时候批量工具条还写着"已选 2 条"，
       * 而实际只有 1 条可执行。改成"只把还看得见的算进选中"。
       *
       * ⚠️ 必须在**声明处就能读**：`selectedIds` / `activeSelection` / `layerOfId` 都是
       * 渲染期直接求值的 `const`，放到文件后面会踩 TDZ（`Cannot access before initialization`）。
       */
      const visibleIds = new Set(
        (state
          ? [
              ...(Array.isArray(state.entries) ? state.entries : []),
              ...(Array.isArray(state.inbox) ? state.inbox : []),
              ...(Array.isArray(state.archive) ? state.archive : []),
            ]
          : []
        )
          .map((e) => (e && typeof e.id === 'string' ? e.id : null))
          .filter(Boolean),
      );

      const selectedIds = Object.keys(selected).filter((id) => selected[id]);
      /**
       * **真正参与批量**的选中项：剔除界面上已经没有的 id。
       *
       * 勾选状态跨视图存活（切维度、切阶段、刷新都不清），所以它会残留：勾了 A 与 B，
       * 刷新后 B 已被别处提升走 —— 只报"已选 2 条"、拿 2 条去提交，就会出现
       * "成功 1 条、失败 1 条：找不到条目"这种用户没做错什么的失败。
       */
      const activeSelection = selectedIds.filter((id) => visibleIds.has(id));
      const isSelected = (id) => Boolean(selected[id]);
      const toggleSelected = (id) =>
        setSelected((prev) => {
          const next = { ...prev };
          if (next[id]) delete next[id];
          else next[id] = true;
          return next;
        });
      /** 整组勾选 / 取消（分组头与批量条都用它）。 */
      const setSelection = (ids, on) =>
        setSelected((prev) => {
          const next = { ...prev };
          for (const id of ids) {
            if (on) next[id] = true;
            else delete next[id];
          }
          return next;
        });
      const clearSelection = () => setSelected({});

      /** 批量动作的中文动词（回执与确认条共用）。 */
      const BATCH_VERB = { promote: '提升', demote: '撤回', archive: '归档', restore: '取回', remove: '删除候选', topic: '归类' };

      /**
       * 跑一批动作 —— 宿主侧是 `applyBatch`（逐个复用单条实现）。
       *
       * ⚠️ **部分失败必须说出来**：批量提升时撞上"同一个 key 已有 active"的那几条会失败，
       * 只说"完成"会让人以为全都成功了（"点了没反应"是最难查的体验）。
       */
      const runBatch = (action, ids, extra) => {
        if (!ids.length) return Promise.resolve();
        setPendingId('__batch__');
        return callAction({ op: 'batch', action, ids, ...extra })
          .then((r) => {
            clearSelection();
            setBatchTopic(null);
            setConfirming(null);
            const okCount = Array.isArray(r.succeeded) ? r.succeeded.length : 0;
            const failed = Array.isArray(r.failed) ? r.failed : [];
            if (failed.length) {
              const head = failed.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；');
              setNotice(null);
              setActionError(`批量${BATCH_VERB[action] || action}：成功 ${okCount} 条、失败 ${failed.length} 条 —— ${head}${failed.length > 3 ? `；其余 ${failed.length - 3} 条同类原因` : ''}`);
            } else {
              setActionError(null);
              setNotice(`批量${BATCH_VERB[action] || action}：${okCount} 条完成`);
            }
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`批量${BATCH_VERB[action] || action}失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** 批量工具条上的按钮：`stage` 限定只在选中的条目都属于该阶段时可用。 */
      const batchButton = (action, label, stage, extra) => {
        // ⚠️ 用 `activeSelection`（已剔除界面上不存在的 id）而不是 `selectedIds`：
        // 残留的 id 会让"整批都属于某阶段"的判断失败，于是**所有**按钮都灰着，
        // 而界面上明明显示"已选 1 条"（2026-09-23 测试现场抓到）。
        const ids = activeSelection;
        const ok = ids.length > 0 && (!stage || ids.every((id) => layerOfId(id) === stage));
        // 红色只给**不可逆**的动作（删除）。归档/撤回/取回都能回头，刷红只会让人麻木
        const danger = action === 'remove';
        return h(
          'button',
          {
            type: 'button',
            className: danger ? 'dsh-memory-delta-mini is-danger' : 'dsh-memory-delta-mini',
            disabled: !ok || pendingId === '__batch__',
            title: ok ? undefined : stage === 'inbox' ? '只有候选能做这个（选中的条目里混了别的阶段）' : stage === 'standing' ? '只有常驻条目能做这个' : stage === 'archive' ? '只有归档条目能做这个' : undefined,
            onClick: (ev) => {
              stop(ev);
              if (!ok) return;
              // 危险动作（归档 / 删除）走行内确认；提升本来就是"人确认"那一步，直接执行
              if (action === 'demote' || action === 'archive' || action === 'restore' || action === 'remove') {
                setConfirming({ batch: { action, ids, extra }, label: `${label} ${ids.length} 条`, hint: '' });
                return;
              }
              runBatch(action, ids, extra);
            },
          },
          label,
        );
      };

      /* ------------------------------------------------------------ 主题改名 / 按主题搜 */

      const doRenameTopic = (from, to) => {
        const value = String(to || '').trim();
        if (!value) {
          setActionError('改主题名：新名字不能为空');
          return Promise.resolve();
        }
        setPendingId('__topic__');
        return callAction({ op: 'topic-rename', from, to: value })
          .then((r) => {
            setRenamingTopic(null);
            setActionError(null);
            setNotice(`主题「${r.from}」→「${r.to}」（改了 ${r.changed} 条，含归档层里同名的）`);
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`改主题名失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      /** 在某个主题里搜：切到搜索视图并带上主题筛选（输入框里的词保留）。 */
      const searchInTopic = (topic) => {
        setSearchTopic(topic);
        const q = query.trim();
        if (q) runSearch(q, topic);
      };

      const head = h(
        'div',
        { className: 'dsh-memory-delta-head' },
        h('span', { className: 'dsh-memory-delta-title' }, '记忆'),
        h(
          'span',
          { className: 'dsh-memory-delta-seg' },
          // 顺序即推荐顺序：主题（真正把条目归纳到一起）→ 类型 → 标签 → 日期。
          // 四档都**作用于三个阶段**（待你确认 / 已在用 / 已归档）。
          // 不再有"退场原因"档位（用户 2026-09-23 反馈：不需要）：归档层的主题视角本来就
          // 是「已蒸馏」/「已废弃」/「暂时不用」+ 你自建的主题，见 `archiveTopicOf`。
          h(
            'button',
            { type: 'button', className: groupBy === 'topic' ? 'is-on' : undefined, onClick: () => setGroupBy('topic'), title: '按主题分组（你指定的归纳：没归类的落在「未归类」。归档层先按分类分，分类下面是主题行，点开才见条目）' },
            '主题',
          ),
          h(
            'button',
            { type: 'button', className: groupBy === 'type' ? 'is-on' : undefined, onClick: () => setGroupBy('type'), title: '按类型分组：事实（facts）/ 决策（decisions）' },
            '类型',
          ),
          h(
            'button',
            { type: 'button', className: groupBy === 'tag' ? 'is-on' : undefined, onClick: () => setGroupBy('tag'), title: '按标签分组（取每条的第一个标签）' },
            '标签',
          ),
          h(
            'button',
            {
              type: 'button',
              className: groupBy === 'date' ? 'is-on' : undefined,
              onClick: () => setGroupBy('date'),
              title: '按记录日期分组（同一天的归一组，新的在前）',
            },
            '日期',
          ),
        ),
        h(
          'button',
          { type: 'button', className: 'dsh-memory-delta-btn', onClick: onRefresh, disabled: busy },
          busy ? '读取中…' : '刷新',
        ),
      );

      /** 搜索框：中文连写也能搜（bigram 在宿主侧切），回车立即搜、停顿 200ms 自动搜。 */
      const searchRow = h(
        'div',
        { className: 'dsh-memory-delta-search' },
        h('input', {
          type: 'search',
          className: 'dsh-memory-delta-search-input',
          value: query,
          placeholder: '搜索记忆与流水（中文连写也行，如 沙箱禁管道）',
          'aria-label': '搜索记忆',
          onChange: (ev) => setQuery(ev && ev.target ? ev.target.value : ''),
          onKeyDown: (ev) => {
            if (ev && ev.key === 'Enter') {
              if (typeof ev.preventDefault === 'function') ev.preventDefault();
              runSearch(query);
            }
          },
        }),
        query
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsh-memory-delta-mini',
                title: '清空搜索，回到分组视图',
                onClick: () => {
                  setQuery('');
                  setResults(null);
                  setSearchedQuery(null);
                  setSearchError(null);
                },
              },
              '清空',
            )
          : null,
        searching ? h('span', { className: 'dsh-memory-delta-dim' }, '搜索中…') : null,
      );

      if (error) {
        return h(
          'div',
          { className: 'dsh-memory-delta-tab' },
          head,
          h('div', { className: 'dsh-memory-delta-error' }, `读取记忆库失败：${error}`),
          h('div', { className: 'dsh-memory-delta-dim' }, '可能原因：DSH 里还没加载 dsh-memory-delta 的宿主路由（改完源码要同步 + 重启 DSH）。'),
        );
      }

      if (!state) {
        return h('div', { className: 'dsh-memory-delta-tab' }, head, h('div', { className: 'dsh-memory-delta-muted' }, '读取中…'));
      }

      // ⚠️ 这几个"计数"必须在 `head` **之前**求值：头部要用 archiveCount 决定"退场原因"按钮出不出
      //（放后面会踩 TDZ：`Cannot access 'archiveCount' before initialization` —— 渲染顺序就是求值顺序）。
      // 纯计算、无副作用。
      const counts = state.counts || {};
      const archiveCount = typeof counts.archive === 'number' ? counts.archive : 0;
      const archived = Array.isArray(state.archive) ? state.archive : [];

      const budget = typeof state.budget === 'number' ? state.budget : 0;
      const bytes = typeof state.bytes === 'number' ? state.bytes : 0;
      const over = budget > 0 && bytes > budget;

      // 状态行只留"库在哪 + 注入花多少字节"：各阶段的条数**只在流程条里报一次**，
      // 同一屏里两处报同样的数字只会让人多读一遍（截图里发现的冗余）。
      const statusRow = row(
        'status',
        [
          h('span', { key: 'root', className: 'dsh-memory-delta-muted dsh-memory-delta-path' }, `库：${state.root || '（未配置）'}`),
          h(
            'span',
            { key: 'b', className: over ? 'dsh-memory-delta-warn' : 'dsh-memory-delta-muted' },
            `注入 ${bytes} / ${budget} 字节${over ? '（超出预算）' : ''}`,
          ),
        ].filter(Boolean),
      );

      /**
       * 超预算告警 —— 说清**超了什么 / 为什么有上限 / 怎么办**。
       *
       * 用户反馈："到时提醒明显些，说明白是什么超出了，为什么限制预算等等，别让使用者一脸懵。"
       * 所以这里不是一行红字，而是一块说人话的告警：
       *   · 超了什么：几条常驻、合计多少、超了多少
       *   · 为什么：这段**每轮会话都要发给模型**，是持续成本（顺带换算成 token 量级）
       *   · 怎么办：三个可执行动作（归档/撤回、结论首行写短、调大 maxBytes）
       *   · 还要说清"不会丢东西" —— 否则用户会以为条目被截掉了
       */
      const overBudgetNotice = over
        ? h(
            'div',
            { className: 'dsh-memory-delta-over' },
            h(
              'div',
              { className: 'dsh-memory-delta-over-title' },
              `⚠ 注入已超预算：${counts.active || 0} 条常驻合计 ${bytes} 字节，上限 ${budget} 字节（超 ${bytes - budget}）`,
            ),
            h(
              'div',
              null,
              '这段内容每一轮会话都会发给模型，所以设了上限 —— 大约 1000 字节 ≈ 300~400 tokens/轮，超了就是每轮都多花。',
            ),
            h('div', null, '不会丢东西：注入不会截断，条目一条都不会少（超了只是每轮更贵）。'),
            h('div', { className: 'dsh-memory-delta-over-fix' }, '怎么办：'),
            h(
              'ul',
              { className: 'dsh-memory-delta-over-list' },
              h('li', null, '把不再需要的「归档」或「撤回」—— 就在下面各组条目上'),
              h('li', null, '把条目的结论首行写短：注入只取首行 + key，正文写多长都不花预算'),
              h('li', null, '确实每条都要：调大预算 —— 先改记忆库 memory.config.json 的 injectBudget（插件配置里显式写 maxBytes 也行）'),
            ),
          )
        : null;

      /**
       * 「建议归档」区 —— 超预算告警下面那条"下一步"。
       *
       * 三条纪律（用户 2026-12-07 拍板）：只列**确定性判据**算出来的；高置信默认勾、中置信不勾；
       * 只给建议不替人执行 —— 勾完按一次按钮，走既有的 `op:'batch', action:'archive'`。
       */
      const suggestionData = state && state.archiveSuggestions ? state.archiveSuggestions : null;
      const suggestList = suggestionData && Array.isArray(suggestionData.suggestions) ? suggestionData.suggestions : [];
      // 出现条件：**始终出现**（2026-12-09 用户反馈改）。空态本身要讲清"为什么空 + 还能做什么"
      //（重新扫描 / 让模型写候选），否则面板看起来像这块功能没了。
      /**
       * 复制 + 反馈：成功显示 2 秒再复位 —— 让人看出"这次点了有反应"，又不会让「已复制 ✓」常驻
       * （常驻时用户会以为按钮坏了、也没法再点一次复制，用户 2026-12-10 报）。
       * 失败**不**自动复位：那个只读 textarea 得留着让人手动复制。
       */
      const flashCopy = (text, onMsg) => {
        copyText(text).then((ok) => {
          onMsg(ok ? 'copied' : 'failed');
          if (ok) setTimeout(() => onMsg(''), 2000);
        });
      };

      /** 「暂不归档」：只把 id 写进忽略清单 → 建议区不再列它；**不动条目本身**（仍在常驻层）。 */
      const dismissSuggestion = (id) => {
        setPendingId(`suggestion:${id}`);
        setActionError(null);
        return callAction({ op: 'dismiss-suggestions', ids: [id] })
          .then(() => {
            setNotice('已暂不归档：这条不再出现在「建议归档」里（在「已在用」里照常能手动归档）');
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`暂不归档失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      const restoreSuggestions = () => {
        setPendingId('suggestion:restore');
        setActionError(null);
        return callAction({ op: 'restore-suggestions' })
          .then(() => {
            setNotice('已恢复：被「暂不归档」的条目重新回到建议区');
            load(workspace);
          })
          .catch((err) => {
            setNotice(null);
            setActionError(`恢复建议失败：${err && err.message ? err.message : String(err)}`);
          })
          .then(() => clearPending());
      };

      const suggestVisible = true;
      const suggestBlock = !suggestVisible
        ? null
        : (() => {
            // `null` = 还没动过 → 用宿主判的默认（高置信勾上、中置信不勾）；`{}` = 用户点了全不选。
            const picks =
              suggestPicked === null
                ? suggestList.reduce((acc, s) => {
                    if (s.checked) acc[s.id] = true;
                    return acc;
                  }, {})
                : suggestPicked;
            const pickedIds = suggestList.filter((s) => picks[s.id]).map((s) => s.id);
            const savedBytes = suggestList
              .filter((s) => picks[s.id])
              .reduce((n, s) => n + (Number(s.bytes) || 0), 0);
            const afterBytes = Math.max(0, bytes - savedBytes);
            const catTally = suggestionData && suggestionData.totals && suggestionData.totals.category;
            const defaultCat = ARCHIVE_PRESET_CATEGORIES.concat('已蒸馏').includes(catTally) ? catTally : '已蒸馏';
            const catNow = ARCHIVE_PRESET_CATEGORIES.concat('已蒸馏').includes(suggestCategory) ? suggestCategory : defaultCat;
            const promptText = promptForModel((state && state.root) || '');
            const suggestOpen = isOpen('suggest', false);
            const dismissedCount = Number.isFinite(suggestionData && suggestionData.dismissedCount) ? suggestionData.dismissedCount : 0;
            const suggestTitle = suggestList.length
              ? `建议归档 ${suggestList.length} 条（勾了 ${pickedIds.length} 条，预计省 ${savedBytes} 字节` +
                (budget > 0 ? `；注入将从 ${bytes} 降到约 ${afterBytes} / ${budget}` : '') +
                '）'
              : '建议归档：今天没有命中的候选' + (dismissedCount > 0 ? `（另有 ${dismissedCount} 条被「暂不归档」）` : '');
            return h(
              'div',
              { className: 'dsh-memory-delta-suggest' },
              h(
                'div',
                { className: 'dsh-memory-delta-suggest-head' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-memory-delta-toggle',
                    'aria-expanded': suggestOpen ? 'true' : 'false',
                    title: `${suggestOpen ? '收起' : '展开'}「建议归档」`,
                    onClick: (ev) => {
                      stop(ev);
                      toggleSection('suggest', false);
                    },
                  },
                  h('span', { className: suggestOpen ? 'dsh-memory-delta-caret is-open' : 'dsh-memory-delta-caret' }, null),
                  h('span', { className: 'dsh-memory-delta-suggest-title' }, suggestTitle),
                ),
                dismissedCount > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        disabled: pendingId === 'suggestion:restore',
                        title: '把点过「暂不归档」的条目重新放回建议区（不改记忆内容）',
                        onClick: (ev) => {
                          stop(ev);
                          restoreSuggestions();
                        },
                      },
                      `恢复已忽略的 ${dismissedCount} 条`,
                    )
                  : null,
              ),
              suggestOpen
                ? h(
                'div',
                { className: 'dsh-memory-delta-suggest-body' },
              suggestionData && suggestionData.dismissedError
                ? h('div', { className: 'dsh-memory-delta-warn' }, suggestionData.dismissedError)
                : null,
              suggestionData && suggestionData.manualError
                ? h('div', { className: 'dsh-memory-delta-warn' }, suggestionData.manualError)
                : null,
              h(
                'div',
                { className: 'dsh-memory-delta-dim' },
                suggestList.length
                  ? '判据都是确定性的：复核期已过、首行写着“已…”（事情已收尾）、像时点快照的数字。高置信的默认勾上 —— 你可以点掉不认同的，再按下面那个按钮一次归档。'
                  : '规则只认确定性信号（复核期、首行写“已…”、带时点的数字），今天没有命中 —— 这不等于库里没有该退场的条目。可以「重新扫描」重算，或点「让模型补建议」复制一段提示词发给我：我写一个候选文件，你勾选后才归档。',
              ),
              h(
                'div',
                { className: 'dsh-memory-delta-suggest-tools' },
                suggestList.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        onClick: (ev) => {
                          stop(ev);
                          const all = {};
                          for (const s of suggestList) all[s.id] = true;
                          setSuggestPicked(all);
                        },
                      },
                      '全选',
                    )
                  : null,
                suggestList.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        onClick: (ev) => {
                          stop(ev);
                          setSuggestPicked({});
                        },
                      },
                      '全不选',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-memory-delta-mini',
                    disabled: busy,
                    title: '重新读一遍记忆库并重算建议（等价于头部「刷新」，只读本机文件、不联网）',
                    onClick: (ev) => {
                      stop(ev);
                      load(workspace);
                    },
                  },
                  busy ? '扫描中…' : '重新扫描',
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-memory-delta-mini',
                    onClick: (ev) => {
                      stop(ev);
                      flashCopy(promptText, setSuggestPromptMsg);
                    },
                    title: '规则会漏（语义判断判不出来）—— 复制一段提示词发我，我写候选文件、你勾选后才归档',
                  },
                  suggestPromptMsg === 'copied' ? '已复制 ✓' : '让模型补建议',
                ),
                suggestPromptMsg === 'failed'
                  ? h(
                      'textarea',
                      {
                        className: 'dsh-memory-delta-mini',
                        rows: 3,
                        readOnly: true,
                        value: promptText,
                        onFocus: (ev) => ev && ev.target && ev.target.select && ev.target.select(),
                        title: '浏览器不允许写剪贴板，请手动全选复制这段',
                      },
                    )
                  : null,
                suggestList.length
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        disabled: pickedIds.length === 0 || pendingId === '__batch__',
                        onClick: (ev) => {
                          stop(ev);
                          if (pickedIds.length) runBatch('archive', pickedIds, { category: catNow });
                        },
                      },
                      `归档选中 ${pickedIds.length} 条`,
                    )
                  : null,
                suggestList.length ? h('span', { className: 'dsh-memory-delta-dim' }, '归到') : null,
                suggestList.length
                  ? h(
                      'select',
                      {
                        className: 'dsh-memory-delta-mini',
                        value: catNow,
                        onChange: (ev) => setSuggestCategory((ev && ev.target ? ev.target.value : '') || null),
                        title: '这些条目归档后进哪一层（条目行上随时能改）',
                      },
                      ['已蒸馏', '已废弃', '暂时不用'].map((label) =>
                        h('option', { key: label, value: label }, label),
                      ),
                    )
                  : null,
              ),
              suggestList.length
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-suggest-list' },
                    suggestList.map((s) =>
                  h(
                    'label',
                    {
                      key: s.id,
                      className: 'dsh-memory-delta-suggest-row',
                      // hover 显示全名：面板窄，行内文字会被 CSS 省略号截短（2026-12-18 用户要的）。
                      // 原生 title 支持换行 —— 第一行是完整结论首行，后面是 id / key / 理由。
                      title: [
                        s.line || s.id,
                        s.key && s.key !== s.id ? `key：${s.key}` : '',
                        `id：${s.id}`,
                        s.category ? `归档分类：${s.category}` : '',
                        ...(Array.isArray(s.reasons) ? s.reasons : []),
                      ].filter(Boolean).join('\n'),
                    },
                    h('input', {
                      type: 'checkbox',
                      checked: !!picks[s.id],
                      onChange: (ev) => {
                        const on = !!(ev && ev.target && ev.target.checked);
                        setSuggestPicked((prev) => {
                          const next = Object.assign({}, prev === null ? picks : prev || {});
                          if (on) next[s.id] = true;
                          else delete next[s.id];
                          return next;
                        });
                      },
                    }),
                    h('span', { className: 'dsh-memory-delta-suggest-line', title: s.line || s.id }, s.line || s.id),
                    h(
                      'span',
                      { className: 'dsh-memory-delta-tag' },
                      s.confidence === 'high' ? '高置信' : s.source === 'manual' ? '模型标记' : '中置信',
                    ),
                    s.category
                      ? h('span', { className: 'dsh-memory-delta-tag' }, `→ ${s.category}`)
                      : null,
                    h(
                      'span',
                      { className: 'dsh-memory-delta-dim dsh-memory-delta-suggest-why', title: (s.reasons || []).join('；') },
                      (s.reasons || [])[0] || '',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini dsh-memory-delta-suggest-dismiss',
                        disabled: pendingId === `suggestion:${s.id}`,
                        title: '暂不归档：只是不在建议区出现，不影响「已在用」里手动归档',
                        onClick: (ev) => {
                          stop(ev);
                          dismissSuggestion(s.id);
                        },
                      },
                      pendingId === `suggestion:${s.id}` ? '处理中…' : '暂不归档',
                    ),
                  ),
                ),
              )
                : null,
              suggestList.length
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-dim' },
                    '归档不会丢：条目进 archive/，mem recall 与面板搜索照样搜得到；想捞回来用 mem restore <id>。',
                  )
                : null,
                )
                : null,
            );
        })();

      const dueList = Array.isArray(state.due) ? state.due : [];
      const dueBlock = section(
        {
          key: 'due',
          title: '待复核',
          slug: null,
          count: dueList.length,
          className: dueList.length ? 'dsh-memory-delta-due' : null,
          open: isOpen('due'),
          onToggle: () => toggleSection('due'),
        },
        dueList.length === 0
          ? h(
              'div',
              { className: 'dsh-memory-delta-muted dsh-memory-delta-empty' },
              '没有到复核期的记忆 —— 条目的 verify_when 到期后才会出现在这里（mem due 看全量）',
            )
          : dueList.map((d) =>
              h(
                'div',
                { className: 'dsh-memory-delta-due-line', key: d.id },
                h('span', { className: 'dsh-memory-delta-flag dsh-memory-delta-warn' }, overduePhrase(d.overdueDays)),
                h(
                  'span',
                  null,
                  h('span', { className: 'dsh-memory-delta-line' }, d.line),
                  h(
                    'span',
                    { className: 'dsh-memory-delta-verify dsh-memory-delta-dim' },
                    `verify_when: ${d.verifyWhen || '—'}${d.due ? ` → ${d.due}` : ''}`,
                  ),
                ),
              ),
            ),
      );

      const entries = Array.isArray(state.entries) ? state.entries : [];
      /** 新的排前面（同一天按 id 稳定排序）—— "最近记了什么"比字母序有用得多。 */
      const byDateDesc = (list) =>
        [...list].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(a.id).localeCompare(String(b.id)));

      /**
       * 统一渲染一条条目：可点开、带「整理文件名」入口、危险动作要展开确认条。
       *
       * `standing` 为真 = 这条在「已在用」里（给「撤回」按钮）；否则按候选处理（给「删除」）。
       */
      const renderItem = (e, extra) =>
        item(
          e,
          Object.assign(
            {
              onOpen: openMemoryFile,
              showType: false,
              actions: [demoteButton(e), archiveButton(e), tidyButton(e)],
              // 确认条优先：它出现时说明用户刚点了危险按钮，此时不该再显示改名输入
              extraRow: confirmRow(e) || renameRow(e),
            },
            extra || {},
          ),
        );

      /* ------------------------------------------------------------ 归纳维度
         四个维度：**主题**（人指定的归纳，默认）/ 类型（该放哪边）/ 标签 / 日期（什么时候记的）。

         ⚠️ 这些分组以前只作用于「已在用」，于是「待你确认」和「已归档」是两坨平铺的列表
         （用户 2026-09-22 反馈："待我确认和已归档没有跟着类型/标签、日期进行归纳"）——
         尤其归档层（实测 27 条里 21 条在归档）平铺起来最乱。现在**三个阶段共用这一份实现**。 */

      /** 库里已有的主题（给「归类」输入做候选，避免同义主题越写越多）。 */
      const KNOWN_TOPICS = [
        ...new Set(
          [...(Array.isArray(state.entries) ? state.entries : []), ...(Array.isArray(state.inbox) ? state.inbox : []), ...(Array.isArray(state.archive) ? state.archive : [])]
            .map((e) => (e && typeof e.topic === 'string' && e.topic ? e.topic : null))
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b));

      /**
       * 「归档分类」输入框的候选。
       *
       * ⚠️ 只给**能手动选的两个**：`已废弃` / `暂时不用` —— 加上用户**自己建过**的分类。
       * 绝不列这三个（用户 2026-09-29 反馈"可选的归档分组里有已过期等，只保留已废弃和暂时不用"）：
       *   · `已蒸馏`   —— 那是"被取代 / 结论搬进文档"的**自动归类**，由 mem supersede 落，
       *                   列出来等于让人以为"我可以自己声称蒸馏过了"（旧版本就是这么误导的）；
       *   · `已过期`   —— v1.2.x 的旧默认名，现在叫 `已废弃`（列出来会在库里分裂出第二个近义分组）；
       *   · `其它退场` —— 内部兜底值（status 认不出来时用的），不该出现在人选的清单里。
       * 想新建分类直接打字就行（输入框是自由文本），所以候选少不会挡路。
       */
      const BUILTIN_CATEGORIES = new Set([
        ARCHIVE_CATEGORY_DEFAULT.superseded,
        ARCHIVE_CATEGORY_DEFAULT.expired,
        ARCHIVE_CATEGORY_PARKED,
        ARCHIVE_CATEGORY_OTHER,
        ...Object.keys(LEGACY_CATEGORY_ALIAS),
      ]);
      /** 库里已经用过的归档分类（原始值；按"内置/旧名"过滤一遍才给人选）。 */
      const KNOWN_CATEGORIES = [
        ...new Set(
          (Array.isArray(state.archive) ? state.archive : [])
            .map((e) => (e && typeof e.category === 'string' && e.category ? e.category : null))
            .filter(Boolean),
        ),
      ].sort((a, b) => a.localeCompare(b));
      const CATEGORY_OPTIONS = [
        ...ARCHIVE_PRESET_CATEGORIES,
        ...KNOWN_CATEGORIES.filter((c) => !BUILTIN_CATEGORIES.has(LEGACY_CATEGORY_ALIAS[c] || c)),
      ].filter((c, i, arr) => arr.indexOf(c) === i);

      /**
       * 按记录日期分组用的日期人话（今天 / 昨天 / 前天 / 周几）——
       * 比一串 ISO 日期好读，且**用 state.today 算差**，不靠浏览器本地时区猜。
       */
      const TODAY = typeof state.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(state.today) ? state.today : null;
      const dayLabel = (day) => {
        if (day === NO_DATE) return '没有日期';
        if (!TODAY) return day;
        const diff = (Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86400000;
        if (diff === 0) return `${day}（今天）`;
        if (diff === 1) return `${day}（昨天）`;
        if (diff === 2) return `${day}（前天）`;
        const week = '日一二三四五六'[new Date(`${day}T00:00:00Z`).getUTCDay()];
        return diff > 0 ? `${day}（周${week}）` : `${day}（未来）`;
      };

      /** 按"取值函数"分组：命名组按条数降序（大头在前），未命名的组**永远放最后**。 */
      const bucket = (list, pick, { missingKey, missingTitle, missingHint, hint, namedHint }) => {
        const map = new Map();
        for (const e of list) {
          const k = pick(e) || missingKey;
          if (!map.has(k)) map.set(k, []);
          map.get(k).push(e);
        }
        const named = [...map.entries()].filter(([k]) => k !== missingKey);
        named.sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])));
        const groups = named.map(([k, l]) => ({ key: k, title: String(k), hint: namedHint || hint, list: l }));
        const missing = map.get(missingKey);
        if (missing) groups.push({ key: missingKey, title: missingTitle, hint: missingHint, list: missing });
        return groups;
      };

      /**
       * 当前维度下的子分组 —— **三个阶段共用**。
       *
       * ⚠️ 分组头里的 `slug`（`（facts）` 这种磁盘目录名）与 hint 必须**按层**给：
       * `facts/` 只对「已在用」才是这条条目真正住的地方；候选住在 `inbox/`，
       * 给它标个 `（facts）` 会让人以为文件在那儿（写测试时真踩到）。
       */
      const subGroups = (list, dimension, layer) => {
        if (dimension === 'topic') {
          /**
           * **主题只有一级**：同名就是一组。
           *
           * 这里曾经有一整套"父/子两级主题"（按 `父/子` 拆、父分组再挂子分组）——
           * 撤掉了（用户 2026-09-29："两级主题 bug 有点多"）。理由不是做不到，而是
           * **层级要花在刀刃上**：归档层已经有"分类 → 主题 → 条目"三层，
           * 主题自己再套一层就有四级，分组头该报谁、该收谁全变成判断题。
           */
          const byTopic = new Map();
          for (const e of list) {
            const t = typeof e.topic === 'string' && e.topic.trim() ? e.topic.trim() : NO_TOPIC;
            if (!byTopic.has(t)) byTopic.set(t, []);
            byTopic.get(t).push(e);
          }
          const named = [...byTopic.entries()].filter(([k]) => k !== NO_TOPIC);
          named.sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])));
          const out = named.map(([t, items]) => ({ key: t, title: t, hint: '按主题（你指定的归纳）', list: items }));
          const missing = byTopic.get(NO_TOPIC);
          if (missing) {
            out.push({
              key: NO_TOPIC,
              title: '未归类',
              hint: '还没归纳 · 在条目上点「归类」填一个主题名',
              list: missing,
            });
          }
          return out;
        }
        if (dimension === 'archive') {
          /**
           * **归档层的三层结构**（分类 → 主题 → 条目）：
           *   分类 = `category`（人写的）或按 status 推的默认（已蒸馏 / 已废弃 / 暂时不用）
           *   主题 = 这条记忆原本的 `topic`（可选，**一级**；没有主题的条目直接列在分类下）
           *
           * 分类这一层**始终出分组头**（哪怕这一类只有 0 条），否则用户看不到"这条为什么在这"。
           */
          const byCategory = new Map();
          for (const e of list) {
            const cat = archiveCategoryOf(e);
            if (!byCategory.has(cat)) byCategory.set(cat, []);
            byCategory.get(cat).push(e);
          }
          /**
           * ⚠️ 三个**默认分类**永远在（用户 2026-09-29 定："空的就是 0 条"，不许消失）。
           *
           * 踩过的坑：以前"分类下没有直接条目就不出分类头" → 20 条全在主题里的「已蒸馏」
           * 整块从界面上消失（用户原话"已蒸馏没了"）。分类是**容器**，
           * 它的存在与否由"库里有没有这类退场"决定，不是由"有没有直接挂在它下面的条目"决定。
           */
          for (const dflt of ARCHIVE_CATEGORY_ALWAYS) {
            if (!byCategory.has(dflt)) byCategory.set(dflt, []);
          }
          // 条数多的在前（有东西的先看见，空的默认分类沉底）；条数相同时按名字排，
          // 保证顺序稳定、测试也钉得住
          const cats = [...byCategory.entries()].sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])));
          const out = [];
          for (const [cat, items] of cats) {
            const hint =
              cat === ARCHIVE_CATEGORY_DEFAULT.superseded
                ? '结论已经搬进文档、或被新版本顶上 —— 留着只为留个出处'
                : cat === ARCHIVE_CATEGORY_DEFAULT.expired
                  ? '彻底没用了、不会再启用 —— 结论作废，原因写在条目正文里'
                  : cat === ARCHIVE_CATEGORY_PARKED
                    ? '这个工作区暂时用不上，但换个业务/项目可能又要 —— 想再用：条目上「取回」→「提升」'
                    : '你给的归档分类';
            out.push({
              key: cat,
              title: cat,
              hint,
              // `count` 报的是**这一类总共多少条**（含下面主题里的）
              count: items.length,
              isCategory: true,
              // `list` = 直接挂在分类下的条目（没写主题的那些）；
              // `all` = 这一类**全部**条目 ——「选本组」要选的是整类，不是光那几条没归主题的
              list: items.filter((e) => !(typeof e.topic === 'string' && e.topic.trim())),
              all: items,
            });
            const topicMap = new Map();
            for (const e of items) {
              const t = typeof e.topic === 'string' ? e.topic.trim() : '';
              if (!t) continue;
              if (!topicMap.has(t)) topicMap.set(t, []);
              topicMap.get(t).push(e);
            }
            for (const [t, sub] of [...topicMap.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
              // 主题行**默认收起**（用户 2026-09-29 定："点击主题打开才能看到记忆列表"）——
              // 归档区是"翻旧账"的地方，先给你一张目录，别一上来倒 20 条
              out.push({ key: `${cat}\u0000${t}`, title: t, parent: cat, hint: `「${cat}」下的主题`, nested: true, collapsedByDefault: true, list: sub });
            }
          }
          return out;
        }
        if (dimension === 'tag') {
          return bucket(list, (e) => (Array.isArray(e.tags) && e.tags.length ? String(e.tags[0]) : ''), {
            missingKey: NO_TAG,
            missingTitle: '未加标签',
            missingHint: '这条没有 tags',
            namedHint: '按第一个标签',
          });
        }
        if (dimension === 'date') {
          return bucket(list, (e) => (typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ? e.date : ''), {
            missingKey: NO_DATE,
            missingTitle: '没有日期',
            missingHint: '条目没写 date',
            namedHint: '按记录日期',
          }).map((g) => ({ ...g, title: dayLabel(g.key) }))
            .sort((a, b) => (a.key === NO_DATE ? 1 : b.key === NO_DATE ? -1 : b.key.localeCompare(a.key)));
        }
        // 类型：事实 / 决策 / 其它。目录名（slug）与说明都按层给 —— 见函数头的注释
        const real = layer === 'standing';
        const typeHints =
          layer === 'standing'
            ? { facts: '踩过的坑 & 绕开的方法', decisions: '你定下的约定', other: 'type 未识别' }
            : layer === 'inbox'
              ? { facts: '提升后进 facts/', decisions: '提升后进 decisions/', other: 'type 未识别' }
              : { facts: '归档的事实', decisions: '归档的决策', other: 'type 未识别' };
        const facts = list.filter((e) => e.type === 'fact');
        const decisions = list.filter((e) => e.type === 'decision');
        const other = list.filter((e) => e.type !== 'fact' && e.type !== 'decision');
        return [
          { key: 'facts', title: '事实', slug: real ? 'facts' : null, hint: typeHints.facts, list: facts },
          { key: 'decisions', title: '决策', slug: real ? 'decisions' : null, hint: typeHints.decisions, list: decisions },
          { key: 'other', title: '其它', slug: null, hint: typeHints.other, list: other },
        ].filter((g) => g.list.length);
      };

      /** 某一阶段的条目按钮组 —— 三个阶段各自的动作不一样（提升 / 撤回 / 取回…）。 */
      const actionsFor = (layer, e) => {
        const base = layer === 'inbox' ? [promoteButton(e)] : layer === 'archive' ? [restoreButton(e)] : [demoteButton(e), archiveButton(e)];
        // 「分类」只在归档层出现（它问的是"为什么退场"）
        return [...base, topicButton(e), layer === 'archive' ? categoryButton(e) : null, tidyButton(e), layer === 'inbox' ? removeButton(e) : null];
      };

      /**
       * 分组头下面那条小工具条：**选本组**（批量入口）+ 主题视图里的「改主题名」「搜这组」。
       *
       * 放在组体最前面而不是挤进分组头：分组头已经很满（标题/目录名/说明/条数），
       * 再塞三个按钮就会在窄侧栏里换行难看。
       */
      const groupBar = (layer, dimension, g) => {
        // 归档层的分类头是**容器**：它体内还挂着若干小主题 → 「选本组」指的是整类（`g.all`）
        const ids = (g.all ?? g.list).map((e) => e.id);
        const allOn = ids.length > 0 && ids.every(isSelected);
        const buttons = [
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-memory-delta-mini',
              onClick: (ev) => {
                stop(ev);
                setSelection(ids, !allOn);
              },
            },
            allOn ? `取消本组 ${ids.length} 条` : `选本组 ${ids.length} 条`,
          ),
        ];
        const isNamedTopic = dimension === 'topic' && g.key !== NO_TOPIC;
        if (isNamedTopic) {
          buttons.push(
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-memory-delta-mini',
                title: '改这个主题的名字（所有层里同名的条目一起改）',
                onClick: (ev) => {
                  stop(ev);
                  setRenamingTopic((prev) => (prev && prev.from === g.key ? null : { from: g.key, value: g.key }));
                },
              },
              '改主题名',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-memory-delta-mini',
                title: `只在这个主题里搜（${ids.length} 条）`,
                onClick: (ev) => {
                  stop(ev);
                  searchInTopic(g.key);
                },
              },
              '搜这组',
            ),
          );
        }
        const renaming = isNamedTopic && renamingTopic && renamingTopic.from === g.key;
        return h(
          'div',
          { className: 'dsh-memory-delta-groupbar', key: `${layer}:${dimension}:${g.key}:bar` },
          ...buttons,
          renaming
            ? h(
                'div',
                { className: 'dsh-memory-delta-topic', onClick: halt },
                h('input', {
                  value: renamingTopic.value,
                  list: 'dsh-memory-delta-topic-options',
                  placeholder: '新主题名',
                  'aria-label': '新主题名',
                  onChange: (ev) => setRenamingTopic({ from: g.key, value: ev && ev.target ? ev.target.value : '' }),
                  onKeyDown: (ev) => {
                    halt(ev);
                    if (ev && ev.key === 'Enter') doRenameTopic(g.key, renamingTopic.value);
                  },
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-memory-delta-mini',
                    disabled: pendingId === '__topic__',
                    onClick: (ev) => {
                      stop(ev);
                      doRenameTopic(g.key, renamingTopic.value);
                    },
                  },
                  pendingId === '__topic__' ? '改名中…' : '改名',
                ),
              )
            : null,
        );
      };

      /**
       * 渲染一个阶段的条目：按当前维度分子组。
       *
       * **不再"单组就不出头"**：早期为了少一层折叠试过这条判据，结果真实数据上翻车 ——
       * 「待你确认」里两条候选没主题、第一个标签又相同 → 主题/标签/日期各只剩一组，
       * 于是界面上"只有类型看得出分组"（用户 2026-09-22 反馈的就是这个）。
       * 现在**每个阶段都照维度分组**，一致性优先；单组时那个头也顺带说明"这一组是什么"。
       */
      /**
       * 模型建议的主题（`.topic-candidates.json`）—— **只给建议，点一下才应用**。
       *
       * 一条一个按钮、不做批量：用户要的就是"一条一条确认"（2026-12-10）。
       * 应用走既有的 `op:'topic'`（`doTopic`），不新开写库路径；应用后下一次刷新里
       * 宿主就会把"与现状相同"的建议过滤掉，行下那一条自然消失。
       */
      const topicSuggestionOf = (id) => {
        const list = state && Array.isArray(state.topicSuggestions) ? state.topicSuggestions : [];
        return list.find((s) => s && s.id === id) || null;
      };
      const suggestionRowOf = (e) => {
        const s = topicSuggestionOf(e.id);
        if (!s || !s.topic) return null;
        return h(
          'div',
          { className: 'dsh-memory-delta-suggestion', key: 'suggestion' },
          h('span', { className: 'dsh-memory-delta-dim' }, '模型建议：'),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-memory-delta-mini is-suggest',
              title: s.why || '点一下按这个主题归类（只改这一条）',
              onClick: (ev) => {
                if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
                doTopic(e.id, s.topic);
              },
            },
            `「${s.topic}」`,
          ),
          s.why ? h('span', { className: 'dsh-memory-delta-dim' }, s.why) : null,
        );
      };

      /**
       * 「让模型归类」按钮（分组头右侧）：复制提示词 —— 归类由**人主动触发**，插件不调模型。
       * 浏览器不给写剪贴板时退回一个只读 textarea，让人自己全选复制（与归档那条一致）。
       * `layer` 用来**分开**两个分组头的反馈：点「已在用」那个不该把「待你确认」也点亮。
       */
      const classifyTools = (layer) => {
        const msg = topicPromptMsgs[layer] || '';
        return [
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-memory-delta-mini',
            title: '归类要模型读懂语义、会花 token —— 复制这段提示词发给我，我写建议文件、你在条目行上逐条确认',
            onClick: (ev) => {
              stop(ev);
              flashCopy(classifyPrompt((state && state.root) || ''), (m) =>
                setTopicPromptMsgs((prev) => ({ ...prev, [layer]: m })),
              );
            },
          },
          msg === 'copied' ? '已复制 ✓' : '让模型归类',
        ),
        msg === 'failed'
          ? h(
              'textarea',
              {
                className: 'dsh-memory-delta-mini',
                rows: 2,
                readOnly: true,
                value: classifyPrompt((state && state.root) || ''),
                onFocus: (ev) => ev && ev.target && ev.target.select && ev.target.select(),
                title: '浏览器不允许写剪贴板，请手动全选复制这段',
              },
            )
          : null,
        ];
      };

      const groupedBody = (list, dimension, layer) => {
        const groups = subGroups(list, dimension, layer);
        const rowOf = (e) =>
          renderItem(e, {
            showType: dimension !== 'type',
            showTopic: dimension !== 'topic',
            actions: actionsFor(layer, e),
            suggestionRow: suggestionRowOf(e),
            extraRow: confirmRow(e) || renameRow(e) || topicRow(e) || categoryRow(e),
            // 勾选：三个阶段都能选，批量条按"选中的条目属于哪个阶段"决定按钮可用性
            select: { checked: isSelected(e.id), onToggle: () => toggleSelected(e.id) },
          });
        /** 一个分组 → 一个小节；`extra` 是插在条目后面的东西（归档层用它挂主题行）。 */
        const renderGroup = (g, extra = []) => {
          // 主题行的 key 要带分类前缀（不然 `面板` 这种主题名会在别的分类下撞 key，
          // 折叠状态是**按 key 存的**，撞了就会一起开合）
          const key = g.parent ? `${layer}:${dimension}:${g.parent}/${g.title}` : `${layer}:${dimension}:${g.key}`;
          const openByDefault = g.collapsedByDefault !== true;
          const note = dimension === 'type' && layer === 'standing' && g.key === 'facts'
            ? '换个环境或换个版本，它可能就不成立了 —— 所以写清"什么情况下适用"最有价值。'
            : dimension === 'type' && layer === 'standing' && g.key === 'decisions'
              ? '业务/流程/口味上的决定：只有你改主意才会变 —— 记下"为什么这么定"，我就不会再问第二遍。'
              : null;
          // 空分组（刚被清空的默认分类）不出工具条 ——「选本组 0 条」「搜这组」点了都没意义
          const bar = (g.all ?? g.list).length ? [groupBar(layer, dimension, g)] : [];
          return section(
            {
              key,
              title: g.title,
              slug: g.slug ?? null,
              // 容器的条数是**整类**（含主题里的），不是"直接挂在它下面的那几条" —— 见 subGroups 里的注释
              count: g.count ?? g.list.length,
              hint: g.hint,
              // 主题行缩进一格 + 小一号字（`.is-child`）；分类头是容器（`.is-category`）。
              // ⚠️ **挂在容器体内**的主题行（`is-nested`）**不再自己缩进** —— 容器体本身已经给了缩进
              // 与左侧竖线，再叠一层会把条目挤到窄侧栏的边缘（条目文字只剩几十像素）。
              className: g.parent
                ? g.nested ? 'is-child is-nested' : 'is-child'
                : g.isCategory ? 'is-category' : undefined,
              // hover 里给全路径（标题只写自己的名字，层级靠缩进表达）
              titleAttr: g.parent ? `${g.parent} › ${g.title}` : undefined,
              open: isOpen(key, openByDefault),
              onToggle: () => toggleSection(key, openByDefault),
            },
            bar
              .concat(note ? [h('div', { className: 'dsh-memory-delta-dim', key: 'note' }, note)] : [])
              .concat(byDateDesc(g.list).map(rowOf))
              .concat(extra),
          );
        };
        /**
         * ⚠️ **归档层是"容器 + 体内挂主题行"**，不是一排平级的分组头。
         *
         * 踩过的坑（用户 2026-09-23 实测）：主题以前跟分类头**平级**排在后面，
         * 于是两个分类各带一串主题混在一起，看不出谁挂在谁下面；
         * 改成嵌套之后，分类头一收起，整类（连同它的主题行）一起收。
         */
        const containers = new Set(groups.filter((g) => g.isCategory).map((g) => g.key));
        return groups
          .filter((g) => !(g.parent && containers.has(g.parent)))
          .map((g) =>
            renderGroup(
              g,
              g.isCategory ? groups.filter((x) => x.parent === g.key).map((x) => renderGroup({ ...x, nested: true })) : [],
            ),
          );
      };

      /* -------------------------------------------------- 已在用（常驻层）
         阶段视角：这一层 = "每轮会话都会自动发给模型"的结论。
         类型（事实/决策）是**这一层内部**的子分组 —— 它回答的是"这条该放哪边"，
         不是"这条在流程哪一步"。以前把类型放在最外层，于是流程位置只能靠小字注释，
         结果是"一眼看不出是干啥的"（真实反馈）。 */
      /**
       * 面板有条数上限（常驻 200 / 候选 50 / 归档 50）。**超过时必须说出来** ——
       * 否则界面看着"库里就这么点东西"，而「取回」「归档」这些承诺在真实数据量下会静默失效
       * （审计 2026-09-23：流程条报的是真实总数，列表却只显示前 N 条，两边对不上还没提示）。
       *
       * ⚠️ 这两个函数必须定义在**用到它们的阶段块之前** —— 之前放在归档块后面，
       * 结果 `standing`/`inboxBlock` 先构造时报 `Cannot access 'omissionFor' before initialization`
       * （TDZ），面板直接变成"读取失败"。
       */
      const omitted = (total, shown, what, howTo) =>
        typeof total === 'number' && total > shown
          ? h('div', { className: 'dsh-memory-delta-note', key: `omitted:${what}` }, `还有 ${total - shown} 条${what}没列出来：${howTo}`)
          : null;

      /** 某个阶段的"省略提示"（放在该阶段的列表后面）。 */
      const omissionFor = (layer) => {
        if (layer === 'inbox') return omitted(typeof counts.inbox === 'number' ? counts.inbox : 0, inbox.length, '候选', '用搜索框搜，或在命令行 mem list --where inbox 看全量');
        if (layer === 'standing') return omitted(typeof counts.active === 'number' ? counts.active : 0, entries.length, '常驻条目', '用搜索框搜，或在命令行 mem list 看全量');
        return null;
      };

      const standingBody = groupedBody(entries, groupBy, 'standing');

      /* -------------------------------------------------- 全局规范（工作区外）
         这份是 **DSH 自己**注入的用户级指令文件（`$DSH_HOME/AGENTS.md`），每个工作区都生效 ——
         它不是本插件注入的，但"已经在生效的东西"不该在界面上完全看不见，否则用户会以为
         全局规范没起作用。它放在「已在用」里最前面（和常驻条目是同一类东西：**每轮都会进上下文**），
         但默认**折叠**：标题上给路径与大小就够，不把整篇糊在脸上。 */
      const glob = state.global && typeof state.global === 'object' ? state.global : null;
      const globalBlock = glob
        ? section(
            {
              key: 'stage:global',
              title: '全局规范',
              slug: null,
              count: glob.exists ? 1 : 0,
              hint: glob.exists
                ? `${glob.displayPath} · ${glob.bytes} 字节 · 每个工作区都生效（DSH 注入，不是本插件）`
                : `${glob.displayPath} 还不存在`,
              open: isOpen('stage:global'),
              onToggle: () => toggleSection('stage:global'),
            },
            [
              h(
                'div',
                { className: 'dsh-memory-delta-dim', key: 'why' },
                '这份文件由 DSH 自带的指令管道注入 —— 不管在哪个工作区、开哪个新会话，它都在上下文里。本插件的记忆库只管当前工作区（`<工作区>/memory`）。',
              ),
              glob.exists && Array.isArray(glob.preview) && glob.preview.length
                ? h(
                    'pre',
                    { className: 'dsh-memory-delta-preview', key: 'preview' },
                    `${glob.preview.join('\n')}\n${glob.truncated ? `…（共 ${glob.lines} 行，面板只显示前 ${glob.preview.length} 行）` : ''}`,
                  )
                : h(
                    'div',
                    { className: 'dsh-memory-delta-muted dsh-memory-delta-empty', key: 'empty' },
                    glob.exists ? '文件是空的' : '还没有这份文件 —— 建了它，每个工作区的新会话都会自动带上',
                  ),
              glob.source
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-dim', key: 'source' },
                    `本库源文件 ${glob.source.name}（${glob.source.bytes} 字节）—— 改完它要同步到上面那份才生效。`,
                  )
                : null,
            ],
          )
        : null;

      /**
       * 工作区规范：`<工作区>/AGENTS.md` + `AGENTS.local.md`（DSH 也每轮注入）。
       *
       * 与全局那份的区别：**这两个文件在工作区内** → better-sidebar 的 workspace fence 允许打开，
       * 所以能直接给「编辑」按钮进侧边栏编辑器（不用我们再造编辑 UI）。
       */
      const wsRules = Array.isArray(state.workspaceRules) ? state.workspaceRules : [];
      const workspaceRulesBlock = section(
        {
          key: 'stage:wsrules',
          title: '工作区规范',
          slug: null,
          count: wsRules.length,
          hint: '只在本工作区生效 · 每轮注入（含 AGENTS.local.md 私有层）',
          open: isOpen('stage:wsrules'),
          onToggle: () => toggleSection('stage:wsrules'),
        },
        wsRules.length
          ? wsRules.map((r) =>
              h(
                'div',
                { className: 'dsh-memory-delta-item', key: r.name },
                h(
                  'div',
                  { className: 'dsh-memory-delta-item-head' },
                  h('span', { className: 'dsh-memory-delta-key' }, r.name),
                  h(
                    'span',
                    { className: 'dsh-memory-delta-meta' },
                    h('span', { className: 'dsh-memory-delta-dim' }, `${r.bytes} 字节`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        title: `在侧边栏编辑器里打开 ${r.name}（这个文件在工作区内，可以直接改）`,
                        onClick: () => openMemoryFile(r.file),
                      },
                      '编辑',
                    ),
                  ),
                ),
              ),
            )
          : h(
              'div',
              { className: 'dsh-memory-delta-muted dsh-memory-delta-empty' },
              '这个工作区还没有 AGENTS.md —— 建了它，本工作区的每个新会话都会自动带上（想只给自己看用 AGENTS.local.md，不进 git）',
            ),
      );

      /**
       * 「已在用」= 常驻条目（`facts/` `decisions/`）**+ 两份每轮注入的规范文件**。
       *
       * ⚠️ 空态只替换**列表那一部分**，不能替换整个分组的正文（用户 2026-09-29 报："已在用下没有记忆时，
       * 全局规范和工作区规范都没有显示"）。这两份规范**不依赖**库里有没有常驻条目 ——
       * 它们是 DSH 自己每轮注入的东西，只要打开面板就该看得见。
       * 这类"空态分支把兄弟节点一起吃掉"的写法跟"父级是容器"是同一个坑：
       * **空态是列表的空态，不是这个分组内容的空态。**
       */
      const standing = section(
        {
          key: 'stage:standing',
          title: '已在用',
          slug: null,
          count: entries.length,
          hint: entries.length
            ? '每轮会话自动发给模型 · 这就是"它记住了"的部分'
            : '每轮会话自动发给模型（现在只有下面这两份规范）',
          open: isOpen('stage:standing'),
          onToggle: () => toggleSection('stage:standing'),
        },
        [globalBlock, workspaceRulesBlock]
          .concat(entries.length ? standingBody : [])
          .concat(
            entries.length
              ? [omissionFor('standing')].filter(Boolean)
              : [
                  h(
                    'div',
                    { className: 'dsh-memory-delta-muted dsh-memory-delta-empty', key: 'empty' },
                    '还没有已确认的记忆 —— 模型写进「待你确认」的候选，你点一下提升就会到这里',
                  ),
                ],
          ),
        classifyTools('standing'),
      );

      const inbox = Array.isArray(state.inbox) ? state.inbox : [];
      const inboxBlock = section(
        {
          key: 'stage:inbox',
          title: '待你确认',
          slug: 'inbox',
          count: typeof counts.inbox === 'number' ? counts.inbox : inbox.length,
          hint: '模型想记住的 · 你点头才生效（在那之前不会发给模型）',
          open: isOpen('stage:inbox'),
          onToggle: () => toggleSection('stage:inbox'),
        },
        [
          h(
            'div',
            { className: 'dsh-memory-delta-dim', key: 'hint' },
            '这些都是模型自己写的候选（它只能写这里）。点「提升到 facts/ decisions/」确认后才会进「已在用」，才会每轮带给模型。',
          ),
          inbox.length === 0
            ? h(
                'div',
                { className: 'dsh-memory-delta-muted dsh-memory-delta-empty', key: 'empty' },
                '没有待确认的候选 —— 模型用 memory_write 写了结论才会出现在这里，空着是正常的',
              )
            : [groupedBody(inbox, groupBy, 'inbox'), omissionFor('inbox')].filter(Boolean),
        ],
        classifyTools('inbox'),
      );

      /* 归档层：以前只显示一个条数，现在**把条目列出来** —— 否则「取回」没有入口，
         用户会以为"记过、后来被取代了"的东西丢了（其实它还在，也能搜到）。
         `archiveCount` / `archived` 在上面统一定义（头部按钮要用，见 TDZ 注释）。 */
      const archiveBlock = section(
        {
          key: 'stage:archive',
          title: '已归档',
          slug: 'archive',
          count: archiveCount,
          // 默认**折叠**：退场的旧结论不再发给模型，界面上只需"知道多少条、需要时点开"
          hint: '已退场 · 不再发给模型，但搜得到、也能取回（点开看退场原因）',
          open: isOpen('stage:archive'),
          onToggle: () => toggleSection('stage:archive'),
        },
        [
          h(
            'div',
            { className: 'dsh-memory-delta-dim', key: 'note' },
            archiveCount === 0
              ? '还没有归档 —— 结论被取代（supersede）或不再适用（归档）时会搬到这里，不再发给模型'
              : '这些是退场的旧结论：不再发给模型，但仍在库里（可搜索）。点「取回」会把它放回「待你确认」，再确认一次才重新生效。' +
                '上面三个分类（已蒸馏 / 已废弃 / 暂时不用）是常驻的，分类下面是主题行 —— 点开主题才列出条目。',
          ),
          ...(archived.length ? groupedBody(archived, archiveDimension(), 'archive') : []),
          archiveCount > archived.length
            ? h(
                'div',
                { className: 'dsh-memory-delta-note', key: 'more' },
                `还有 ${archiveCount - archived.length} 条归档没列出来（列表按日期**倒序**，所以缺的是更老的）：` +
                  '用搜索框搜它们（归档层能被搜到），或在命令行按 id `mem restore <id>` 取回。',
              )
            : null,
        ].filter(Boolean),
      );

      /** 流程条：一眼看出"我现在看的这几组在流程里的前后关系"。 */
      const flow = h(
        'div',
        { className: 'dsh-memory-delta-flow' },
        '流程：模型写入 → ',
        h('span', { className: 'dsh-memory-delta-flow-now' }, `待你确认 ${typeof counts.inbox === 'number' ? counts.inbox : 0}`),
        ' → ',
        h('span', { className: 'dsh-memory-delta-flow-now' }, `已在用 ${typeof counts.active === 'number' ? counts.active : entries.length}`),
        ' → ',
        h('span', { className: 'dsh-memory-delta-flow-dim' }, `已归档 ${archiveCount}`),
      );

      /* --------------------------------------------------------- 批量操作条 */

      /**
       * 勾选之后出现的批量工具条。
       *
       * 按钮**按阶段的合法性启用**：选中的条目必须全属于该动作要求的阶段（比如"提升"要求全是候选），
       * 混选时按钮禁用并在 title 里说明原因 —— 比"点了报错"友好，也比"静默只处理一部分"诚实。
       * 危险动作（撤回/归档/取回/删除）走**行内确认条**（和单条一样，不用 window.confirm）。
       */
      const batchBar = activeSelection.length
        ? (() => {
            const batch = confirming && confirming.batch ? confirming.batch : null;
            /**
             * 批量归档也要能选分类（用户 2026-09-29："归档时也可创建新的分组"）。
             * 以前批量那条路**没有**分类入口，于是"一次勾 10 条归档"全落进默认的「已废弃」，
             * 想按类放还得一条条再点「分类」—— 与单条能力不对等。
             */
            const catRow = (key) =>
              h(
                'div',
                { className: 'dsh-memory-delta-topic', key },
                ...ARCHIVE_PRESET_CATEGORIES.map((cat) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      key: `cat:${cat}`,
                      className: archiveCategoryInput === cat ? 'dsh-memory-delta-mini is-on' : 'dsh-memory-delta-mini',
                      'aria-pressed': archiveCategoryInput === cat ? 'true' : 'false',
                      title: `归档分类选「${cat}」`,
                      onClick: (ev) => {
                        stop(ev);
                        setArchiveCategoryInput(cat);
                      },
                    },
                    archiveCategoryInput === cat ? `✓ ${cat}` : cat,
                  ),
                ),
                h('input', {
                  value: archiveCategoryInput && !ARCHIVE_PRESET_CATEGORIES.includes(archiveCategoryInput) ? archiveCategoryInput : '',
                  list: 'dsh-memory-delta-category-options',
                  placeholder: '或选/写一个分类（新的就是新建）',
                  'aria-label': '批量归档分类',
                  onChange: (ev) => setArchiveCategoryInput(ev && ev.target ? ev.target.value : ''),
                  onKeyDown: (ev) => halt(ev),
                }),
              );
            const inner = batch
              ? [
                  h('span', { className: 'dsh-memory-delta-confirm-text', key: 'ask' }, `要批量${BATCH_VERB[batch.action] || batch.action}这 ${batch.ids.length} 条？${batch.hint || ''}`),
                  batch.action === 'archive' ? catRow('cat') : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      key: 'go',
                      // 与单条一致：红色只给**不可逆**的删除（归档能取回、撤回能再提升）
                      className: batch.action === 'remove' ? 'dsh-memory-delta-mini is-danger' : 'dsh-memory-delta-mini',
                      disabled: pendingId === '__batch__',
                      onClick: (ev) => {
                        stop(ev);
                        // 批量归档时把选好的分类带上（与单条归档同一条语义）
                        runBatch(batch.action, batch.ids, batch.action === 'archive' ? { ...(batch.extra || {}), category: archiveCategoryInput } : batch.extra);
                      },
                    },
                    `确认${BATCH_VERB[batch.action] || ''} ${batch.ids.length} 条`,
                  ),
                  batch.action === 'archive'
                    ? h(
                        'span',
                        { className: 'dsh-memory-delta-dim dsh-memory-delta-confirm-tip', key: 'now' },
                        `→ 全归到「${archiveCategoryInput || ARCHIVE_PRESET_CATEGORIES[0]}」`,
                      )
                    : null,
                  h(
                    'button',
                    { type: 'button', key: 'cancel', className: 'dsh-memory-delta-mini', onClick: (ev) => { stop(ev); setConfirming(null); } },
                    '取消',
                  ),
                ]
              : [
                  h(
                    'button',
                    {
                      type: 'button',
                      key: 'topic',
                      className: 'dsh-memory-delta-mini',
                      disabled: pendingId === '__batch__',
                      title: '给选中的条目指定同一个主题（留空 = 取消归类）',
                      onClick: (ev) => {
                        stop(ev);
                        setBatchTopic((prev) => (prev ? null : { value: '' }));
                      },
                    },
                    '归类…',
                  ),
                  batchButton('promote', '提升', 'inbox'),
                  batchButton('demote', '撤回', 'standing'),
                  batchButton('archive', '归档', 'standing'),
                  batchButton('restore', '取回', 'archive'),
                  batchButton('remove', '删除候选', 'inbox'),
                  h(
                    'button',
                    { type: 'button', key: 'clear', className: 'dsh-memory-delta-mini', onClick: (ev) => { stop(ev); clearSelection(); } },
                    '清空勾选',
                  ),
                ];
            return h(
              'div',
              { className: 'dsh-memory-delta-batch' },
              h('span', { className: 'dsh-memory-delta-batch-count' }, `已选 ${activeSelection.length} 条`),
              ...inner,
              batchTopic
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-topic', onClick: halt },
                    h('input', {
                      value: batchTopic.value,
                      list: 'dsh-memory-delta-topic-options',
                      placeholder: '主题名（留空 = 取消归类）',
                      'aria-label': '批量主题',
                      onChange: (ev) => setBatchTopic({ value: ev && ev.target ? ev.target.value : '' }),
                      onKeyDown: (ev) => {
                        halt(ev);
                        if (ev && ev.key === 'Enter') runBatch('topic', activeSelection, { topic: batchTopic.value });
                      },
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        disabled: pendingId === '__batch__',
                        onClick: (ev) => {
                          stop(ev);
                          runBatch('topic', activeSelection, { topic: batchTopic.value });
                        },
                      },
                      '保存归类',
                    ),
                  )
                : null,
            );
          })()
        : null;

      /* ------------------------------------------------------------ 搜索块 */
      const searching_ = query.trim().length > 0;
      const hits = results && Array.isArray(results.matches) ? results.matches : [];
      /**
       * 被截断的说明。
       *
       * 宿主一直在回 `truncated`（条数封顶）与 `lineDropped`（流水/会话索引被行级降权折叠），
       * 客户端以前**把它们全丢了** —— 于是"搜索结果 20"看起来就是全部，用户会以为"就这些"
       * （尤其流水层：命中被刻意封顶过，缺的往往正是最相关的那几条）。
       * 没有这个说明时，界面在"结果不全"这件事上是在撒谎。
       */
      const truncationNotice = () => {
        if (!results) return null;
        const parts = [];
        if (results.truncated && !results.lineDropped) parts.push(`命中太多，这里只列了相关度最高的 ${hits.length} 条（共 ${results.total} 条）`);
        if (results.lineDropped) parts.push(`另有 ${results.lineDropped} 条流水/会话索引命中被降权折叠`);
        if (!parts.length) return null;
        return h(
          'div',
          { className: 'dsh-memory-delta-note dsh-memory-delta-trunc', key: 'trunc' },
          `${parts.join('；')} —— 换个更具体的词、或按主题搜（分组头的「搜这组」）能收窄；流水全量用 \`mem recall --where journal\`。`,
        );
      };
      const searchBlock = searching_
        ? section(
            {
              key: 'search',
              title: '搜索结果',
              slug: null,
              count: results ? results.total : 0,
              hint: results ? `“${results.query}”` : `“${query.trim()}”`,
              open: isOpen('search'),
              onToggle: () => toggleSection('search'),
            },
            [
              h(
                'div',
                { className: 'dsh-memory-delta-dim', key: 'hint' },
                searchTopic
                  ? `只在这个主题里搜：「${searchTopic}」—— 主题筛选只作用于条目，流水/会话索引没有主题所以不参与。`
                  : '在条目（facts/ decisions/ inbox/ archive）与流水里按相关度搜 —— 和 `mem recall`、模型用的 memory_search 是同一套打分。清空搜索框回到分组视图。',
              ),
              searchTopic
                ? h(
                    'div',
                    { className: 'dsh-memory-delta-groupbar', key: 'topic-filter' },
                    h('span', { className: 'dsh-memory-delta-tag is-topic' }, `主题：${searchTopic}`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-memory-delta-mini',
                        onClick: (ev) => {
                          stop(ev);
                          setSearchTopic(null);
                        },
                      },
                      '取消主题筛选',
                    ),
                  )
                : null,
              searchError
                ? h('div', { className: 'dsh-memory-delta-error', key: 'err' }, `搜索失败：${searchError}`)
                : results && results.total === 0
                  ? h(
                      'div',
                      { className: 'dsh-memory-delta-muted dsh-memory-delta-empty', key: 'empty' },
                      searchTopic
                        ? `「${searchTopic}」里没有匹配 —— 换个说法，或点上面的「取消主题筛选」去全库搜`
                        : '没有匹配 —— 换个说法，或拆成几个关键词（中文连写会自动切 bigram，不用手动加空格）',
                    )
                  : hits.map((hit) =>
                      item(hit, { onOpen: openMemoryFile, showType: true, showWhere: true, showSnippet: true, actions: [] }),
                    ),
              // 截断说明放在命中列表**之后**：先给结果，再说"还有没列出来的"
              truncationNotice(),
            ],
          )
        : null;

      return h(
        'div',
        { className: 'dsh-memory-delta-tab' },
        head,
        searchRow,
        statusRow,
        overBudgetNotice,
        suggestBlock,
        flow,
        batchBar,
        // 「归类」输入的候选 = 库里**已有**的主题（写新主题是允许的，只是别造同义词）
        KNOWN_TOPICS.length
          ? h(
              'datalist',
              { id: 'dsh-memory-delta-topic-options' },
              KNOWN_TOPICS.map((t) => h('option', { key: t, value: t })),
            )
          : null,
        // 「归档分类」的候选 = 能手动选的两个（已废弃 / 暂时不用）+ 用户自建的分类
        // （`已蒸馏` 是自动归类、`已过期` 是旧名、`其它退场` 是内部兜底 —— 都**不列**，见 CATEGORY_OPTIONS 的注释）
        h(
          'datalist',
          { id: 'dsh-memory-delta-category-options' },
          CATEGORY_OPTIONS.map((c) => h('option', { key: c, value: c })),
        ),
        actionError ? h('div', { className: 'dsh-memory-delta-note' }, actionError) : null,
        notice ? h('div', { className: 'dsh-memory-delta-note dsh-memory-delta-ok' }, notice) : null,
        // 有搜索词时**只显示结果**（否则一屏里两套列表，谁也看不清）
        // 分组顺序 = 流程顺序：待你确认 → 已在用（含全局规范）→ 已归档（待复核是跨阶段提醒，放最前）
        searching_ ? searchBlock : [dueBlock, inboxBlock, standing, archiveBlock],
        pluginInfoCard(props && props.openSettings),
      );
    }

    /* ------------------------------------------------------------ 注册 */

    /**
     * ⚠️ **不能**声明 `inject: ['betterSidebar']`：DSH 的客户端声明只接受字符串数组
     * （`dsh-client-modules: … dsh.client.inject must be a string array`），没有"可选依赖"写法。
     * 一旦声明成硬依赖，**没装 better-sidebar** 的机器上这个条目会永远 pending，
     * 而 web boot 把 pending 当失败 —— 整个界面起不来、直接进安全模式（2026-09-30 实测踩到）。
     *
     * 改成运行时**可选查找**：宿主给动态包的 ctx 门面上，`ctx.get()` 是可选查询，
     * 而直接读 `ctx.betterSidebar` 才会被 inject 声明拦住。
     *
     * ⚠️ 2026-10-01 修：**服务后到是常态**（去掉硬依赖后，我们的客户端可能先于
     * better-sidebar 的 service 就绪），原来拿不到就 `return` = 永久放弃，表现为
     * "侧边栏在、就是没有「记忆」页签"。现在改成**等到服务出现再注册**：
     * 首选 cordis 的服务等待原语 `ctx.inject([...], cb)`（better-sidebar 自己的接入文档
     * 也是这么做的），门面上没有 inject 时退回**有界轮询**（最坏 ~12 秒）。
     *
     * ⚠️ 2026-10-01 二修（代码审查抓到的）：在**动态包**那种 ctx 门面上，读一个它不暴露的
     * 属性不是"返回 undefined"而是**抛异常**（`dsh-cordis-client-runner` 的 `rejectGuard`：
     * `dynamic ctx does not expose "inject"`）。所以"读 `.inject` 前先 typeof 一下"这件事本身
     * 就得包在 try 里 —— 否则这段"门面上没有 inject 就退回轮询"的兜底代码，恰好会在门面上炸掉。
     * 同理：轮询里的注册可能落在**已经被释放的 fiber** 上（这 12 秒窗口里条目被热更/禁用），
     * `ctx.effect` 会抛 `INACTIVE_EFFECT`，而它是在 **timer 回调**里抛的 = 未捕获异常。
     * 两处都收口在本函数里：**拿不到就等、等不到就安静收工，绝不把异常扔进宿主**。
     */
    function pickSidebar(ctx) {
      try {
        const svc = typeof ctx?.get === 'function' ? ctx.get('betterSidebar') : null;
        return svc && typeof svc.registerTab === 'function' ? svc : null;
      } catch {
        // 门面连 get 都不给（或查询本身被拒）—— 当作"服务还没到"
        return null;
      }
    }

    /** 真正注册一次；`owner` 是持有 effect 的 ctx（注入路径下是派生子 ctx，随其释放）。 */
    function registerMemoryTab(owner, sidebar) {
      // 面板只用到这一个服务（`hostCtx.betterSidebar.openFile`），别把整个 ctx 递进去
      const hostCtx = { betterSidebar: sidebar };
      const openSettings = (name) => {
        try {
          const nav = typeof owner.get === 'function' ? owner.get('pluginNavigation') : null;
          if (nav && typeof nav.openBundle === 'function') { nav.openBundle(name); return true; }
        } catch (error) { /* 门面不给这个服务时静默 */ }
        return false;
      };
      owner.effect(() =>
        sidebar.registerTab({
          id: 'dsh-memory-delta:memory',
          title: '记忆',
          // better-sidebar 0.19+ 的 TabDescriptor 有 description（宿主不再给兜底描述），
          // 它显示在「新页签」列表的标题下；不填就只剩标题。
          description: '跨会话记忆：分层 Markdown 库、差分注入、检索与复核',
          order: 60,
          // 单实例：多次打开只聚焦已有页签，不会叠出好几个「记忆」页
          single: true,
          // 把上下文显式喂给组件：面板要调 `betterSidebar.openFile` 打开条目文件。
          // 组件本身在模块顶层定义（不能闭包到 apply 的 ctx），所以这里包一层。
          component: (props) => h(MemoryPanel, Object.assign({}, props, { hostCtx, openSettings })),
        }),
      );
    }

    /** 兜底等待：有界轮询（40 × 300ms），拿到就注册、一直拿不到就静默放弃。 */
    function pollForSidebar(ctx, attempt) {
      try {
        const svc = pickSidebar(ctx);
        if (svc) {
          registerMemoryTab(ctx, svc);
          return;
        }
      } catch {
        // 这条 ctx 已经没法注册了（多半是 fiber 被释放：热更 / 禁用 / 服务消失）。
        // 不再排下一次，也不把异常抛给宿主 —— timer 回调里的异常没人接。
        return;
      }
      if (attempt >= 40 || typeof setTimeout !== 'function') return;
      setTimeout(() => pollForSidebar(ctx, attempt + 1), 300);
    }

    function apply(ctx) {
      const ready = pickSidebar(ctx);
      if (ready) {
        registerMemoryTab(ctx, ready);
        return;
      }
      // ⚠️ 读 `.inject` 本身就可能抛（门面不给这个动词），所以**读取**也在 try 里
      let inject = null;
      try {
        if (typeof ctx?.inject === 'function') inject = ctx.inject.bind(ctx);
      } catch {
        inject = null;
      }
      if (inject) {
        try {
          inject(['betterSidebar'], (child) => {
            const svc = pickSidebar(child) || pickSidebar(ctx);
            if (svc) registerMemoryTab(child && typeof child.effect === 'function' ? child : ctx, svc);
          });
          return;
        } catch {
          // 门面拒绝注入 → 落到轮询（老宿主 / 桩环境）
        }
      }
      pollForSidebar(ctx, 0);
    }

    exports.apply = apply;
    // ⚠️ 故意**不**导出 inject：声明成硬依赖会挂掉整个 web boot（见上）
    // 给测试用的额外出口（宿主只认 apply，其余导出无害）
    exports.MemoryPanel = MemoryPanel;
    exports.ensureStyles = ensureStyles;
    exports.__pollForSidebar = pollForSidebar;
    return module.exports;
  },
});
