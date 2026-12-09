#!/usr/bin/env node
/**
 * mem — dsh-memory-delta CLI（M1）
 *
 * 设计要点（见 memory/design/dsh-memory-delta-plugin.md）：
 *   · 分层：inbox（候选）→ facts/decisions（当前真相）→ archive（被取代）
 *   · 模型默认只能写 inbox；提升到事实层需要显式 promote —— 防止错误结论被反复注入
 *   · 条目是「Markdown + 极简 YAML frontmatter」：人可读、可 git diff、可 review
 *   · 零依赖。frontmatter 只支持一层标量 / 行内数组，故意不支持嵌套（保持可手写、可校验）
 *
 * 根目录解析顺序：--root > $DSH_MEMORY_ROOT > <cwd>/memory
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { renderBaseline } from '../src/planner.mjs';
import { collectDue, duePhrase } from '../src/due.mjs';
import { LAYER_WEIGHT, MAX_LINE_HITS, findMatches, rankDocs } from '../src/search.mjs';
import { suggestArchives } from '../src/suggest.mjs';

const VERSION = '1.3.8';
const CONFIG_FILE = 'memory.config.json';
const TYPES = ['fact', 'decision'];
const STATUSES = ['active', 'superseded', 'expired'];
const DIR_OF = { fact: 'facts', decision: 'decisions', inbox: 'inbox', archive: 'archive' };
const FM_KEYS = ['id', 'type', 'scope', 'key', 'topic', 'category', 'tags', 'status', 'date', 'source', 'supersedes', 'superseded_by', 'verify_when'];

/* ------------------------------------------------------------------ 输出 */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code, s) => (useColor ? `\u001b[${code}m${s}\u001b[0m` : s);
const ok = (s) => console.log(`${c(32, '✓')} ${s}`);
const warn = (s) => console.log(`${c(33, '!')} ${s}`);
const bad = (s) => console.log(`${c(31, '✗')} ${s}`);
const dim = (s) => c(90, s);

function fail(msg, code = 1) {
  console.error(`${c(31, 'error')} ${msg}`);
  process.exit(code);
}

/* ------------------------------------------------------------ 根与配置 */

function resolveRoot(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.DSH_MEMORY_ROOT) return path.resolve(process.env.DSH_MEMORY_ROOT);
  return path.join(process.cwd(), 'memory');
}

/**
 * 默认注入字节预算 —— **只在所有来源都没说话时**才用它。
 *
 * ⚠️ 它只能出现在预算解析的**最后一档**。2026-10-08 修的真问题：插件的 Config schema 给
 * `maxBytes` 带了 `.default(3072)`，于是那一档**永远有值**、库配置成了死配置 ——
 * 用户把库的 `injectBudget` 改成 5000，重启后仍按 3072 报超预算，只好反过来再去 profile 里
 * 钉一个 5000，两个来源互相打架。教训：**带优先级的档位不能有默认值。**
 */
export const DEFAULT_INJECT_BUDGET = 3072;

/**
 * 决定"这次生效的注入字节预算" —— **全仓库只此一份顺序**。
 *
 * 顺序：显式给的（插件配置 `maxBytes` / CLI `--budget`）→ 记忆库 `memory.config.json#injectBudget`
 * → `DEFAULT_INJECT_BUDGET`。插件侧 `openStore()`、面板 `memoryStateOf()`、CLI `mem inject` 与
 * `mem validate` 全部走它 —— **别再各写一遍**（这次就是"五处各写一遍顺序"写歪的）。
 *
 * @param {unknown} explicit 显式来源（插件配置 maxBytes / CLI --budget）；没给就是 undefined
 * @param {unknown} storeBudget 记忆库 memory.config.json#injectBudget
 * @returns {number} 字节
 */
export function resolveBudget(explicit, storeBudget) {
  const e = Number(explicit);
  if (Number.isFinite(e) && e > 0) return e;
  const s = Number(storeBudget);
  if (Number.isFinite(s) && s > 0) return s;
  return DEFAULT_INJECT_BUDGET;
}

function defaultConfig(root) {
  return {
    version: 1,
    scope: `workspace:${path.resolve(process.env.DSH_MEMORY_WORKSPACE || process.cwd())}`,
    injectBudget: DEFAULT_INJECT_BUDGET,
    createdAt: new Date().toISOString().slice(0, 10),
  };
}

/**
 * 读库配置（`memory.config.json`）。
 *
 * ⚠️ 坏 JSON 时**抛异常、不 `fail()`** —— 这个函数在模型工具（`memory_search`/`memory_write`）
 * 与 `createEntry` 的路径上，那两个都跑在 DSH 宿主进程里；`fail()` 是 `process.exit(1)`，
 * 意味着**用户手工把配置写坏一个字符，模型写一条记忆就会把整个 DSH 弄没**
 * （2026-09-23 审计实测：一个尾逗号 → 宿主 exit 1）。
 */
function loadConfig(root) {
  const f = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (err) {
    throw new Error(`${CONFIG_FILE} 不是合法 JSON：${err.message}（修好它，或删掉文件让 mem init 重建）`);
  }
}

/** CLI 专用包装：把 `loadConfig` 的异常翻译成"打印一行 + 退出码 1"。 */
function loadConfigOrFail(root) {
  try {
    return loadConfig(root);
  } catch (error) {
    fail(error.message);
  }
}

/**
 * 记忆库自述（写在库根的 `README.md`）。
 *
 * 为什么要让**库自己带一份说明书**：目录名本来只表达"内容是什么类型"（facts / decisions），
 * 而同一条目在流程里的位置（候选 → 常驻 → 归档）是靠目录混着表达的 —— 单看 `facts/`
 * 这个名字，人既看不出它属于流程哪一步，也看不出"为什么它和 decisions 分家"。
 * 所以把两个轴、判据、命令都写在库里，谁打开这个目录都能立刻看懂。
 *
 * **只有库不存在这个文件时才写**：用户改过就永远不覆盖（它首先是给用户看的）。
 */
const STORAGE_README = `# 记忆库（dsh-memory-delta）

模型每轮会话会自动收到这里**已确认的结论**（\`facts/\` + \`decisions/\` 里的 active 条目）。

一句话记住流程：**模型只能写 \`inbox/\` → 人确认后进 \`facts/\` 或 \`decisions/\` → 被取代的进 \`archive/\`**。

## 注入到底是什么时候发的（最常见的误解）

**不是"每聊一句就把全部记忆发一遍"**，而是**差分注入**：

| 时机 | 实际发给模型的内容 |
| --- | --- |
| **新会话第一轮** | **全量基线**：所有「已在用」条目的结论首行 + 一小段框架说明 |
| **之后每一轮** | 先算差异 —— **没有任何变化就一个字都不发**；有变化就**只发那几条的变化** |
| 条目失效时 | 一条「已失效，不要再依据」——**沉默即代表上一轮的结论全部仍然有效** |

所以：**"注入 N 字节"衡量的是每开一个新会话要付多少**，不是每轮都付这么多。

**超出预算会怎样？不会丢条目** —— 注入**不截断**，只是每轮多花这些 token，并且 \`mem inject\` /
\`mem validate\` / 面板三处都会告警。办法：把结论**首行**写短（注入只取首行，正文不花预算）→
归档不再需要的 → 或调大预算（库配置 \`injectBudget\`；⚠️ 若插件配置里写了 \`maxBytes\`，**以插件为准**）。

**该不该留在"已在用"**，问一句：**"我希望不用主动去查、它自己就会告诉我吗？"**
- 会 → 留在 \`facts/\` / \`decisions/\`（每会话自动到手）
- 只有做那类事时才需要、而且会主动去查（坑与避开法、流程、检查表）→ **搬进文档**，条目 \`archive\`
  ⚠️ **在途的决策别搬走**：搬走后模型不会自动知道，而你还以为它有效（静默失效）。

## 四个目录：先看"在流程哪一步"，再看"内容是什么性质"

| 目录 | 流程位置 | 记什么 | 谁能写 | 参与注入 |
| --- | --- | --- | --- | --- |
| \`inbox/\` | **候选**（还没确认） | 模型觉得值得长期留住的结论 | **只有模型**（\`memory_write\`） | ❌ 从不 |
| \`facts/\` | **常驻** | **踩过的坑 + 怎么绕开**：环境限制、工具行为、真实的失败与解法 | **只有人**（promote） | ✅ 每轮 |
| \`decisions/\` | **常驻** | **你定下的约定**：业务 / 流程 / 口味上的决定 —— 防止重复问你 | **只有人**（promote） | ✅ 每轮 |
| \`archive/\` | **归档** | 退场的旧结论：被取代（supersede）**或**不再适用（archive，status=expired） | 取代/归档时搬过来 | ❌ 永不（但仍搜得到、能取回） |

**三种"退场"别混**（都是从常驻层离开，但不是一回事）：

| 操作 | 什么意思 | 去哪 | 还能回来吗 |
| --- | --- | --- | --- |
| \`demote <id>\` | **先不当真**（还不确定 / 先别发给模型） | → \`inbox/\` | 能：再 \`promote\` 一次就回去 |
| \`archive <id>\` | **不再适用，又没有替代** | → \`archive/\`（status=expired） | 能：\`restore <id>\` 捞回候选层 |
| \`supersede <旧> <新>\` | 这条**错了/过时了**，有新的顶上 | → \`archive/\`（status=superseded） | 能：\`restore\`，或直接改新条目的 supersedes |

**归档之后还分"哪一类"**：每条归档条目有一个**归档分类**（frontmatter 的 \`category\`），
面板里它是「已归档」下面的**第一层**：\`已归档 → 分类 → 主题 → 条目\`。
- 分类默认有**三个**（一直显示，空的就报 0 条）：\`已蒸馏\`、\`已废弃\`、\`暂时不用\`；**你自己写的分类**再加一种。
- 分类下面的**主题行**就是这条记忆原本的 \`topic\`；**点开主题才列出条目**
  （归档区先给你一张目录，不会一上来倒几十条）。没写主题的条目直接列在分类下。
- 三条常见的退场理由：\`已蒸馏\`（结论已经进了文档 / 被新版本顶上，"怎么做"那类多半走这条）、
  \`已废弃\`（彻底没用了，不会再启用）、\`暂时不用\`（这个工作区暂时用不上，换个业务/项目可能又要 ——
  想再用就是条目上的「取回」→「提升」）。
- **人手动归档**：面板确认条里默认选 \`已废弃\`，也可以选 \`暂时不用\` 或自己写一个分类；
  **批量归档**的确认条里同样能选/新建分类。CLI 是 \`mem archive <id> --category "..."\`。
- \`已蒸馏\` **不是**手动归档时挑的选项 —— 它是"这条被新版本取代 / 结论已经搬进文档"的**自动归类**，
  由 \`mem supersede <旧> <新>\`（或 \`mem archive --superseded-by\`、\`promote --supersedes\`）落下来。
  （蒸馏是有实际动作的，不该靠人选一个标签来声称。）
- \`暂时不用\` 与 \`已废弃\` 的差别**只在"还会不会回来"**：两者的 \`status\` 都是 \`expired\`，
  靠 \`category\` 区分 —— 所以它不牵动 validate / 取代链 / restore（那三处只需要知道"它不生效了"）。
- 旧条目没写这个字段的，按 \`status\` 实时推出来（expired → 已废弃、superseded → 已蒸馏），
  所以面板上一样分得对。\`已过期\` 是 v1.2.x 的旧默认名，读到时按 \`已废弃\` 归组（别名，不用预先迁移）。
- 事后想改：面板上条目行的「分类」按钮，或 \`mem set <id> --category "..."\`（**只对归档里的条目有效** ——
  常驻条目还没退场，不该被问"为什么退场"）。
- 它**不进注入、也不影响检索**，纯粹是"归档区怎么读"的归纳。

拿不准一条该放哪边，问一句：**"明天世界变了，这条会不会失效？"**
- 会 → \`facts/\`（比如"沙箱禁止命名管道"—— 换个环境就可能不成立）
- 只有你改主意才失效 → \`decisions/\`（比如"事实层只能由人确认后写入"）
- 还是拿不准 → 放 \`decisions/\`：对现实下断言，错了的代价更大。

**两条写起来的诀窍**（这是这两层真正有用的原因）：
- 放 \`facts/\` 的，写清 **"什么情况下适用"** —— 坑的价值在于"下次别再踩"，而不是"曾经踩过"。
- 放 \`decisions/\` 的，写清 **"为什么这么定"** —— 有了理由，下回我就能自己判断，不会再问你第二遍。

## 根目录的三个文件

| 文件 | 是什么 | 参与注入 |
| --- | --- | --- |
| \`journal.md\` | 流水：过程、调查、一次性结论 —— 可以随便长 | ❌（但搜得到） |
| \`index.md\` | 全部条目的**派生视图**（\`mem index\` 生成，别手改） | ❌（默认也不参与检索，否则每条记忆都会重复命中一次） |
| \`memory.config.json\` | 库配置：默认 scope、注入字节预算 | — |

## 常用命令

\`\`\`bash
mem list / show <id> / due / recall "<词>"   # 看、查、搜索
mem promote <id> [--supersedes <旧id>]       # 人确认：inbox → facts|decisions
mem demote <id>                              # 先不当真：facts|decisions → inbox（能再 promote 回来）
mem archive <id> [--category "已废弃"]       # 不再适用又没有替代：→ archive/（可指定归档分类）
mem restore <id>                             # 取回：archive/ → inbox（再确认一次才重新生效）
mem set <id> --category "已蒸馏"            # 改**归档分类**（「已归档」下的第一层；只对归档条目有效）
mem rm <id>                                  # 删除**候选**（只允许 inbox/；常驻的走上面的退场方式）
mem set <id> --key k --verify-when "3个月后" # 补语义键 / 约定复核时间（到期会在会话里提醒）
mem rename <旧id> <新id>                     # 安全改名（id + 文件名 + 引用一起改）
mem validate                                 # 自检：格式 / id / 双向链接 / 同 key 冲突 / 注入预算
\`\`\`

> 本文件由 \`mem init\` 生成，**可以随便改**；\`mem\` 不会覆盖它。
`;

/** 把自述写进库根 —— 已存在就一个字都不动。 */
function writeStorageReadme(L) {
  const file = path.join(L.root, 'README.md');
  if (fs.existsSync(file)) return false;
  fs.writeFileSync(file, STORAGE_README, 'utf8');
  return true;
}

function ensureLayout(root, { create = true } = {}) {
  if (create) {
    for (const d of ['facts', 'decisions', 'inbox', 'archive']) fs.mkdirSync(path.join(root, d), { recursive: true });
  }
  const L = {
    root,
    facts: path.join(root, 'facts'),
    decisions: path.join(root, 'decisions'),
    inbox: path.join(root, 'inbox'),
    archive: path.join(root, 'archive'),
    index: path.join(root, 'index.md'),
    journal: path.join(root, 'journal.md'),
    config: path.join(root, CONFIG_FILE),
  };
  // 只在**真要写**的路径上补自述（读路径 create:false，绝不产生副作用）
  if (create) writeStorageReadme(L);
  return L;
}

/* -------------------------------------------------- frontmatter 解析/序列化 */

/**
 * 只支持这个子集（故意）：
 *   key: 字符串       key: [a, b]       key: null/true/false/123       key: "带引号的字符串"
 * 不支持嵌套 map、多行字符串、锚点 —— 保持"可手写 + 可校验"。
 *
 * ⚠️ **读侧不能比写侧聪明**（这条是踩出来的）：解析时把 `123` 转成数字、把 `true` 转成布尔、
 * 把 `[a, b]` 转成数组，是很自然的做法；但如果写侧只是 `${v}` 裸写，那么
 * 「看起来不像字符串的字符串」只要**写回一次**就会被静默改类型：
 *   `--topic "123"` → 磁盘 `topic: 123` → 读回来是 number → 面板按 `typeof === 'string'` 分组
 *   就把它归到「未归类」（而条目上又显示着 123）；`--topic "[生产]"` 更会变成数组，
 *   `mem list --topic "[生产]"` 直接匹配不上（设得进、搜不出来）。
 * 所以两侧现在配成一套：**需要引号的值写侧加引号，带引号的值读侧不做任何强转**。
 */
function parseFrontmatter(text) {
  // 带 UTF-8 BOM 的文件（记事本"另存为 UTF-8"、PowerShell Set-Content 等）也要认
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!clean.startsWith('---\n') && !clean.startsWith('---\r\n')) {
    return { data: {}, extra: [], body: text, hasFrontmatter: false };
  }
  const m = clean.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, extra: [], body: text, hasFrontmatter: false };
  const data = {};
  // 工具不认识的键**原样留着**（连值的原文一起）：它们不该因为"点了一次归类"就消失。
  const extra = [];
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const rawValue = line.slice(idx + 1).trim();

    // **块序列**（YAML 标准的多行写法）：`tags:` 后面跟缩进的 `- a` 行。
    // 以前这些行既没有冒号也没被认领 → 直接跳过，`tags` 读成 null；而**写回一次就变成
    // `tags: null`，两个标签永久消失**（2026-09-23 实测）。这里把它们收成一个数组。
    if (rawValue === '') {
      const items = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && lines[i + 1].trim().startsWith('-')) {
        items.push(lines[i + 1].trim().slice(1).trim());
        i += 1;
      }
      if (items.length) {
        if (FM_KEYS.includes(key)) data[key] = coerceField(key, items.map((s) => (isQuoted(s) ? unquote(s) : s)));
        else extra.push({ key, raw: items.join(', ') });
        continue;
      }
    }

    if (!FM_KEYS.includes(key)) {
      extra.push({ key, raw: rawValue });
      continue;
    }
    data[key] = coerceField(key, parseFieldValue(rawValue));
  }
  // body 从原文里切（BOM 只可能出现在最前面，偏移量 = 被剥掉的字节数）
  const bom = text.length - clean.length;
  return { data, extra, body: text.slice(bom + m[0].length), hasFrontmatter: true };
}

/**
 * 解析一个**整值**（可能是 `--- key: value ---` 里 value 的那一段）。
 *
 * 多了一步"剥行内注释"：`tags: [a] # 备注` 这种写法以前会把整段当字符串 → 数组没了
 * （实测：`mem list --tag a` 匹配不到、检索也少了一路命中分）。
 * 只剥**没被引号/方括号包住**的值里的注释 —— YAML 里 `#` 之前的空白是注释的判据，
 * 而引号内的 `#` 是值本身（别把合法的标签吃掉）。
 */
function parseFieldValue(raw) {
  const val = String(raw ?? '').trim();
  const wrapped = (isQuoted(val) && val.length > 1) || (val.startsWith('[') && val.endsWith(']'));
  if (wrapped) return parseFrontmatterValue(val);
  return parseFrontmatterValue(stripInlineComment(val));
}

/** 解析一个 frontmatter 标量/行内数组；**带引号的一律当字符串**（不强转）。 */
function parseFrontmatterValue(val) {
  if (val === '') return null;
  if (isQuoted(val)) return unquote(val);
  if (val === 'null' || val === '~') return null;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+$/.test(val)) return Number(val);
  if (val.startsWith('[') && val.endsWith(']')) return splitInlineArray(val.slice(1, -1));
  return val;
}

/** 值里以 `#` 开头的注释（YAML 行内注释）要剥掉，但**引号里的 `#` 不算**。 */
function stripInlineComment(val) {
  let quote = null;
  for (let i = 0; i < val.length; i += 1) {
    const ch = val[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    // ⚠️ 注释必须由**空白**引出。YAML 里 `#` 要成为注释，前面必须是空白（或整行以它开头）——
    // `a#b` 与 `#hash` 都是值本身。第一版写成"位置 0 也算注释"，直接把标签 `#hash` 吃成了空值
    // （往返保真测试当场抓住）：写侧不必给它加引号的话，就得靠这里认它。
    if (ch === '#' && i > 0 && /\s/.test(val[i - 1])) return val.slice(0, i).trim();
  }
  return val;
}

/**
 * **把数组型字段归一成数组** —— 读边界的类型保真。
 *
 * 为什么必须在读边界做：`tags` / `supersedes` 下游被 `join / includes / map` 直接当数组用，
 * 而人手的写法千奇百怪。2026-09-23 实测（临时库，10 种形态）：
 *   `tags: dsh-memory`（标量）   → 以前读回**字符串** → `mem recall` 与模型的 `memory_search`
 *                                直接 TypeError（`(doc.tags ?? []).join is not a function`），
 *                                而 `mem list --tag` 是**静默匹配不到**（更坏：不报错）
 *   `tags:` + 块序列             → 以前读回 null，**再写一次就把两个标签永久丢掉**
 * 只归一"类型"，不猜值：标量 `a,b` 仍然是一个元素（切不切是用户的写法问题，不是我们的）。
 */
function coerceField(key, value) {
  if (key !== 'tags' && key !== 'supersedes' && key !== 'superseded_by') return value;
  if (key === 'superseded_by') {
    // 约定是"一个 id 或 null"；写成数组多半手滑，取第一个，validate 会把它当问题报出来
    return Array.isArray(value) ? (value.length ? String(value[0]) : null) : value;
  }
  if (value === null || value === undefined || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

const isQuoted = (v) => v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")));
const unquote = (v) => v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');

/** 行内数组的切分：**引号内的逗号不切**（否则 `["a,b"]` 会被切成两半）。 */
function splitInlineArray(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((s) => s.trim()).filter(Boolean).map((s) => (isQuoted(s) ? unquote(s) : s));
}

/**
 * 这个值写出去时要不要加引号？
 *
 * **只覆盖"不加引号就会被读错"的情况**，别过度加引号 —— `scope: workspace:D:\a\b` 这种完全能原样解析
 * （解析器只按**第一个**冒号切，反斜杠对未加引号的值不做处理），一旦给它套上引号，
 * 库里所有条目的这一行都会变、外部按行读 frontmatter 的脚本也会跟着失配。
 */
function needsQuote(s) {
  if (typeof s !== 'string') return false;
  if (s === '') return true; // 空值会被读成 null
  if (s !== s.trim()) return true; // 首尾空白会被 trim 掉
  if (/^(?:null|~|true|false|-?\d+)$/.test(s)) return true; // 会被读成类型
  if (s.startsWith('[') && s.endsWith(']')) return true; // 会被读成行内数组
  if (isQuoted(s)) return true; // 首尾成对引号会被剥掉
  if (/[\n\r]/.test(s)) return true; // 换行会拆掉整行
  return false;
}

const quoteIfNeeded = (s) => (needsQuote(String(s)) ? `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : String(s));

/**
 * 行内数组里的元素：除了标量那套规则，**含逗号/方括号的也必须加引号** ——
 * 否则 `['b,c']` 会被写成 `tags: [b,c]`，读回来变成两个标签（`splitInlineArray` 按逗号切）。
 */
const quoteArrayElement = (s) =>
  needsQuote(String(s)) || /[,[\]]/.test(String(s))
    ? `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : String(s);

/**
 * 序列化一条条目 —— **幂等**：同一份内容写两次，字节必须完全一样。
 *
 * ⚠️ 以前是无条件 `frontmatter + '\n\n' + body`，而 body 本身已经带着**上一次写下的前导换行**：
 * 于是**每写一次，正文开头就多一个空行**。真实库里实测 —— 一条被归类/编辑过几次的条目攒了 7 个空行，
 * 既产生无意义的 diff，也让"格式稳定"不再成立（审计的"序列化不幂等"就是它）。
 * 现在把开头统一规范化成恰好一个空行。
 */
function serializeEntry(entry) {
  const body = String(entry.body ?? '')
    .replace(/^\s*\n+/, '') // 去掉开头累积的空行
    .replace(/\s+$/, '');
  return `${renderFrontmatter(entry.data, entry.extra)}\n\n${body}\n`;
}

/**
 * 把条目渲染回 frontmatter。
 *
 * @param {object} data 已知字段（`FM_KEYS`）
 * @param {Array<{key: string, raw: string}>} [extra] 工具不认识的键：**值按原文回写**，不改写它们的语义
 */
function renderFrontmatter(data, extra = []) {
  const lines = ['---'];
  for (const k of FM_KEYS) {
    if (!(k in data)) continue;
    const v = data[k];
    if (v === null || v === undefined) lines.push(`${k}: null`);
    else if (Array.isArray(v)) lines.push(`${k}: [${v.map(quoteArrayElement).join(', ')}]`);
    else if (typeof v === 'number' || typeof v === 'boolean') lines.push(`${k}: ${v}`);
    else lines.push(`${k}: ${quoteIfNeeded(v)}`);
  }
  for (const { key, raw } of extra) lines.push(`${key}: ${raw}`);
  lines.push('---');
  return lines.join('\n');
}

/* ------------------------------------------------------------ 条目读写 */

function readEntryFile(file) {
  const { data, extra, body, hasFrontmatter } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
  return { file, id: data.id || path.basename(file, '.md'), data, extra, body, hasFrontmatter };
}

function listDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => path.join(dir, f));
}

function readAll(L) {
  const out = [];
  for (const key of ['inbox', 'facts', 'decisions', 'archive']) {
    for (const file of listDir(L[key])) {
      try {
        out.push({ ...readEntryFile(file), where: key });
      } catch (err) {
        out.push({ file, id: path.basename(file, '.md'), error: err.message, where: key, data: {}, body: '' });
      }
    }
  }
  return out;
}

function findById(L, id) {
  return readAll(L).filter((e) => e.id === id);
}

/**
 * **归档分类**（`category`）：条目**为什么进归档**的那一类 —— 面板里是「已归档」下面的第一层。
 *
 * 与 `topic` 的分工（这是本字段存在的唯一理由）：`topic` 是**通用**标签，在「已在用」里也用同一份；
 * 归档层需要的是"它属于哪一类退场"，与它原本讲什么话题无关。
 * 把两件事挤进 `topic` 会让「已在用」的分组也被归档词污染（项目早期就这么干过一版，已回退）。
 *
 * 与 `status` 的关系：`status` 是**机器事实**（expired / superseded，validate 与取代链都靠它），
 * `category` 是**人的归类**。默认由 status 推出来（不再适用→已废弃、被取代→已蒸馏），
 * 但**允许人改成别的**（比如把一条 superseded 归到「已废弃」）—— 所以它是独立字段，不是派生。
 *
 * ⚠️ `暂时不用` **没有对应的 status**：它和「已废弃」一样是 `status=expired`（就是不生效了），
 * 差别只在"还会不会回来"。给它单独造一个 status 会牵动 validate / 取代链 / restore 三处，
 * 而这三处都只需要知道"它不生效"—— 那点区别属于**人的归类**，正是 `category` 的职责。
 */
export const ARCHIVE_CATEGORY_DEFAULT = { expired: '已废弃', superseded: '已蒸馏' };
export const ARCHIVE_CATEGORY_OTHER = '其它退场';
/** 暂时用不上、但可能再启用的那类（2026-09-29 用户加的第三个默认分组）。 */
export const ARCHIVE_CATEGORY_PARKED = '暂时不用';
/**
 * 「已归档」下**永远显示**的分组（哪怕 0 条）：
 * 三个都是"为什么退场"的常见答案，少一个用户就会以为"这类东西不存在"。
 */
export const ARCHIVE_CATEGORY_ALWAYS = ['已蒸馏', '已废弃', ARCHIVE_CATEGORY_PARKED];
/**
 * 旧默认名的别名 —— `已过期` 在 v1.2.x 是默认分类，2026-09-29 改名成 `已废弃`。
 *
 * 在读**和**写边界都归一：老库里的 `category: 已过期` 直接按「已废弃」分组（不用先迁移），
 * 人手再写 `已过期` 也会落成 `已废弃`（否则库里会同时存在两个近义分组）。
 */
export const LEGACY_CATEGORY_ALIAS = { 已过期: '已废弃' };
export const CATEGORY_MAX = 40;

/**
 * 归一化归档分类：空白/超长按读路径**降级**（不抛），只有写路径才严格。
 * @param {{strict?: boolean}} [opts]
 */
export function normalizeCategory(value, { strict = false } = {}) {
  if (value === null || value === undefined) return null;
  const t = String(value).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (strict && t.length > CATEGORY_MAX) throw new Error(`归档分类太长了（${t.length} 字，最多 ${CATEGORY_MAX}）`);
  return LEGACY_CATEGORY_ALIAS[t] || t;
}

/** 一条归档条目**显示用**的分类：人写过的优先，没写就按 status 推。 */
export function categoryOf(e) {
  const own = normalizeCategory(e?.data?.category ?? e?.category ?? null);
  if (own) return own;
  const status = e?.data?.status ?? e?.status;
  return ARCHIVE_CATEGORY_DEFAULT[status] || ARCHIVE_CATEGORY_OTHER;
}

function requireOne(L, id) {
  const hits = findById(L, id);
  if (hits.length === 0) fail(`找不到条目：${id}`);
  if (hits.length > 1) fail(`id 重复（${hits.length} 处）：${id}\n  ${hits.map((h) => h.file).join('\n  ')}`);
  return hits[0];
}

/**
 * `requireOne` 的**抛异常**版本。
 *
 * 写操作现在有两个调用方：CLI（`bin/mem.mjs` 自己被 node 执行）和
 * **DSH 宿主的动作路由**（`src/panel.mjs` 的面板按钮）。后者跑在宿主进程里，
 * 一旦走到 `fail()` 就会 `process.exit(1)` —— 用户点一下按钮，整个 DSH 就没了。
 * 所以共用逻辑必须是"能抛错"的，由各自的外层决定是打印还是回 JSON。
 */
function requireOneOrThrow(L, id) {
  const hits = findById(L, id);
  if (hits.length === 0) throw new Error(`找不到条目：${id}`);
  if (hits.length > 1) throw new Error(`id 重复（${hits.length} 处）：${id}`);
  return hits[0];
}

/** 把结论压成 id 片段。默认只取 20 字符 —— 派生 id 要短，否则中文结论会变成很长的一串。 */
function slugify(s, max = 20) {
  const base = String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return base || 'entry';
}

const today = () => new Date().toISOString().slice(0, 10);

/* ------------------------------------------------------------------ 命令 */

function cmdInit(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root);
  if (fs.existsSync(L.config)) {
    warn(`配置已存在，保持不变：${L.config}`);
  } else {
    const cfg = defaultConfig(root);
    if (opts.scope) cfg.scope = opts.scope;
    fs.writeFileSync(L.config, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    ok(`已创建 ${L.config}`);
  }
  if (!fs.existsSync(L.journal)) {
    fs.writeFileSync(
      L.journal,
      '# 记忆流水（journal）\n\n> 不参与自动注入 —— 流水可以随便长。由 `mem journal add` 追加。\n\n## 流水\n\n',
      'utf8',
    );
  }
  ok(`记忆库就绪：${root}`);
  console.log(dim('  inbox/（候选）→ facts/ decisions/（常驻，参与注入）→ archive/（归档）'));
  console.log(dim('  journal.md index.md README.md（每个目录干什么、流程怎么走，见 README.md）'));
}

/**
 * 归一化 `topic`（主题）—— 面板按它归纳条目。
 *
 * 为什么需要一个**独立字段**而不是复用 `tags`：主题要**唯一且稳定**（一条一个主题名），
 * 而 tags 是复数关键词、顺序还由写条目的那一方（常常是模型）随手决定。实测把 tags[0] 当主题时，
 * 库里 27 条里有 21 条落进 `dsh / dsh-memory / dsh-memory-delta` 三个几乎同义的桶 —— 归纳等于没做。
 * 所以主题**由人指定**（面板「归类」/ `mem set --topic`），模型不写它。
 *
 * ⚠️ `strict` 只在**写路径**开：长度上限是"劝人写短"的输入校验，不是数据不变量。
 * 早期版本无条件抛，于是**人手写**进 frontmatter 的一条 45 字主题会让
 * `mem topics` / `mem validate` / `recall --topic` 全部堆栈崩溃 ——
 * 读路径面对的是**已经在磁盘上的数据**，那里只该降级成一条告警（`validate` 会报）。
 *
 * @param {*} value
 * @param {{strict?: boolean}} [opts] strict=true 时超长直接抛（写入口用）
 * @returns {string|null} 清空 / 空白 → null（= 落在面板的「未归类」组）
 */
export function normalizeTopic(value, { strict = false } = {}) {
  if (value === null || value === undefined) return null;
  const t = String(value).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (strict && t.length > 40) throw new Error(`topic 太长了（${t.length} 字，最多 40）：${t.slice(0, 20)}…`);
  if (strict && RESERVED_TOPICS.includes(t)) throw new Error(`「${t}」是面板的保留名（它用这些名字表示"这一组没有值"），换一个主题名`);
  return t;
}

/** 主题名是不是过长（读路径用它出告警，不抛）。 */
export const TOPIC_MAX = 40;

/**
 * **保留主题名**：面板内部用它们当"这一组没有值"的哨兵 key，客户端那份定义在
 * `client/client.js` 的 `NO_TOPIC / NO_TAG / NO_DATE` —— 两边必须逐字符一致。
 *
 * 用 `\u0000` 前缀的理由：它**不可能出现在 frontmatter 的标量里**（YAML 不允许裸控制字符，
 * 写侧也会引号化/拒收），所以"用户真把主题起成哨兵名"这件事从根上不存在；
 * 万一真被塞进来（手改文件），这层拒绝是第二道闸。以前是字面量 `__untopic__`，
 * 那是**正常可写**的主题名 —— 库里出现同名主题就会和「未归类」并成一组，而且查不出来。
 */
export const RESERVED_TOPICS = ['\u0000untopic', '\u0000untagged', '\u0000nodate'];

/**
 * 创建一个候选条目（落在 inbox）—— CLI 的 `new` 与插件的 `memory_write` 工具共用这一份逻辑，
 * 保证"模型只能写收件箱"这条纪律只有一处实现。
 *
 * @returns {{id: string, file: string}}
 */
export function createEntry(L, { type, conclusion, reason, tags, scope, key, topic, id: explicitId, source, verifyWhen }) {
  if (!TYPES.includes(type)) throw new Error(`type 必须是 ${TYPES.join(' | ')}`);
  const text = String(conclusion ?? '').trim();
  if (!text) throw new Error('缺少结论（conclusion）');

  const k = key ? String(key).trim() : null;
  if (k && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(k)) throw new Error(`key 只允许字母/数字/._-（收到：${k}）`);

  let id;
  if (explicitId) {
    id = String(explicitId).trim();
    if (!/^[A-Za-z0-9\u4e00-\u9fa5._-]+$/.test(id)) throw new Error(`id 含非法字符：${id}`);
    if (findById(L, id).length) throw new Error(`id 已存在：${id}`);
  } else if (k && findById(L, k).length === 0) {
    // 给了语义键、又没给 id → **用 key 当 id（也就是文件名）**。
    //
    // 为什么：派生 id 是「日期 + 截断到 20 字的结论」，中文结论必然被截在词中间 ——
    // 库里真实出现过 `2026-09-17-dsh-沙箱禁止命名管道-node-用-spawnsync-捕获子进程输出会-e.md`。
    // 而 key 本来就是这条记忆的稳定语义名（`sandbox-no-pipe`），文件名用它是自解释的。
    // key 被占用时退回派生 id（不报错）—— 同一个 key 出现在不同 scope 是合法的，
    // 那时 id 必须另找名字。
    id = k;
  } else {
    const base = `${today()}-${slugify(text)}`;
    id = base;
    let n = 2;
    while (findById(L, id).length) {
      id = `${base}-${n}`;
      n += 1;
    }
  }

  const data = {
    id,
    type,
    scope: scope || loadConfig(L.root)?.scope || defaultConfig(L.root).scope,
    key: k,
    topic: normalizeTopic(topic, { strict: true }),
    tags: Array.isArray(tags) ? tags : tags ? String(tags).split(',').map((s) => s.trim()).filter(Boolean) : [],
    status: 'active',
    date: today(),
    source: source || null,
    supersedes: [],
    superseded_by: null,
    verify_when: verifyWhen || null,
  };
  const body = ['## 结论', text, '', '## 理由', String(reason || '（待补充）').trim(), ''].join('\n');
  const file = path.join(L.inbox, `${id}.md`);
  if (fs.existsSync(file)) throw new Error(`文件已存在：${file}`);
  fs.writeFileSync(file, serializeEntry({ data, body }), 'utf8');
  return { id, file };
}

function cmdNew(opts) {
  const root = resolveRoot(opts.root);
  const cfg = loadConfigOrFail(root);
  const L = ensureLayout(root);
  const conclusion = opts.conclusion || opts._.join(' ').trim();
  if (!conclusion) fail('缺少内容。用法：mem new --type fact --conclusion "结论一句话" [--reason "..."] [--tags a,b]');

  // 具体逻辑在 createEntry（CLI 与插件的 memory_write 工具共用同一份实现）
  let created;
  try {
    created = createEntry(L, {
      type: opts.type,
      conclusion,
      reason: opts.reason,
      tags: opts.tags,
      scope: opts.scope || (cfg && cfg.scope),
      key: opts.key,
      topic: opts.topic,
      id: opts.id,
      source: opts.source,
      verifyWhen: opts['verify-when'],
    });
  } catch (err) {
    fail(err.message.replace(/\n/g, '\n  '));
  }

  const { id, file } = created;
  if (opts.json) console.log(JSON.stringify({ id, file, status: 'inbox' }));
  else {
    ok(`已创建候选条目 ${c(1, id)}  →  ${dim(path.relative(root, file))}`);
    console.log(dim('  它在 inbox/ 里，不会参与注入。确认后用 `mem promote ' + id + '` 提升到事实层。'));
  }
}

function cmdList(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  let entries = readAll(L);
  if (!opts.all) entries = entries.filter((e) => e.where !== 'archive');
  if (opts.status) entries = entries.filter((e) => e.data.status === opts.status);
  if (opts.type) entries = entries.filter((e) => e.data.type === opts.type);
  if (opts.scope) entries = entries.filter((e) => e.data.scope === opts.scope);
  if (opts.tag) entries = entries.filter((e) => (e.data.tags || []).includes(opts.tag));
  if (opts.topic) entries = entries.filter((e) => String(e.data.topic || '') === String(opts.topic));
  if (opts.untopic) entries = entries.filter((e) => !e.data.topic);
  if (opts.where) entries = entries.filter((e) => e.where === opts.where);
  entries.sort((a, b) => String(b.data.date || '').localeCompare(String(a.data.date || '')) || a.id.localeCompare(b.id));

  if (opts.json) {
    console.log(JSON.stringify(entries.map((e) => ({ ...e.data, where: e.where })), null, 2));
    return;
  }
  if (!entries.length) {
    console.log(dim('（无匹配条目）'));
    return;
  }
  for (const e of entries) {
    const st = e.data.status === 'active' ? c(32, 'active') : e.data.status === 'superseded' ? c(90, 'superseded') : c(33, String(e.data.status));
    // 主题（人工归纳）跟在层/类型/日期后面 —— 一眼看出这条归在哪，以及**哪些还没归类**
    const topic = e.data.topic ? ` · ${e.data.topic}` : dim(' · 未归类');
    console.log(`${st.padEnd(20)} ${c(36, e.id)}  ${dim(`[${e.where}] ${e.data.type} ${e.data.date || ''}`)}${topic}`);
    console.log(`    ${firstLine(e.body)}`);
  }
  console.log(dim(`\n共 ${entries.length} 条`));
}

/**
 * `mem topics` —— 列出库里已有的主题与条数（含分层分布、以及还没归类的条数）。
 *
 * 为什么要有它：主题是**人**维护的（面板「归类」按钮 / `mem set --topic`），
 * 那就得能一眼看到"现在有哪些主题、各自多少条、还有多少没归类" ——
 * 否则同义主题会越写越多（"DSH 插件开发" / "插件开发" / "plugin"）。
 */
function cmdTopics(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const topics = listTopics(L);
  const all = readAll(L).filter((e) => !e.error);
  const untopic = all.filter((e) => !normalizeTopic(e.data?.topic));

  if (opts.json) {
    console.log(JSON.stringify({ total: all.length, topics, untopic: untopic.length }, null, 2));
    return;
  }
  if (!topics.length) {
    console.log(dim('（还没有主题）'));
  } else {
    for (const t of topics) {
      const where = ['facts', 'decisions', 'inbox', 'archive'].filter((w) => t.where[w]).map((w) => `${w} ${t.where[w]}`).join(' / ');
      console.log(`${String(t.count).padStart(3)} 条  ${c(1, t.topic.padEnd(20))} ${dim(where)}`);
    }
    console.log(dim(`\n共 ${topics.length} 个主题`));
  }
  if (untopic.length) {
    console.log(dim(`未归类 ${untopic.length} 条（面板里归到「未归类」组；给它一个主题：mem set <id> --topic "…"）`));
  }
}

/** `mem topic-rename <旧> <新>` —— 主题改名（库里属于该主题的条目一起改，见 `renameTopic`）。 */
function cmdTopicRename(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const [from, to] = opts._;
  if (!from || !to) fail('用法：mem topic-rename <旧主题名> <新主题名>');
  let result;
  try {
    result = renameTopic(L, from, to);
  } catch (error) {
    fail(error.message);
  }
  ok(`主题「${result.from}」→「${result.to}」（改了 ${result.changed} 条，含归档层里同名的）`);
}

function firstLine(body) {
  const lines = String(body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  return lines[0] || dim('（无正文）');
}

function cmdShow(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0] || fail('用法：mem show <id>');
  const e = requireOne(L, id);
  if (opts.json) {
    console.log(JSON.stringify({ ...e.data, where: e.where, file: e.file, body: e.body }, null, 2));
    return;
  }
  console.log(`${c(1, e.id)}   ${dim(`[${e.where}]`)}`);
  for (const k of FM_KEYS) if (k !== 'id' && e.data[k] !== null && e.data[k] !== undefined && !(Array.isArray(e.data[k]) && !e.data[k].length)) {
    console.log(`  ${k.padEnd(14)} ${Array.isArray(e.data[k]) ? e.data[k].join(', ') : e.data[k]}`);
  }
  console.log(`\n${e.body.trim()}`);
  if (e.where === 'inbox') console.log(`\n${dim(`提示：用 mem promote ${e.id} 提升到事实层`)}`);
}

/**
 * 删除文件并**回读核实**。
 *
 * ⚠️ 必须用 `unlinkSync`，**不要用 `rmSync`**：
 * 实测（2026-09-17，DSH 沙箱，Node 24）—— 当**路径中含非 ASCII 字符**时
 * （例如 `C:\Users\<非 ASCII 用户名>\...`，或中文文件名），`fs.rmSync(p, {force:true})`
 * **会静默失败且不抛任何错误**，文件仍然存在；而 `fs.unlinkSync(p)` 正常工作。
 * 对照矩阵：ASCII 路径下两者都成功；非 ASCII 路径下 rmSync 失败、unlinkSync 成功。
 *
 * 这个坑很阴：`rmSync` 的 `force` 会把错误吞掉，于是"移动"变成"复制"，
 * 条目会同时存在于 inbox/ 和 facts/ —— 所以这里再回读核实一次，绝不相信"删了就删了"。
 *
 * ⚠️ **一律抛异常，绝不 `fail()`**：本函数被面板的动作路由间接调用，而那条路由跑在
 * **DSH 宿主进程**里 —— `fail()` 是 `process.exit(1)`，等于用户点一下按钮整个应用就没了
 * （2026-09-23 审计实测：目标文件已存在 → 宿主 exit 1）。CLI 侧的调用者负责把异常翻译成一行错误。
 */
function removeFile(file) {
  if (!fs.existsSync(file)) return;
  try {
    fs.unlinkSync(file);
  } catch (err) {
    throw new Error(`删除失败：${file}\n  ${err.code || ''} ${err.message}`);
  }
  if (fs.existsSync(file)) {
    throw new Error(
      `删除后文件仍然存在：${file}\n` +
        `  可能原因：沙箱/权限拦截，或路径含非 ASCII 字符时 rmSync 静默失败（本函数已改用 unlinkSync）。`,
    );
  }
}

/**
 * 建立**双向**取代关系：旧条目 → `status=superseded` + `superseded_by=新`，
 * 新条目的 `supersedes` 里加上旧的；并把**新条目**的文件落盘（旧条目由调用方落盘 ——
 * 它通常还要被 `moveEntry` 搬进 `archive/`，共用那一份实现）。
 *
 * 为什么抽出来：`promote --supersedes`、`archive --superseded-by`、CLI `supersede`
 * 三条路都要写这份关系，**任何一条写漏一半就是悬挂引用** —— 那种状态 `validate` 会一直报
 * 「应双向一致」，而且没有任何命令能原地修好（2026-09-23 审计抓到两处：archive 那条只写了一半；
 * promote 那条会**静默改写**别人已经建立的替换链）。
 *
 * @param {object} old 旧条目（内存对象，来自 `requireOneOrThrow`）
 * @param {object} target 新条目（内存对象）
 */
function applySupersedeLink(L, old, target) {
  if (old.id === target.id) throw new Error('不能自己取代自己');
  if (old.data.superseded_by && old.data.superseded_by !== target.id) {
    throw new Error(
      `${old.id} 已经被 ${old.data.superseded_by} 取代过了（superseded_by=${old.data.superseded_by}）\n` +
        `  不静默改写替换链：先 mem restore ${old.id} 把它捞回候选层，或先处理 ${old.data.superseded_by} 之后再来。`,
    );
  }
  old.data.status = 'superseded';
  old.data.superseded_by = target.id;
  target.data.supersedes = [...new Set([...(target.data.supersedes || []), old.id])];
  fs.writeFileSync(target.file, serializeEntry(target), 'utf8');
}

/**
 * 把条目写到新位置并删源。
 *
 * ⚠️ 必须把**内存中的序列化结果**写过去，不能用 `copyFileSync` 复制磁盘原文件 ——
 * 否则调用方在内存里刚改的字段（status / superseded_by / supersedes）会全部丢失，
 * 表现为"旧条目归档后还是 active、新条目没有 supersedes"。
 * 这个 bug 是被 test/run-tests.mjs 的「双向链接一致」断言抓出来的。
 *
 * ⚠️ 同样**一律抛异常**（理由见 `removeFile`）。
 */
function moveEntry(from, to, content) {
  if (fs.existsSync(to)) throw new Error(`目标已存在：${to}`);
  fs.writeFileSync(to, content !== undefined ? content : fs.readFileSync(from, 'utf8'), 'utf8');
  if (!fs.existsSync(to)) throw new Error(`写入未生效：${to}`);
  removeFile(from);
}

/**
 * 把 inbox 里的候选提升到事实层（`facts/` 或 `decisions/`，由条目的 `type` 决定）。
 *
 * **CLI（`mem promote`）与侧边栏面板的按钮共用这一份实现** —— 面板里那个"提升"按钮
 * 如果自己再写一遍"一个 key 一个真相"的闸门，迟早会和 CLI 分叉。
 *
 * 与 CLI 版本的唯一区别：**抛异常**而不是 `process.exit`（见 `requireOneOrThrow`）。
 *
 * @param {object} L `ensureLayout` 的结果
 * @param {string} id inbox 条目的 id
 * @param {{supersedes?: string|string[]}} [opts] 显式指定被取代的旧条目
 * @returns {{id: string, target: string, superseded: string[]}}
 */
export function promoteEntry(L, id, opts = {}) {
  const e = requireOneOrThrow(L, id);
  if (e.where !== 'inbox') throw new Error(`条目不在 inbox 里（当前在 ${e.where}/），无需提升`);
  const target = DIR_OF[e.data.type];
  if (!target) throw new Error(`未知 type：${e.data.type}（只支持 ${TYPES.join(' / ')}）`);

  const raw = [].concat(opts.supersedes ?? []).filter(Boolean);

  // 「一个 key 一个真相」—— 同一 scope+key 上已有 active 条目时，必须显式说明谁取代谁。
  // 这是把"记忆腐化"挡在常驻层之外的关键闸门：不显式取代，就别想把矛盾的东西推进事实层。
  if (e.data.key) {
    const covered = new Set(raw);
    const clash = readAll(L).filter(
      (x) =>
        !x.error &&
        x.id !== e.id &&
        x.data.status === 'active' &&
        x.data.key === e.data.key &&
        x.data.scope === e.data.scope &&
        (x.where === 'facts' || x.where === 'decisions') &&
        !covered.has(x.id),
    );
    if (clash.length) {
      throw new Error(
        `同一个 key（${e.data.key}）上已经有 active 条目：${clash.map((x) => x.id).join(', ')}\n` +
          `  一个 key 只能有一个真相。显式取代：mem promote ${e.id} --supersedes ${clash[0].id}\n` +
          `  或者换一个 key —— 如果它们其实是两件事。`,
      );
    }
  }

  const superseded = [];
  for (const oldId of raw) {
    const old = requireOneOrThrow(L, oldId);
    applySupersedeLink(L, old, e);
    // 被取代 = 结论被新版本顶上（多半就是"蒸馏进了文档"）→ 归档分类自动落「已蒸馏」。
    // 「已蒸馏」是这条自动归类，**不是**人在手动归档时挑的选项（面板的归档确认只给「已废弃」「暂时不用」+ 自写）。
    old.data.category = ARCHIVE_CATEGORY_DEFAULT.superseded;
    const archived = path.join(L.archive, `${old.id}.md`);
    if (path.resolve(old.file) === path.resolve(archived)) fs.writeFileSync(archived, serializeEntry(old), 'utf8');
    else moveEntry(old.file, archived, serializeEntry(old));
    superseded.push(old.id);
  }

  moveEntry(e.file, path.join(L[target], `${e.id}.md`), serializeEntry(e));
  return { id: e.id, target, superseded };
}

/**
 * **安全改名**：`id`（frontmatter）与文件名一起改，并同步别处对它的引用。
 *
 * 为什么需要它：条目的 `id` 写在 frontmatter 里，**文件名必须与之一致**
 * （`validate` 强制）。没给 `key` 的条目会拿到 `2026-09-17-<截断的结论>.md` 这种
 * 自动生成的长名 —— 想整理就得**同时**改三处：frontmatter 的 id、文件名、
 * 以及其它条目里指向它的 `supersedes` / `superseded_by`。
 * 手改或用文件树改名只会造出 `id 与文件名不一致`。
 *
 * @returns {{from: string, to: string, file: string, refs: string[]}} refs = 被顺带改过的条目 id
 */
export function renameEntry(L, oldId, newId) {
  const to = String(newId ?? '').trim();
  if (!to) throw new Error('新 id 不能为空');
  if (!/^[A-Za-z0-9\u4e00-\u9fa5._-]+$/.test(to)) throw new Error(`新 id 含非法字符：${to}（只允许字母/数字/._-/中文）`);
  if (to === oldId) throw new Error('新旧 id 一样，什么也没做');

  const e = requireOneOrThrow(L, oldId);
  const taken = findById(L, to).filter((x) => x.id !== oldId);
  if (taken.length) throw new Error(`目标 id 已被占用：${to}（${taken[0].file}）`);

  const dest = path.join(path.dirname(e.file), `${to}.md`);
  if (path.resolve(dest) !== path.resolve(e.file) && fs.existsSync(dest)) {
    throw new Error(`目标文件已存在：${dest}`);
  }

  const from = e.id;
  e.data.id = to;
  moveEntry(e.file, dest, serializeEntry(e));

  // 引用同步：别的条目里 supersedes / superseded_by 指向旧 id 的，一起改掉
  const refs = [];
  for (const other of readAll(L)) {
    if (other.error || other.id === from) continue;
    let touched = false;
    if (Array.isArray(other.data.supersedes) && other.data.supersedes.includes(from)) {
      other.data.supersedes = [...new Set(other.data.supersedes.map((x) => (x === from ? to : x)))];
      touched = true;
    }
    if (other.data.superseded_by === from) {
      other.data.superseded_by = to;
      touched = true;
    }
    if (touched) {
      fs.writeFileSync(other.file, serializeEntry(other), 'utf8');
      refs.push(other.id);
    }
  }

  writeIndex(L);
  return { from, to, file: dest, refs };
}

/**
 * **归类**：给条目指定 / 清除 `topic`（面板按它把条目归纳到一起）。
 *
 * 为什么是"人指定的字段"而不是自动聚类：归纳的判据在用户脑子里（"这几条都是 DSH 插件开发的"），
 * 面板只负责**照他给的归纳摆**（用户 2026-09-22 的原话：记忆归纳主要靠人，太乱会影响体验）。
 *
 * 三个层都能归类（候选 / 常驻 / 归档）—— 归档层正是最需要归纳的那一层（实测 27 条里 21 条在归档）。
 * **不改 status、不搬文件**：它只是给这条加一个显示用的标签。
 *
 * 与 `mem set --topic` 共用同一套归一化（`normalizeTopic`），面板按钮与 CLI 不会分叉。
 *
 * @param {string|null} topic 空串 / null = 清除（回到「未归类」）
 * @param {{index?: boolean}} [opts] `index:false` 时**不重建 index.md**（批量调用方自己收尾重建一次，省 N 次全库扫描）
 * @returns {{id: string, topic: string|null, file: string}}
 */
export function setTopicEntry(L, id, topic, { index = true } = {}) {
  const e = requireOneOrThrow(L, id);
  const next = normalizeTopic(topic, { strict: true });
  e.data.topic = next;
  fs.writeFileSync(e.file, serializeEntry(e), 'utf8');
  // index.md 是**派生视图**，而且现在也带主题 —— 不重建的话，改完主题它显示的还是旧名字
  // （validate 只查"active 条目的 id 在不在"，查不出主题漂移）。
  if (index) writeIndex(L);
  return { id: e.id, topic: next, file: e.file };
}

/**
 * 列出库里已有的主题（面板的「归类」输入用它做候选，避免同义主题越写越多）。
 *
 * @returns {Array<{topic: string, count: number, where: Record<string, number>}>} 按条数降序
 */
export function listTopics(L) {
  const map = new Map();
  for (const e of readAll(L)) {
    if (e.error) continue;
    const t = normalizeTopic(e.data?.topic);
    if (!t) continue;
    if (!map.has(t)) map.set(t, { topic: t, count: 0, where: {} });
    const row = map.get(t);
    row.count += 1;
    row.where[e.where] = (row.where[e.where] ?? 0) + 1;
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
}

/**
 * **主题改名**：把库里所有属于 `from` 这个主题的条目一起改成 `to`。
 *
 * 为什么需要它：主题名是**人**起的（面板「归类」/ `mem set --topic`），起完想改很正常
 * （"DSH 插件开发" → "插件开发"）。如果没有这个操作，用户只能一条条重设 ——
 * 而且中途漏掉一条就会分裂成两个近义主题（正是要避免的事）。
 *
 * 改名是**全局**的（不分层）：`已在用` 与 `已归档` 里同名的主题一起改，
 * 否则"一个主题"会按层裂成两份。
 *
 * @returns {{from: string, to: string, changed: number}}
 */
export function renameTopic(L, from, to) {
  // 新名字是"要写进库里的" → 严格校验；旧名字来自既有数据 → 只做归一化（不抛）
  const src = normalizeTopic(from);
  const dst = normalizeTopic(to, { strict: true });
  if (!src) throw new Error('旧主题名不能为空');
  if (!dst) throw new Error('新主题名不能为空（清除某条的主题请用 mem set <id> --topic ""）');
  if (src === dst) throw new Error('新旧主题名一样，什么也没做');
  const hit = readAll(L).filter((e) => !e.error && normalizeTopic(e.data?.topic) === src);
  if (!hit.length) {
    const known = listTopics(L).map((t) => t.topic);
    throw new Error(`找不到主题「${src}」${known.length ? `（现有：${known.join('、')}）` : '（库里还没有任何主题）'}`);
  }
  let changed = 0;
  for (const e of hit) {
    setTopicEntry(L, e.id, dst, { index: false });
    changed += 1;
  }
  writeIndex(L); // 逐条重建会白扫 N 遍全库，这里收尾一次
  return { from: src, to: dst, changed };
}

/**
 * **批量动作**：把同一件事施加到一批条目上（面板里"勾选若干条 → 批量操作"就走这里）。
 *
 * 两条纪律：
 *   1. **逐个复用单条实现**（promoteEntry / demoteEntry / archiveEntry / restoreEntry /
 *      removeEntry / setTopicEntry）—— 批量不是第二套逻辑，闸门（一个 key 一个真相、只删候选…）
 *      必须一模一样。
 *   2. **部分失败必须如实返回**，绝不静默跳过：批量提升时撞上"同 key 已有 active"的那几条会失败，
 *      调用方要能把失败原因原样显示给人（"点了没反应"是最难查的体验）。
 *
 * @param {string[]} ids
 * @param {'promote'|'demote'|'archive'|'restore'|'remove'|'topic'} action
 * @param {{topic?: string, status?: string, category?: string}} [opts]
 *   `topic` 给 `topic` 用；`category` 给 `archive` 用（归档到哪一类，等于单条 `mem archive --category`）。
 * @returns {{action: string, total: number, succeeded: string[], failed: Array<{id: string, error: string}>}}
 */
export function applyBatch(L, ids, action, opts = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x).trim()).filter(Boolean))];
  const succeeded = [];
  const failed = [];
  for (const id of list) {
    try {
      if (action === 'promote') promoteEntry(L, id, { supersedes: opts.supersedes });
      else if (action === 'demote') demoteEntry(L, id);
      else if (action === 'archive') archiveEntry(L, id, { status: opts.status, category: opts.category });
      else if (action === 'restore') restoreEntry(L, id);
      else if (action === 'remove') removeEntry(L, id);
      else if (action === 'topic') setTopicEntry(L, id, opts.topic, { index: false });
      else throw new Error(`不支持批量执行：${action}（只支持 promote / demote / archive / restore / remove / topic）`);
      succeeded.push(id);
    } catch (error) {
      failed.push({ id, error: error?.message ?? String(error) });
    }
  }
  // index 重建失败**不该**把"已经改成功的条目"变成整体失败 —— 单独接住，作为 warning 交给调用方显示。
  let indexWarning;
  try {
    writeIndex(L);
  } catch (error) {
    indexWarning = `index.md 重建失败：${error?.message ?? error}（条目本身已写入）`;
  }
  return { action, total: list.length, succeeded, failed, ...(indexWarning ? { indexWarning } : {}) };
}

/**
 * **撤回**：把已确认的条目从常驻层退回 `inbox/`（候选层）。
 *
 * 和"取代"（`supersede` → 进 `archive/`）是**两件事**，别混：
 *   · 取代 = 这条**错了/过时了**，有新真相顶上来 → 归档
 *   · 撤回 = 这条**我还不能确定**（或先不想让它每轮发给模型）→ 回候选层，等以后再说
 * 所以撤回**不改 `status`**（还是 active），只换一层放 —— 再 `promote` 一次就回去了。
 *
 * 只接受常驻层（`facts/` `decisions/`）的 active 条目。归档层的"复活"是另一件事
 * （要同时理清 `status` 与 `superseded_by`），不在这个操作里顺手做。
 *
 * @returns {{id: string, from: string, to: 'inbox'}}
 */
export function demoteEntry(L, id) {
  const e = requireOneOrThrow(L, id);
  if (e.where === 'inbox') throw new Error(`条目已经在 inbox/ 里了（${e.id}），不用撤回`);
  if (e.where !== 'facts' && e.where !== 'decisions') {
    throw new Error(`只能撤回常驻条目（facts/ decisions）；这条在 ${e.where}/。归档里的想复活，先手动理清 status 与 superseded_by`);
  }
  if (e.data.status !== 'active') {
    throw new Error(`只有 active 条目需要撤回（这条是 ${e.data.status}）—— 已失效的走 archive/`);
  }
  const dest = path.join(L.inbox, `${e.id}.md`);
  if (fs.existsSync(dest)) throw new Error(`inbox/ 里已经有同名文件：${dest}`);
  moveEntry(e.file, dest, serializeEntry(e));
  return { id: e.id, from: e.where, to: 'inbox' };
}

/**
 * **删除候选** —— 只允许删 `inbox/` 里的条目。
 *
 * 为什么只允许删候选：常驻条目一旦被注入过、被别的条目引用过，直接删就是**静默消失**；
 * 它的正确出路是**撤回**（回候选）或**取代/标过期**（进 archive）。候选还没被确认过，
 * 删掉只是"这条不算数"，没有历史包袱。
 *
 * 用 `unlinkSync` 而不是 `rmSync`：非 ASCII 路径下 `rmSync` 会静默失败（记忆库的 node-rm-nonascii）。
 *
 * @returns {{id: string, file: string}}
 */
export function removeEntry(L, id) {
  const e = requireOneOrThrow(L, id);
  if (e.where !== 'inbox') {
    throw new Error(`只能删除 inbox/ 里的候选（这条在 ${e.where}/）。常驻条目的出路是"撤回"或"标记失效/取代"，不是直接删`);
  }
  const file = e.file;
  fs.unlinkSync(file);
  return { id: e.id, file };
}

/**
 * **手动归档**：这条不再适用了，但**没有新版本顶上来**（区别于"取代"）。
 *
 * 为什么必须有它：`mem set --status expired` 只改 frontmatter、**不搬文件**，于是条目
 * 不参与注入（对）却还留在 `facts/` —— 结果**既不在「已在用」（只列 active）也不算进「已归档」
 * （数的是 archive/ 里的文件）→ 从界面上彻底消失**。归档就是要把它搬到该去的地方。
 *
 * 语义分工（三个"退场"别混）：
 *   · `demote`    先不当真 → 回候选（还能再 promote 回来）
 *   · `archive`   不再适用、没有替代 → `archive/`（`status: expired`）
 *   · `supersede` 被新真相取代 → `archive/`（`status: superseded` + 双向链接）
 *
 * @param {{status?: 'expired'|'superseded', supersededBy?: string|null}} [opts]
 * @returns {{id: string, from: string, status: string, file: string}}
 */
export function archiveEntry(L, id, opts = {}) {
  const e = requireOneOrThrow(L, id);
  if (e.where === 'archive') throw new Error(`条目已经在 archive/ 里了（${e.id}）`);
  if (e.where === 'inbox') {
    throw new Error('候选不用归档 —— 它本来就还没生效（想丢掉用 mem rm，想留下用 mem promote）');
  }
  const status = opts.status ?? 'expired';
  if (status !== 'expired' && status !== 'superseded') {
    throw new Error(`归档状态只能是 expired 或 superseded（收到 ${status}）`);
  }
  // 归档分类（面板「已归档」下的第一层）：没给就按 status 推默认；给了就用人的（严格校验长度）。
  const category = normalizeCategory(opts.category, { strict: true }) || ARCHIVE_CATEGORY_DEFAULT[status] || ARCHIVE_CATEGORY_OTHER;
  // ⚠️ 给了 `--superseded-by` 就必须**双向**写链接（以前只写自己那一半）：
  // 否则 validate 会一直报「superseded_by=X，但对方没有 supersedes 这条」，而这是**用户按 help 敲的**
  // 正式用法（审计 2026-09-23：那条坏状态曾经连 --fix 都修不好）。
  if (opts.supersededBy) {
    const target = requireOneOrThrow(L, String(opts.supersededBy));
    applySupersedeLink(L, e, target); // 会把 e 标成 superseded + 给对方补 supersedes + 落盘对方
    e.data.category = category;
    fs.writeFileSync(e.file, serializeEntry(e), 'utf8'); // applySupersedeLink 已落过一次盘，这里补上分类
  } else {
    e.data.status = status;
    e.data.category = category;
  }
  const dest = path.join(L.archive, `${e.id}.md`);
  moveEntry(e.file, dest, serializeEntry(e));
  writeIndex(L);
  return { id: e.id, from: e.where, status: e.data.status, category: e.data.category, file: dest };
}

/**
 * **改归档分类**（面板上「已归档 → 已蒸馏/已废弃/暂时不用」那一层）。
 *
 * 只允许改**已经在归档里**的条目：分类是"为什么退场"的记录，常驻条目还没有这个问题
 * （它们要退场时才会被问）。这样也避免它变成第二个 topic 字段。
 */
export function setArchiveCategory(L, id, category) {
  const e = requireOneOrThrow(L, id);
  if (e.where !== 'archive') throw new Error(`只有归档里的条目有"归档分类"（这条在 ${e.where}/）`);
  const next = normalizeCategory(category, { strict: true });
  if (!next) throw new Error('归档分类不能为空（想按退场原因自动分就把它清掉）');
  e.data.category = next;
  fs.writeFileSync(e.file, serializeEntry(e), 'utf8');
  return { id: e.id, category: next, file: e.file };
}

/**
 * **取回**：把归档里的条目捞回候选层（`archive/` → `inbox/`），status 复位为 active。
 *
 * 归档不是终点 —— 用户可能归档错了、或者情况又变了。取回**不改文件名、不改 id**，
 * 只是换层并清掉 `superseded_by`（它已经不是"被取代"的状态了）。
 * 放回**候选层**而不是直接回常驻：取回之后还要人再确认一次，才不会绕过"人确认"这道闸。
 *
 * ⚠️ 取回是**取代的反向操作**，所以必须**双向**清干净：除了把自己的 `superseded_by` 置空，
 * 还要把这条从**对方**的 `supersedes` 里去掉。
 * 真机上踩到（2026-09-22，用户库里真实出现）：只置空自己那一半，对方那条的 `supersedes`
 * 就一直挂着它 → `validate` 报「supersedes X，但对方的 superseded_by=null（应双向一致）」，
 * 而且**没有任何命令能修好这个悬挂引用**（promote/supersede/archive/restore 都不碰它）。
 * 这和 `renameEntry` 同步引用是同一类纪律：**改关系就要两边一起改**。
 *
 * @returns {{id: string, from: 'archive', to: 'inbox', wasSupersededBy: string|null, refs: string[]}}
 *   `refs` = 被顺带清掉引用的条目 id（它们不再声称取代这一条）
 */
export function restoreEntry(L, id) {
  const e = requireOneOrThrow(L, id);
  if (e.where !== 'archive') throw new Error(`只有归档里的条目需要取回（这条在 ${e.where}/）`);
  const dest = path.join(L.inbox, `${e.id}.md`);
  if (fs.existsSync(dest)) throw new Error(`inbox/ 里已经有同名文件：${dest}`);
  const wasSupersededBy = e.data.superseded_by ?? null;
  e.data.status = 'active';
  e.data.superseded_by = null;
  /**
   * ⚠️ `category` 是**归档层专属**的元数据（"它为什么退场"），取回之后这条已经**没有退场**了，
   * 必须一起清掉 —— 否则常驻条目身上挂着一个"退场理由"，等于把第二批 topic 又造了一遍
   * （用户 2026-09-29 在两条取回回来的 playbook 条目上看到 `category: 暂时不用`）。
   *
   * 用 `delete` 而不是置 null：`renderFrontmatter` 对 null 会写出 `category: null`，
   * 那是"这里曾经有过值"的残留，人读 frontmatter 时最容易误判成"它还是暂时不用"。
   */
  delete e.data.category;
  moveEntry(e.file, dest, serializeEntry(e));

  // 反向清理悬挂引用（见上面的注释）
  const refs = [];
  for (const other of readAll(L)) {
    if (other.error || other.id === e.id) continue;
    if (Array.isArray(other.data.supersedes) && other.data.supersedes.includes(e.id)) {
      other.data.supersedes = other.data.supersedes.filter((x) => x !== e.id);
      fs.writeFileSync(other.file, serializeEntry(other), 'utf8');
      refs.push(other.id);
    }
  }

  writeIndex(L);
  return { id: e.id, from: 'archive', to: 'inbox', wasSupersededBy, refs };
}

function cmdPromote(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0] || fail('用法：mem promote <id> [--supersedes <旧id>]');
  let result;
  try {
    result = promoteEntry(L, id, { supersedes: opts.supersedes });
  } catch (error) {
    // CLI 的契约是"出错打印一行并退出 1"；共用实现抛异常，这里翻译回来。
    fail(error.message);
  }
  ok(`已提升 ${c(1, result.id)} → ${result.target}/`);
  if (result.superseded.length) ok(`并标记 ${result.superseded.join(', ')} 为 superseded 并归档`);
}

/** `mem rename <旧id> <新id>` —— 见 `renameEntry` 的说明（这是"整理文件名"的正确姿势）。 */
function cmdRename(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const [oldId, newId] = opts._;
  if (!oldId || !newId) fail('用法：mem rename <旧id> <新id>');
  let result;
  try {
    result = renameEntry(L, oldId, newId);
  } catch (error) {
    fail(error.message);
  }
  ok(`${c(1, result.from)} → ${c(1, result.to)}（${path.basename(result.file)}）`);
  if (result.refs.length) ok(`顺带更新了引用：${result.refs.join(', ')}`);
}

/** `mem archive <id>` —— 手动归档：不再适用、没有替代（见 `archiveEntry`）。 */
function cmdArchive(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0];
  if (!id) fail('用法：mem archive <id> [--superseded-by <新id>] [--category "已废弃"]\n  这条不再适用、又没有新版本顶上来时用；被新真相取代请用 mem supersede <旧> <新>\n  --category = 面板「已归档」下的第一层分类（不给就按退场方式推默认；\n  默认三个是 已蒸馏 / 已废弃 / 暂时不用 —— 「暂时不用」= 这个工作区暂时用不上、但可能再启用）');
  let result;
  try {
    result = archiveEntry(L, id, { supersededBy: opts['superseded-by'], category: opts.category });
  } catch (error) {
    fail(error.message);
  }
  ok(`已归档 ${c(1, result.id)}：${result.from}/ → archive/（status=${result.status}，分类「${result.category}」）`);
  console.log(dim('  它不再参与注入，但仍能被 mem recall / 面板搜索搜到；想捞回来：mem restore ' + result.id));
}

/** `mem restore <id>` —— 从归档取回候选层（见 `restoreEntry`）。 */
function cmdRestore(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0];
  if (!id) fail('用法：mem restore <id>（把 archive/ 里的条目捞回 inbox/）');
  let result;
  try {
    result = restoreEntry(L, id);
  } catch (error) {
    fail(error.message);
  }
  ok(`已取回 ${c(1, result.id)}：archive/ → inbox/（status 复位为 active，等你再确认）`);
  if (result.refs && result.refs.length) ok(`并清掉了悬挂引用：${result.refs.map((r) => `${r}.supersedes`).join(', ')}（它们不再声称取代这一条）`);
  console.log(dim('  想让它重新生效：mem promote ' + result.id));
}

/** `mem demote <id>` —— 撤回：常驻 → 候选（见 `demoteEntry`）。 */
function cmdDemote(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0];
  if (!id) fail('用法：mem demote <id>');
  let result;
  try {
    result = demoteEntry(L, id);
  } catch (error) {
    fail(error.message);
  }
  ok(`已撤回 ${c(1, result.id)}：${result.from}/ → inbox/（不再是 active 常驻，不会再注入）`);
  console.log(dim('  想再放回去：mem promote ' + result.id));
}

/** `mem rm <id>` —— 删除**候选**（只允许 inbox；见 `removeEntry`）。 */
function cmdRemove(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0];
  if (!id) fail('用法：mem rm <id>（只允许删 inbox/ 里的候选）');
  let result;
  try {
    result = removeEntry(L, id);
  } catch (error) {
    fail(error.message);
  }
  ok(`已删除候选 ${c(1, result.id)}（${path.basename(result.file)}）`);
}

function cmdSupersede(opts) {
  const root = resolveRoot(opts.root);
  ensureLayout(root, { create: false });
  const [oldId, newId] = opts._;
  if (!oldId || !newId) fail('用法：mem supersede <旧id> <新id> [--category "已蒸馏"]');
  cmdPromoteInternal(root, newId, oldId, { category: opts.category });
}

function cmdPromoteInternal(root, newId, oldId, opts = {}) {
  const L = ensureLayout(root, { create: false });
  const e = requireOne(L, newId);
  const old = requireOne(L, oldId);
  // 与 promote --supersedes / archive --superseded-by 共用同一份双向链接与闸门
  try {
    applySupersedeLink(L, old, e);
  } catch (error) {
    fail(error.message);
  }
  // 归档分类：被取代的默认归「已蒸馏」（结论被新版本顶上）；`--category` 可覆盖
  old.data.category = normalizeCategory(opts.category, { strict: true }) || ARCHIVE_CATEGORY_DEFAULT.superseded;
  const archived = path.join(L.archive, `${old.id}.md`);
  if (path.resolve(old.file) === path.resolve(archived)) fs.writeFileSync(archived, serializeEntry(old), 'utf8');
  else moveEntry(old.file, archived, serializeEntry(old));
  ok(`${oldId} → superseded by ${newId}（已归档，分类「${old.data.category}」）`);
}

/**
 * 替换正文里的某个 `## 标题` 小节；不存在就追加。
 *
 * ⚠️ 替换串末尾要有**两个**换行：`[\s\S]*?` 会把小节内容连同它与下一个 `##` 之间的那个换行一起吃掉，
 * 只补一个 `\n` 的话**小节之间的空行就被越改越少**（审计实测：`set --conclusion` 之后
 * `## 结论` 与 `## 理由` 挤在一起）。末尾多出来的空行由 `serializeEntry` 收尾时统一处理。
 */
function replaceSection(body, title, text) {
  const re = new RegExp(`(##\\s*${title}\\r?\\n)([\\s\\S]*?)(?=\\r?\\n##\\s|$)`);
  if (re.test(body)) return body.replace(re, `$1${text.trim()}\n`);
  return `${body.replace(/\s*$/, '')}\n\n## ${title}\n${text.trim()}\n`;
}

/**
 * 改已有条目。为什么必须有：条目建好之后总要能修正 —— 补一个 key、
 * 改措辞、调整 scope、标 expired。没有它就只能手改文件，frontmatter 的
 * 一致性就守不住了（而这正是这个工具存在的意义）。
 */
function cmdSet(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const id = opts._[0];
  if (!id) {
    fail(
      '用法：mem set <id> [--key k] [--tags a,b] [--topic "主题"] [--scope s] [--status active]\n' +
        '       [--verify-when "…"] [--conclusion "…"] [--reason "…"]\n' +
        '  给 key 传空字符串可清除：--key ""\n' +
        '  · --status 只接受 active（把历史遗留的坏状态复活）。\n' +
        '    退场请用 mem archive <id>（不再适用）或 mem supersede <旧> <新>（被取代）——\n' +
        '    只改 status 不搬文件会让条目从面板上彻底消失。',
    );
  }
  const e = requireOne(L, id);
  const changed = [];
  /** `--topic` 的值先算出来，**写入收尾时统一走 `setTopicEntry`**（见文件末尾的说明）。 */
  let topicNext;

  if (opts.key !== undefined) {
    const k = opts.key === true ? '' : String(opts.key).trim();
    if (k && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(k)) fail(`--key 只允许字母/数字/._-（收到：${k}）`);
    e.data.key = k || null;
    changed.push('key');
  }
  if (opts.tags !== undefined) {
    e.data.tags = opts.tags === true ? [] : String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean);
    changed.push('tags');
  }
  if (opts.topic !== undefined) {
    // 与面板的「归类」按钮共用 normalizeTopic：`--topic ""` 清除（回到「未归类」）
    try {
      topicNext = normalizeTopic(opts.topic === true ? '' : opts.topic, { strict: true });
    } catch (error) {
      fail(error.message);
    }
    changed.push('topic');
  }
  if (opts.category !== undefined) {
    // 归档分类（面板「已归档 → 已蒸馏/已废弃/暂时不用」那一层）。只允许给**归档里**的条目设 ——
    // 见 setArchiveCategory 的注释：常驻条目还没退场，不该有"为什么退场"的分类。
    if (e.where !== 'archive') fail(`--category 只对归档里的条目有意义（${id} 在 ${e.where}/）—— 退场时才会问"为什么退场"`);
    try {
      e.data.category = normalizeCategory(opts.category === true ? '' : opts.category, { strict: true });
      if (!e.data.category) fail('--category 不能为空（想按退场方式自动分就把它清掉：--category "" 目前不支持，请用 mem set --category "已废弃"）');
    } catch (error) {
      fail(error.message);
    }
    changed.push('category');
  }
  if (opts.scope) {
    e.data.scope = String(opts.scope);
    changed.push('scope');
  }
  if (opts['verify-when'] !== undefined) {
    e.data.verify_when = opts['verify-when'] === true ? null : String(opts['verify-when']);
    changed.push('verify_when');
  }
  if (opts.status) {
    if (!STATUSES.includes(opts.status)) fail(`--status 必须是 ${STATUSES.join(' | ')}`);
    // ⚠️ 只允许改成 active（= 给历史遗留的坏状态"复活"）。
    // `--status expired|superseded` 只改 frontmatter、**不搬文件**，于是条目
    // 不参与注入（对）却还留在 facts/：面板「已在用」只列 active、「已归档」按 archive/ 数文件
    // → 它**哪一层都看不到**，`restore` 也救不了（那要求它在 archive/），validate 以前也不报。
    // 这不是"少一条"的问题，是用户从界面上彻底失去它。正确的出口是两个已有命令。
    if (opts.status === 'expired') {
      fail(`不要用 mem set 标过期：它只改字段、不搬文件，条目会从界面上彻底消失。\n  请用 mem archive ${id}（搬进 archive/ + status=expired + 重建 index）`);
    }
    if (opts.status === 'superseded') {
      fail(`不要用 mem set 标取代：它只改字段、不建双向链接。\n  请用 mem supersede <旧id> <新id>（会标 superseded、写双向链接、搬进 archive/）`);
    }
    e.data.status = String(opts.status);
    changed.push('status');
  }
  if (opts.conclusion) {
    e.body = replaceSection(e.body, '结论', String(opts.conclusion));
    changed.push('结论');
  }
  if (opts.reason) {
    e.body = replaceSection(e.body, '理由', String(opts.reason));
    changed.push('理由');
  }
  if (!changed.length) fail('没有任何改动。跑 mem set 看用法。');

  fs.writeFileSync(e.file, serializeEntry(e), 'utf8');
  // ⚠️ `--topic` 必须**走 setTopicEntry**（而不是在这里再写一遍 frontmatter）：
  // index.md 是派生视图、而且现在也带主题 —— 不重建的话，改完主题界面显示的是新名字、
  // index.md 里还是旧名字，而 `validate` 查不出来（它只查"active 条目的 id 在不在索引里"）。
  // 复用同一个函数还保证"面板归类"与"CLI 归类"不会有第二条写入路径（历史上分叉过一次）。
  if (topicNext !== undefined) setTopicEntry(L, id, topicNext);
  ok(`已更新 ${c(1, id)}（${e.where}/）：${changed.join('、')}`);
  if (changed.includes('结论') || changed.includes('key')) {
    console.log(dim('  提示：内容变了，注入给模型的 hash 也会变（这正是差分注入的依据）。'));
  }
}

function cmdJournal(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const sub = opts._[0];
  if (sub !== 'add') fail('用法：mem journal add "内容"');
  const text = opts._.slice(1).join(' ').trim();
  if (!text) fail('缺少内容。用法：mem journal add "内容"');
  const bullet = `- ${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${text}`;
  let body = fs.existsSync(L.journal) ? fs.readFileSync(L.journal, 'utf8') : '# 记忆流水（journal）\n\n## 流水\n\n';
  body = body.includes('<!-- memory:append -->')
    ? body.replace('<!-- memory:append -->', `${bullet}\n<!-- memory:append -->`)
    : `${body.replace(/\s*$/, '')}\n${bullet}\n`;
  fs.writeFileSync(L.journal, body, 'utf8');
  ok(`已追加到 ${path.relative(root, L.journal)}（${Buffer.byteLength(body, 'utf8')} 字节，不注入）`);
}

function writeIndex(L) {
  const entries = readAll(L);
  const lines = [
    '# 记忆索引（自动生成，勿手改）',
    '',
    `由 \`mem index\` 生成，最后更新：${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    '',
    `共 ${entries.length} 条｜active ${entries.filter((e) => e.data.status === 'active').length}` +
      `｜inbox ${entries.filter((e) => e.where === 'inbox').length}` +
      `｜superseded ${entries.filter((e) => e.data.status === 'superseded').length}`,
    '',
  ];
  for (const [title, where, filter] of [
    ['事实（当前真相）', 'facts', (e) => e.data.status === 'active'],
    ['决策', 'decisions', (e) => e.data.status === 'active'],
    ['候选（收件箱，未注入）', 'inbox', () => true],
  ]) {
    const list = entries.filter((e) => e.where === where && filter(e));
    lines.push(`## ${title}`, '');
    // 注意：这里生成的是**文件内容**，不能带 ANSI 颜色转义
    if (!list.length) lines.push('（空）', '');
    for (const e of list.sort((a, b) => a.id.localeCompare(b.id))) {
      // 读边界（coerceField）已经保证是数组；这里再兜一次是因为 index.md 会被人手改过的库反复重建
      const tagList = Array.isArray(e.data.tags) ? e.data.tags : e.data.tags ? [e.data.tags] : [];
      const tags = tagList.length ? `  #${tagList.join(' #')}` : '';
      const key = e.data.key ? `  [key: ${e.data.key}]` : '';
      const topic = e.data.topic ? `  「${e.data.topic}」` : '';
      lines.push(`- \`${e.id}\` — ${firstLine(e.body)}${key}${topic}${tags}`);
    }
    lines.push('');
  }
  fs.writeFileSync(L.index, `${lines.join('\n')}\n`, 'utf8');
  return entries.length;
}

function cmdIndex(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const n = writeIndex(L);
  ok(`已生成 ${path.relative(root, L.index)}（${n} 条）`);
}

/** 当前参与注入的条目：事实层 + 决策层里的 active。 */
function activeEntries(L) {
  return readAll(L)
    .filter((e) => !e.error && (e.where === 'facts' || e.where === 'decisions') && e.data.status === 'active')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 条目指纹 —— **差分注入的基础**。
 * 插件每轮记住上次注入的各条 hash，下次只推 hash 变了的条目，而不是整篇重灌。
 * （这正是上游 dsh-agent-instructions 缺的能力：文件一变就整篇重注入。）
 */
function entryHash(e) {
  return createHash('sha1')
    .update([e.id, e.data.type, e.data.key || '', e.data.scope || '', firstLine(e.body)].join('\u0000'))
    .digest('hex')
    .slice(0, 12);
}

/**
 * 渲染「应该注入的内容」。
 *
 * **和插件共用同一套渲染**（`src/planner.mjs` 的 `renderBaseline`）—— 否则
 * `mem inject` 显示的文本、以及 validate 算出来的字节数，都会和真正注入的内容不一致
 * （历史教训：这里曾自己拼一份、还往每行塞 `<!-- id -->`，白占 40% 预算）。
 */
function renderInject(L) {
  return renderBaseline(
    activeEntries(L).map((e) => ({
      id: e.id,
      type: e.data.type,
      key: e.data.key || null,
      hash: entryHash(e),
      line: firstLine(e.body),
    })),
  );
}

/** 差分注入用的结构化载荷：每条带 hash，插件据此只推变化块。 */
function injectPayload(L, budget) {
  const entries = activeEntries(L).map((e) => ({
    id: e.id,
    type: e.data.type,
    scope: e.data.scope,
    key: e.data.key || null,
    // 主题（人指定的归纳）：**只进载荷、不进注入正文** —— 它是给人看的分组标签，
    // 每轮发给模型只是白花字节；也**不参与 hash**（entryHash 只看 id/type/key/scope/结论首行），
    // 所以改主题不会触发一次差分注入。
    topic: e.data.topic || null,
    tags: e.data.tags || [],
    status: e.data.status,
    where: e.where,
    // 条目文件（绝对路径）。给侧边栏面板"点一下直接打开这条记忆"用 ——
    // 不参与 hash/差分（那是 id + type + key + scope + 结论首行算的）。
    file: e.file,
    hash: entryHash(e),
    line: firstLine(e.body),
    // 下面两个字段是给"到期提醒"用的（src/due.mjs）：日期作相对写法的基准、
    // verify_when 判断是否到复核期。只增不改 —— 差分只认 id + hash。
    date: e.data.date,
    verifyWhen: e.data.verify_when ?? null,
  }));
  const text = renderInject(L);
  const bytes = Buffer.byteLength(text, 'utf8');
  return { version: 1, bytes, budget, overBudget: bytes > budget, entries, text };
}

function cmdInject(opts) {
  const root = resolveRoot(opts.root);
  const cfg = loadConfigOrFail(root) || defaultConfig(root);
  const L = ensureLayout(root, { create: false });
  const budget = resolveBudget(opts.budget, cfg.injectBudget);
  const payload = injectPayload(L, budget);

  if (opts.json) {
    console.log(JSON.stringify(payload, null, opts.pretty ? 2 : 0));
  } else {
    console.log(payload.text || dim('（没有 active 条目）'));
    console.log('');
    const head = `${payload.bytes} / ${payload.budget} 字节`;
    if (payload.overBudget) {
      // 说清"什么超了 / 为什么有上限 / 怎么办" —— 只丢一句"超出预算"使用者会一脸懵
      bad(`${head} —— 超出预算 ${payload.bytes - payload.budget} 字节（${payload.entries.length} 条常驻）`);
      console.log(dim('  为什么有上限：这段内容**每一轮会话都会发给模型**，是持续成本（大约 1000 字节 ≈ 300~400 tokens/轮）。'));
      console.log(dim('  超了会怎样：不会丢条目（注入不截断），但每轮都多花这些 token，validate 也会报问题。'));
      console.log(dim('  怎么办：① 不再需要的条目 mem archive <id> / mem demote <id>'));
      console.log(dim('          ② 把条目的**结论首行**写短（注入只取首行 + key，正文写多长都不花预算）'));
      console.log(dim('          ③ 确实每条都要：调大预算 —— 改记忆库 memory.config.json 的 injectBudget（插件配置里显式写 maxBytes 也行）'));
      process.exitCode = 1; // 供 CI / 插件调用判断：超预算就是失败，不能只看输出文字
    } else {
      ok(`${head} —— 在预算内（${payload.entries.length} 条，已带 hash 供差分注入）`);
    }
  }
}

/* --------------------------------------------------------------- stats */

/**
 * 记忆库体检：一条命令说清「占多少预算、东西都堆在哪、有哪些该退场」。
 *
 * 只读，不改库；`--json` 给脚本用。字节口径与注入完全同源（同一个 injectPayload），
 * 所以这里报的 4906/5000 就是模型每轮真实看到的那段。
 *
 * @param {string} root 记忆库根
 * @param {{budget?: number}} [opts]
 */
export function computeStats(root, { budget } = {}) {
  const cfg = loadConfig(root);
  const L = ensureLayout(root, { create: false });
  const cap = resolveBudget(budget, cfg?.injectBudget);
  const payload = injectPayload(L, cap);
  const allEntries = injectPayload(L, Number.MAX_SAFE_INTEGER).entries;
  const rows = readAll(L);

  const where = { facts: 0, decisions: 0, inbox: 0, archive: 0, journal: 0, other: 0 };
  const status = {};
  const topics = new Map();
  for (const e of rows) {
    if (e.error) continue;
    const bucket = Object.hasOwn(where, e.where) ? e.where : 'other';
    where[bucket] += 1;
    const st = String(e.data?.status || 'unknown');
    status[st] = (status[st] || 0) + 1;
    if (e.where === 'facts' || e.where === 'decisions') {
      const topic = String(e.data?.topic || '').trim() || '（未归主题）';
      topics.set(topic, (topics.get(topic) || 0) + 1);
    }
  }

  const due = collectDue(dueInput(L), today(), { within: 0 });
  const suggestions = suggestArchives({ entries: allEntries, bytes: payload.bytes, budget: cap });
  const topicRows = [...topics.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'zh'))
    .map(([topic, count]) => ({ topic, count }));

  return {
    root,
    bytes: payload.bytes,
    budget: cap,
    over: payload.overBudget,
    overBy: Math.max(0, payload.bytes - cap),
    active: payload.entries.length,
    where,
    status,
    topics: topicRows,
    due: due.length,
    overdue: due.filter((d) => Number(d.overdueDays) > 0).length,
    candidates: {
      count: suggestions.suggestions.length,
      checked: suggestions.suggestions.filter((s) => s.checked).length,
      high: suggestions.totals.high,
      savedBytes: suggestions.totals.savedBytes,
    },
  };
}

function cmdStats(opts) {
  const root = resolveRoot(opts.root);
  if (!fs.existsSync(root)) {
    bad(`记忆库不存在：${root}（先 mem init）`);
    process.exitCode = 1;
    return;
  }
  // 写坏了库也不该让"看一眼家底"失败：ensureLayout 在 computeStats 里不建目录
  const s = computeStats(root, { budget: opts.budget ? Number(opts.budget) : undefined });

  if (opts.json) {
    console.log(JSON.stringify(s, null, 2));
    return;
  }

  console.log(`记忆库：${root}`);
  const head = `${s.bytes} / ${s.budget} 字节`;
  if (s.over) {
    bad(`注入 ${head} —— 超出 ${s.overBy} 字节（${s.active} 条常驻）`);
  } else {
    ok(`注入 ${head} —— 还剩 ${s.budget - s.bytes} 字节（${s.active} 条常驻）`);
  }
  console.log(
    `条目：事实 ${s.where.facts} · 决策 ${s.where.decisions} · 收件箱 ${s.where.inbox} · 归档 ${s.where.archive}` +
      (s.where.journal ? ` · 流水 ${s.where.journal}` : ''),
  );
  if (s.due) {
    console.log(`${c(33, '复核')}：${s.due} 条到期（其中 ${s.overdue} 条已超期）→ mem due`);
  }
  if (s.candidates.count) {
    console.log(
      `${c(36, '可归档候选')}：${s.candidates.count} 条（默认勾 ${s.candidates.checked} 条，预计省 ${s.candidates.savedBytes} 字节）` +
        ` → mem archive <id>，或打开面板「建议归档」`,
    );
  }
  if (s.topics.length) {
    console.log(dim(`主题：${s.topics.slice(0, 8).map((t) => `${t.topic} ${t.count}`).join(' · ')}${s.topics.length > 8 ? ' …' : ''}`));
  }
}

/**
 * 把记忆库摊平成「可检索文档」列表。
 *
 * `mem recall`（人用）与插件 `memory_search`（模型用）**共用这一个**，
 * 两条检索路径的结果才不会有差异（历史教训：同一个"搜索"曾经有两份实现）。
 *
 * @param {object} L ensureLayout 的结果
 * @param {{where?: string}} [opts] all | facts | decisions | inbox | archive | journal | sessions | index
 */
function collectDocs(L, { where = 'all' } = {}) {
  const want = where || 'all';
  const keep = (w) => want === 'all' || want === w;
  const docs = [];

  for (const e of readAll(L)) {
    if (e.error || !keep(e.where)) continue;
    docs.push({
      id: e.id,
      where: e.where,
      type: e.data.type,
      status: e.data.status,
      key: e.data.key || null,
      topic: e.data.topic || null,
      tags: e.data.tags || [],
      date: e.data.date || '',
      conclusion: firstLine(e.body),
      text: e.body,
      // 文件路径：面板里点一条命中就要能把它打开（流水/会话索引那几行也有归属文件）
      file: e.file,
    });
  }

  // 流水 / 会话索引 / 条目索引：逐行当文档，这样"我在哪次会话聊过 X"也能检索。
  // index.md 是条目的**派生视图**，默认不参与（否则每条记忆都会重复命中一次），
  // 想看它得显式 `--where index`。
  for (const [layer, file] of [['journal', L.journal], ['sessions', path.join(L.root, 'sessions.md')], ['index', L.index]]) {
    if (!keep(layer) || (layer === 'index' && want !== 'index') || !fs.existsSync(file)) continue;
    fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .forEach((raw, i) => {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith('---') || /^[a-z_]+:\s/i.test(line)) return;
        docs.push({ id: `${layer}:${i + 1}`, where: layer, conclusion: line, text: line, file });
      });
  }

  return docs;
}

/**
 * 检索记忆库 —— **CLI（`mem recall`）、插件工具 `memory_search`、侧边栏搜索框共用这一份**。
 *
 * 分词 / 打分 / 片段选择全在 `src/search.mjs`（中文 bigram 连写、字段加权、命中不足一半淘汰、
 * 结果稳定可复现），这里只负责两件事：把库摊成文档（`collectDocs`）、把命中裁成**无损 JSON**。
 *
 * @param {object} L `ensureLayout` 的结果
 * @param {{query: string, where?: string, limit?: number, maxLen?: number, topic?: string|null}} opts
 *   `where`：all | facts | decisions | inbox | archive | journal | sessions | index
 *   `topic`：只在这个主题的条目里搜（流水/会话索引没有主题，因此会被排除）
 * @returns {{query: string, where: string, total: number, truncated: boolean, lineDropped: number, matches: Array<object>}}
 *   `total` = **实际返回**的条数（受 limit 限制，不等于命中总数）；
 *   `truncated` = 还有命中被 limit 截掉了 —— 没有它的话，调用方（尤其是模型）看到"正好 20 条"
 *   会以为那就是全部。CLI 与面板据此提示"还有更多"。
 *   `lineDropped` = 被**行级层封顶**折叠掉的流水/会话索引命中数（见 `MAX_LINE_HITS`）——
 *   有它在，模型才知道"过程记录还有 N 条没展开、要看得用 where=journal"。
 */
export function searchLibrary(L, { query, where = 'all', limit = 20, maxLen = 240, topic = null } = {}) {
  const q = String(query ?? '').trim();
  const want = typeof where === 'string' && where ? where : 'all';
  const wantTopic = normalizeTopic(topic);
  if (!q) return { query: '', where: want, topic: wantTopic, total: 0, truncated: false, lineDropped: 0, matches: [] };

  const n = Number(limit) || 20;
  // 按主题检索 = 先按主题筛掉别的条目，再排名（流水/会话索引没有主题，因此被筛掉 ——
  // "在这个主题里搜"就该只搜这个主题里的东西）。
  const docs = collectDocs(L, { where: want });
  const scoped = wantTopic ? docs.filter((d) => normalizeTopic(d.topic) === wantTopic) : docs;
  // 先全量打分再切片：这样才知道"有没有被截掉"。打分是纯内存计算，成本可忽略。
  const ranked = rankDocs(scoped, q);

  // 行级层封顶：**有条目命中时**最多展开 MAX_LINE_HITS 行流水/会话索引。
  // 它们已经降过权（LAYER_WEIGHT），这里再限个数 —— 否则一个宽泛的词能靠"行数"把预算吃光。
  const isLine = (h) => LAYER_WEIGHT[h.where] !== undefined;
  const lineHits = ranked.filter(isLine);
  let capped = ranked;
  let lineDropped = 0;
  if (ranked.length > lineHits.length && lineHits.length > MAX_LINE_HITS) {
    const keep = new Set(lineHits.slice(0, MAX_LINE_HITS).map((h) => h.id));
    capped = ranked.filter((h) => !isLine(h) || keep.has(h.id));
    lineDropped = lineHits.length - MAX_LINE_HITS;
  }

  const hits = Number.isFinite(n) && n >= 0 ? capped.slice(0, n) : capped;
  const clip = (s) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    if (t.length <= maxLen) return t;
    return `${t.slice(0, Math.max(1, maxLen - 1))}…`;
  };

  const matches = hits.map((h) =>
    // 无损 JSON：值为 undefined 的属性会让 DSH 的工具调用**整条失败**，所以整条省掉
    Object.fromEntries(
      Object.entries({
        id: h.id,
        where: h.where,
        type: h.type,
        status: h.status,
        key: h.key ?? undefined,
        topic: h.topic ?? undefined,
        tags: Array.isArray(h.tags) && h.tags.length ? h.tags : undefined,
        date: h.date ? String(h.date) : undefined,
        file: typeof h.file === 'string' && h.file ? h.file : undefined,
        line: clip(h.line),
        snippet: clip(h.snippet),
        matched: Array.isArray(h.matched) ? h.matched : undefined,
        score: Number(Number(h.score ?? 0).toFixed(2)),
      }).filter(([, v]) => v !== undefined),
    ),
  );

  return { query: q, where: want, topic: wantTopic, total: matches.length, truncated: capped.length > matches.length || lineDropped > 0, lineDropped, matches };
}

/** 把片段里的关键词标色 —— 扫结果时这一步最省事。 */
function highlight(text, tokens) {
  const spans = findMatches(text, tokens);
  if (!spans.length) return text;
  let out = '';
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + c(33, text.slice(s.start, s.end));
    at = s.end;
  }
  return out + text.slice(at);
}

function cmdRecall(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const query = String(opts._[0] || '').trim();
  if (!query) fail('用法：mem recall <关键词> [--where all|facts|decisions|inbox|archive|journal|sessions|index] [--topic <主题>] [--limit N] [--json]');

  // 与插件工具 `memory_search`、侧边栏搜索框共用同一份检索（`searchLibrary`）
  const found = searchLibrary(L, {
    query,
    where: typeof opts.where === 'string' ? opts.where : 'all',
    topic: typeof opts.topic === 'string' ? opts.topic : null,
    limit: opts.limit ? Number(opts.limit) : 20,
    maxLen: 400,
  });
  const hits = found.matches;

  if (opts.json) {
    console.log(JSON.stringify(found, null, 2));
    return;
  }
  if (!hits.length) {
    console.log(dim(`（没有匹配 "${query}" 的记忆或流水）`));
    console.log(dim('  换个说法，或拆成几个关键词再试 —— 中文连写会自动切 bigram，不用手动加空格。'));
    return;
  }
  for (const h of hits) {
    console.log(`${c(36, String(h.where).padEnd(9))} ${c(1, h.id.padEnd(34))} ${dim(`score ${h.score.toFixed(1)}`)}`);
    console.log(`    ${highlight(h.snippet, h.matched || [])}`);
  }
  console.log(dim(`\n命中 ${hits.length} 条（按相关度排序；--json 可机器读）`));
  if (found.truncated) console.log(dim(`  还有更多命中被 --limit ${opts.limit ? Number(opts.limit) : 20} 截掉了：调大 --limit 或把关键词写具体些`));
  if (found.lineDropped) console.log(dim(`  另有 ${found.lineDropped} 条流水/会话索引命中被折叠（它们被降权了）：mem recall "${query}" --where journal 看全量`));
}

/* ---------------------------------------------------------------- due */

/** 把 active 条目摊成 due.mjs 要的形状（verify_when / date 都来自 frontmatter）。 */
function dueInput(L) {
  return activeEntries(L).map((e) => ({ id: e.id, line: firstLine(e.body), date: e.data.date, verifyWhen: e.data.verify_when ?? null }));
}

/**
 * 列出到了 `verify_when` 复核期的条目。
 *
 * 为什么要有它：`verify_when` 如果只能写不能读，就只是个装饰性的字段 ——
 * 记忆的真正问题是"当初记的时候说好了要回头看，然后就再也没看过"。
 */
function cmdDue(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const day = today();
  const within = opts.within ? Number(opts.within) : 0;
  const list = collectDue(dueInput(L), day, { within });

  if (opts.json) {
    console.log(JSON.stringify({ today: day, within, total: list.length, due: list }, null, 2));
    return;
  }
  if (!list.length) {
    // 没有到期项是**正常状态**，不是失败：退出码保持 0，方便脚本直接串起来
    console.log(dim('没有到期的复核项'));
    return;
  }
  for (const d of list) {
    // 最超期的排最前面（collectDue 已排好），颜色沿用 cmdList 那套：黄=要注意，青=id
    console.log(`${c(33, duePhrase(d.overdueDays).padEnd(14))} ${c(36, String(d.id).padEnd(30))} ${dim(`verify_when: ${d.verifyWhen}${d.due ? ` → ${d.due}` : ''}`)}`);
    console.log(`    ${d.line}`);
  }
  console.log(dim(`\n共 ${list.length} 条到期（今天 ${day}，within ${within} 天；--json 可机器读）`));
  console.log(dim('  不再成立的：mem supersede <旧id> <新id>；仍然成立的：mem set <id> --verify-when "…"'));
}

/* ------------------------------------------------------------- validate */

function cmdValidate(opts) {
  const root = resolveRoot(opts.root);
  const L = ensureLayout(root, { create: false });
  const cfg = loadConfigOrFail(root);

  // --fix：只做**机械可判定**的修：把已 superseded 但没归档的搬进 archive/，重建 index。
  // 语义层面的问题（冲突、缺 key）绝不自动改 —— 那需要人判断。
  if (opts.fix) {
    let moved = 0;
    for (const e of readAll(L)) {
      if (e.error || e.data.status !== 'superseded' || e.where === 'archive') continue;
      const dest = path.join(L.archive, `${e.id}.md`);
      if (fs.existsSync(dest)) continue;
      fs.writeFileSync(dest, serializeEntry(e), 'utf8');
      removeFile(e.file);
      moved += 1;
    }
    if (moved) ok(`--fix：把 ${moved} 条 superseded 条目归档`);
    writeIndex(L);
    ok('--fix：已重建 index.md');
  }

  const entries = readAll(L);
  const problems = [];
  const warnings = [];
  const seen = new Map();

  if (!cfg) warnings.push(`缺少 ${CONFIG_FILE}（可跑 mem init 生成）`);

  for (const e of entries) {
    const rel = path.relative(root, e.file);
    if (e.error) {
      problems.push(`${rel}: 读取失败 ${e.error}`);
      continue;
    }
    if (!e.hasFrontmatter) problems.push(`${rel}: 缺少 frontmatter`);
    for (const k of ['id', 'type', 'scope', 'status', 'date']) {
      if (e.data[k] === undefined || e.data[k] === null || e.data[k] === '') problems.push(`${rel}: frontmatter 缺少必填字段 ${k}`);
    }
    if (e.data.type && !TYPES.includes(e.data.type)) problems.push(`${rel}: type 非法（${e.data.type}）`);
    if (e.data.status && !STATUSES.includes(e.data.status)) problems.push(`${rel}: status 非法（${e.data.status}）`);
    if (e.data.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(e.data.date))) problems.push(`${rel}: date 应为 YYYY-MM-DD（${e.data.date}）`);
    if (e.data.id && e.data.id !== path.basename(e.file, '.md')) problems.push(`${rel}: id 与文件名不一致（id=${e.data.id}）`);
    if (!/##\s*结论/.test(e.body)) warnings.push(`${rel}: 正文没有「## 结论」小节`);
    if (!e.data.source) warnings.push(`${rel}: 没有 source（无法回溯到原始会话）`);

    if (e.id) {
      if (seen.has(e.id)) problems.push(`id 重复：${e.id}（${path.relative(root, seen.get(e.id))} 与 ${rel}）`);
      else seen.set(e.id, e.file);
    }
    // inbox 里的条目不该是 superseded/expired
    if (e.where === 'inbox' && e.data.status && e.data.status !== 'active') {
      warnings.push(`${rel}: inbox 里的条目 status=${e.data.status}，是否该归档？`);
    }
  }

  const byId = new Map(entries.filter((e) => !e.error).map((e) => [e.id, e]));
  for (const e of entries) {
    if (e.error) continue;
    for (const oldId of e.data.supersedes || []) {
      const old = byId.get(oldId);
      if (!old) problems.push(`${e.id}: supersedes 指向不存在的条目 ${oldId}`);
      else if (old.data.superseded_by !== e.id) problems.push(`${e.id}: supersedes ${oldId}，但对方的 superseded_by=${old.data.superseded_by}（应双向一致）`);
    }
    if (e.data.superseded_by) {
      const nw = byId.get(e.data.superseded_by);
      if (!nw) problems.push(`${e.id}: superseded_by 指向不存在的条目 ${e.data.superseded_by}`);
      else if (!(nw.data.supersedes || []).includes(e.id)) problems.push(`${e.id}: superseded_by=${e.data.superseded_by}，但对方没有 supersedes ${e.id}`);
      if (e.data.status !== 'superseded') problems.push(`${e.id}: 有 superseded_by 但 status=${e.data.status}（应为 superseded）`);
      if (e.where !== 'archive') warnings.push(`${e.id}: 已被取代但文件不在 archive/（在 ${e.where}/）`);
    }
  }

  // 环检测
  for (const e of entries) {
    if (e.error) continue;
    const chain = [e.id];
    let cur = e.data.superseded_by;
    while (cur) {
      if (chain.includes(cur)) {
        problems.push(`supersede 链存在环：${[...chain, cur].join(' → ')}`);
        break;
      }
      chain.push(cur);
      cur = byId.get(cur)?.data?.superseded_by;
    }
  }

  // 冲突检测：按**语义键 key**（不是按 tags —— 按 tags 会把一堆无关的决策全报成冲突）。
  // 「一个 key 一个真相」是硬不变量，所以这里是 problem 而不是 warning。
  const byKey = new Map();
  let activeWithoutKey = 0;
  for (const e of entries.filter((x) => !x.error && x.data.status === 'active' && (x.where === 'facts' || x.where === 'decisions'))) {
    if (!e.data.key) {
      activeWithoutKey += 1;
      continue;
    }
    const k = `${e.data.scope}|${e.data.key}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  for (const [k, list] of byKey) {
    if (list.length < 2) continue;
    const uniq = new Set(list.map((e) => firstLine(e.body)));
    if (uniq.size > 1) {
      problems.push(
        `冲突：同一个 key 上有 ${list.length} 条 active 且结论不同（${k}）\n` +
          `      用 --supersedes 明确谁取代谁：\n      ${list.map((e) => e.id).join('\n      ')}`,
      );
    } else {
      warnings.push(`同一个 key 上有 ${list.length} 条 active 但结论相同（可合并）：${k}`);
    }
  }
  if (activeWithoutKey > 0) {
    warnings.push(`${activeWithoutKey} 条 active 条目没有 key —— 它们不参与冲突检测（给事实/决策指定 --key 更安全）`);
  }

  // 主题（人工归纳）：**告警**不是问题 —— 没归类的条目照样能用、照样注入，
  // 只是面板里会落在「未归类」组。归纳是人的活，不该卡 CI。
  const untopic = entries.filter((e) => !e.error && !normalizeTopic(e.data?.topic));
  if (untopic.length) {
    warnings.push(`${untopic.length} 条条目没有 topic（面板里落在「未归类」组）—— 归纳一下：mem set <id> --topic "…"，或看 mem topics`);
  }

  // 三类"数据在磁盘上、界面与工具却看不见/看不懂"的状态：**告警**（多半来自手工改 frontmatter）
  //  · 常驻层里 status 不是 active → 面板「已在用」只列 active、「已归档」按 archive/ 数文件 → 哪都看不到
  //  · 主题名过长（写入口已经拦了，手写的拦不住；以前会让 topics/validate 直接崩，现在只告警）
  //  · 工具不认识的 frontmatter 键 → 现在会原样保留，但工具不校验它们
  const invisible = entries.filter((e) => !e.error && (e.where === 'facts' || e.where === 'decisions') && e.data.status !== 'active');
  if (invisible.length) {
    warnings.push(
      `${invisible.length} 条常驻条目的 status 不是 active（${invisible.map((e) => `${e.id}=${e.data.status}`).join(', ')}）\n` +
        `      它们在面板里哪一层都看不到（「已在用」只列 active、「已归档」按 archive/ 数文件）。` +
        `处理：mem archive <id> 归档，或 mem set <id> --status active 复活`,
    );
  }
  const longTopic = entries.filter((e) => !e.error && (normalizeTopic(e.data?.topic)?.length ?? 0) > TOPIC_MAX);
  if (longTopic.length) {
    warnings.push(`${longTopic.length} 条条目的主题名超过 ${TOPIC_MAX} 字（${longTopic.map((e) => e.id).join(', ')}）—— 建议 mem topic-rename 改短`);
  }
  const withExtra = entries.filter((e) => !e.error && Array.isArray(e.extra) && e.extra.length);
  if (withExtra.length) {
    const keys = [...new Set(withExtra.flatMap((e) => e.extra.map((x) => x.key)))];
    warnings.push(`${withExtra.length} 条条目有工具不认识的 frontmatter 键（${keys.join(', ')}）—— 写入时原样保留，但工具不会校验它们`);
  }

  // index 一致性
  if (fs.existsSync(L.index)) {
    const idx = fs.readFileSync(L.index, 'utf8');
    for (const e of entries.filter((x) => !x.error && (x.where === 'facts' || x.where === 'decisions') && x.data.status === 'active')) {
      if (!idx.includes(`\`${e.id}\``)) warnings.push(`index.md 未包含 ${e.id}（跑 mem index 重建）`);
    }
  } else warnings.push('index.md 不存在（跑 mem index 生成）');

  // 注入预算
  const text = renderInject(L);
  const bytes = Buffer.byteLength(text, 'utf8');
  const budget = resolveBudget(undefined, cfg?.injectBudget);
  if (bytes > budget) {
    // 这条**是问题**（退出码 1）：每轮都超预算 = 每轮都在多花钱，值得卡住 CI。
    // 说明里带上"为什么"和"怎么办"，否则使用者只知道超了、不知道该怎么办。
    problems.push(
      `注入体积超预算：${bytes} / ${budget} 字节（超 ${bytes - budget}）\n` +
        `      这段每轮会话都要发给模型，所以有上限。处理：归档/撤回不再需要的条目、把结论首行写短` +
        `（注入只取首行，正文不花预算），或调大 maxBytes / injectBudget。`,
    );
  }

  // 到期复核项：**告警**不是问题 —— "有条目该复核了"是记忆库正常运转的表现，
  // 不是格式错误，所以它绝不影响退出码（CI 里 validate 仍应通过）。
  const due = collectDue(dueInput(L), today(), { within: 0 });
  if (due.length) warnings.push(`${due.length} 条记忆到了 verify_when 复核期（跑 mem due 看明细）`);

  console.log(`\n检查 ${entries.length} 个条目（${path.relative(process.cwd(), root) || '.'}）`);
  if (!problems.length && !warnings.length) {
    ok('全部通过');
    return;
  }
  for (const p of problems) bad(p);
  for (const w of warnings) warn(w);
  console.log(`\n${problems.length} 个问题，${warnings.length} 个告警`);
  process.exitCode = problems.length ? 1 : 0;
}

/* ------------------------------------------------------------------ 入口 */

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opts[key] = true;
      else if (key === 'supersedes' && opts[key]) opts[key] = [].concat(opts[key], next), (i += 1);
      else {
        opts[key] = next;
        i += 1;
      }
    } else opts._.push(a);
  }
  return opts;
}

/**
 * 只有**被直接执行**时才跑 CLI；被 import 时只暴露函数。
 * 这样 DSH 插件可以直接复用这里的 store 逻辑，**不必 spawn 子进程**
 * （沙箱禁止命名管道，捕获子进程输出会 EPERM；而且也没必要）。
 */
const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const opts = parseArgs(argv);

  switch (cmd) {
    case 'init': cmdInit(opts); break;
    case 'new': cmdNew(opts); break;
    case 'list': cmdList(opts); break;
    case 'topics': cmdTopics(opts); break;
    case 'topic-rename': cmdTopicRename(opts); break;
    case 'show': cmdShow(opts); break;
    case 'promote': cmdPromote(opts); break;
    case 'demote': cmdDemote(opts); break;
    case 'archive': cmdArchive(opts); break;
    case 'restore': cmdRestore(opts); break;
    case 'rm': cmdRemove(opts); break;
    case 'rename': cmdRename(opts); break;
    case 'supersede': cmdSupersede(opts); break;
    case 'set': cmdSet(opts); break;
    case 'validate': cmdValidate(opts); break;
    case 'index': cmdIndex(opts); break;
    case 'inject': cmdInject(opts); break;
    case 'journal': cmdJournal(opts); break;
    case 'recall': cmdRecall(opts); break;
    case 'due': cmdDue(opts); break;
    case 'stats': cmdStats(opts); break;
    case 'version': case '--version': console.log(VERSION); break;
    case 'help': case '--help': case undefined: usage(); break;
    default: fail(`未知命令：${cmd}\n跑 mem help 看用法`);
  }
}

export {
  VERSION,
  CONFIG_FILE,
  TYPES,
  STATUSES,
  DIR_OF,
  FM_KEYS,
  resolveRoot,
  defaultConfig,
  loadConfig,
  ensureLayout,
  parseFrontmatter,
  renderFrontmatter,
  serializeEntry,
  readEntryFile,
  readAll,
  findById,
  activeEntries,
  collectDocs,
  entryHash,
  injectPayload,
  renderInject,
  writeIndex,
  firstLine,
  slugify,
  today,
};

function usage() {
  console.log(`mem ${VERSION} — dsh-memory-delta CLI

用法： mem <命令> [选项]

  init                    初始化记忆库（--root <路径> 可指定；默认 <cwd>/memory）
  new --type fact|decision --conclusion "…" [--key <语义键>] [--id <短id>]
      [--reason "…"] [--tags a,b] [--scope s] [--topic "主题"]
                          在 inbox 创建候选条目（--json 输出机器可读结果）
                          · --key：一个 scope+key 上只能有一个 active 真相（冲突检测依据）
                          · --id ：推荐显式给短 id；不给则从结论派生（压到 20 字符）
                          · --topic：**面板按它归纳条目**（人指定的主题名，模型不写；缺省落「未归类」）
  list [--status --type --scope --tag --topic --untopic --where --all --json]
  topics [--json]         列出已有主题与条数（+ 还没归类的条数）—— 主题是人维护的，同义主题别越写越多
  show <id> [--json]
  promote <id> [--supersedes <旧id>]     inbox → facts/decisions（人确认）
  demote <id>                            撤回：facts/decisions → inbox（先不当真，等以后再说）
  archive <id> [--superseded-by <新id>]  归档：不再适用又没有替代 → archive/（status=expired）
  restore <id>                           取回：archive/ → inbox（捞回来，再确认一次）
  rm <id>                                删除候选（**只允许 inbox/**；常驻的走 demote/archive 或取代）
  rename <旧id> <新id>                   安全改名（id + 文件名 + 引用一起改）
                          同 key 已有 active 时必须显式 --supersedes
  supersede <旧id> <新id>                标记取代 + 归档 + 双向链接
  set <id> [--key k] [--tags a,b] [--topic "主题"] [--scope s] [--status active] [--conclusion "…"]
      [--verify-when "…"]  修改已有条目（补 key、归类、改措辞）
                           · --topic "" 清除主题（回到「未归类」）
                           · --status 只接受 active（复活历史遗留的坏状态）；退场用 archive / supersede
                           · --verify-when：复核时机。写 '2026-03-01' 或相对条目日期的
                             '3个月后' / '2周后'（相对写法取条目自己的 date 为基准）
  validate [--fix]        校验（格式 / id / 双向链接 / 环 / 同 key 冲突 / 索引 / 注入预算）
                          --fix 只修机械问题：归档漏归档的 superseded、重建 index
  index                   重建 index.md
  inject [--budget <字节>] [--json]  渲染"应注入的内容"并核对预算
                          --json 输出带 per-entry hash 的结构化载荷（差分注入用）
  journal add "内容"       追加流水（不注入）
  recall <关键词> [--where <层>] [--topic <主题>] [--limit N] [--json]
                           相关度排序检索；中文自动切 bigram，结果带命中片段
                           --where：all（默认）| facts | decisions | inbox | archive | journal | sessions | index
                           --topic：只在这个主题的条目里搜（流水/会话索引没有主题，会被排除）
  topic-rename <旧> <新>    主题改名（库里属于该主题的条目一起改，含归档层里同名的）
  due [--within N] [--json]
                           列出到了 verify_when 复核期的 active 条目（默认只看已到期）
                           --within N 提前 N 天提醒；没有到期项时不算失败（退出码 0）
  stats [--budget <字节>] [--json]
                          体检：注入字节 / 预算余量 / 各层条数 / 到期 / 可归档候选 / 主题分布
                           只读；字节口径与 inject 同源，--json 给脚本用

根目录解析：--root > $DSH_MEMORY_ROOT > <cwd>/memory`);
}

