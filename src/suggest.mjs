/**
 * 「建议归档」—— 面板顶部那条建议区的**纯计算**。
 *
 * 为什么要有它：常驻记忆每条每轮都注入，预算超了以后最有用的知识反而挤不进去；
 * 而"哪条该退场"人自己翻一遍很费神（本库 2026-12-07 实测一次手工盘点 42 条、归档 18 条，
 * 光判断就花掉半小时）。把**机械可判**的那部分挑出来，人只需要"点掉不认同的、按确认"。
 *
 * 判据纪律（用户 2026-12-07 拍板）：
 *   · **只用确定性信号** —— 不调模型、不做"同 key 前缀推断"这类会误伤的启发式；
 *     判错一条的代价是知识被归档（还能 restore），但"看起来像建议、其实是猜"会让人不再信任它。
 *   · **高置信默认勾、中置信默认不勾** —— 高置信 = 几乎不用想（复核期已过、事情已收尾）；
 *     中置信 = 只是"像"，留给人自己看。
 *   · 只给**建议**，不执行 —— 归档动作走面板既有的 `op:'batch', action:'archive'`。
 *
 * ⚠️ 算"能省多少字节"必须和真正注入的渲染同源（`planner.mjs` 的 `LINE_CAP` / `KEY_CAP`
 * 与 `label()`）：否则建议区报"省 300 字节"、实际只省 180，人会觉得这个数字是编的。
 */
import { KEY_CAP, LINE_CAP } from './planner.mjs';

/** 一次最多列多少条建议 —— 面板一屏放不下更多，而且超出部分用户也不会逐条读。 */
export const SUGGEST_LIMIT = 40;

const clipCount = (text, cap) => {
  const t = String(text ?? '').trim();
  return t.length > cap ? `${t.slice(0, cap - 1)}…` : t;
};

/**
 * 一条常驻记忆在注入正文里占多少字节。
 *
 * 照抄 `planner.mjs`：`- ` + 结论首行（90 字截断）+ key（24 字截断，**key 与 id 相同时不写**）+ 换行。
 * 只用于"预计能省多少"，不参与预算判定（预算用的是宿主回的 `bytes`）。
 */
export function entryBytes(entry) {
  const line = `- ${clipCount(entry?.line, LINE_CAP)}`;
  const key = entry?.key && String(entry.key) !== String(entry?.id ?? '') ? ` [${clipCount(entry.key, KEY_CAP)}]` : '';
  return Buffer.byteLength(`${line}${key}\n`, 'utf8');
}

/**
 * 「已…收尾」的判据 —— 宽松匹配、严格收口。
 *
 * 宽松：中文常写"已全部对齐""已实测验证"，收尾词前隔几个字很常见，所以允许 `已` 与动词之间隔 ≤6 字。
 * 严格：真跑真实库时抓到过两类假阳性（2026-12-07），都要挡住 ——
 *   · 定义式首行：`产品进度的"版本已发布"判定 = …`、`记忆归档只看四类：已被取代…已落地、…`
 *     —— 它们在**描述规则**，不是在说"这事做完了"；
 *   · 接在顿号后：`…已落地、…`（枚举里的一个词），不是结论。
 */
const CLOSURE_WORD = /已[^，。；]{0,6}(?:修复|修好|发布|合并|对齐|落地|完成|验证|上线|收口|实测)/g;
const DEFINITION_HINT = /(判定|判据|规则|只看|定义为|对照|举例)/;

function doneMatch(line) {
  const text = String(line ?? '');
  if (DEFINITION_HINT.test(text)) return false;
  CLOSURE_WORD.lastIndex = 0;
  let m = CLOSURE_WORD.exec(text);
  while (m) {
    const before = text[m.index - 1] ?? '';
    const after = text[m.index + m[0].length] ?? '';
    // 枚举里的一个词（后面跟顿号/逗号/句号）不算"收尾"；"未被…"这种否定也不算
    // ⚠️ 必须判空再 includes：`'、，。；'.includes('')` 是 **true**（空串被任何串包含），
    // 不判空就会把"收尾词正好在行尾"全部当成枚举词丢掉 —— 2026-12-07 实测就是这么红的。
    if (!(after && '、，。；'.includes(after)) && !(before && '未被'.includes(before))) return true;
    m = CLOSURE_WORD.exec(text);
  }
  return false;
}

/**
 * 判据表。每条 `match(entry)` 只读宿主给的字段，纯函数、不抛。
 *
 * `confidence: 'high'` = 默认勾选；`'medium'` = 列出来但不勾。
 * 只做**确定性**信号（用户 2026-12-07 拍板）：不调模型，也不做"同 key 前缀像被取代了"这种推断 ——
 * 判错一条的代价是知识被归档（还能 restore），但"看着像建议、其实是猜"会让人不再信任这块。
 */
export const SUGGEST_RULES = [
  {
    id: 'due-overdue',
    confidence: 'high',
    category: '暂时不用',
    match: (e) => Number.isFinite(e?.overdueDays) && e.overdueDays >= 0,
    reason: (e) => `复核期到了（${e?.verifyWhen || 'verify_when'}，已过 ${e.overdueDays} 天没复核）`,
  },
  {
    id: 'done-word',
    confidence: 'high',
    category: '已蒸馏',
    match: (e) => doneMatch(e?.line),
    reason: () => '首行写着“已…”：事情已经收尾，不必每轮再提醒一次',
  },
  {
    id: 'snapshot-word',
    confidence: 'medium',
    category: '已废弃',
    // 只认"截至/当时/目前共 + 数字"这种真带时点的写法（真实库里 `…上游卡索引快照` 就被误伤过）。
    match: (e) => /(截至|当时|目前共)\s*[0-9]/.test(String(e?.line ?? '')),
    reason: () => '像时点快照：里面的数字会过时',
  },
];

/**
 * 归档分类的默认建议（2026-12-07 用户提的：批量归档也要能指定"已蒸馏/已废弃/暂时不用"）。
 *
 * 为什么要"建议"而不是让人每次选：三条判据天然对应三种退场理由 ——
 *   · 事情已收尾（结论已进文档/已被新版本顶上）→ **已蒸馏**
 *   · 复核期过了、可能以后还用 → **暂时不用**
 *   · 里面的数字已经过时、没有再用价值 → **已废弃**
 * 分类只影响归档层的分组，**改错代价很低**（条目行上随时能改），所以给个默认、允许一键覆盖。
 *
 * 归类顺序：高置信判据优先，其次按规则表顺序 —— 同一行命中多条时取"最像它为什么退场"的那条。
 * @param {{confidence?: string, reasons?: Array<{id: string}>}} suggestion
 * @returns {'已蒸馏' | '已废弃' | '暂时不用'}
 */
export const CATEGORY_FALLBACK = '已蒸馏';

export function categoryOfSuggestion(suggestion) {
  const hits = Array.isArray(suggestion?.hits) ? suggestion.hits : [];
  const high = hits.find((h) => h && h.confidence === 'high');
  const picked = high || hits[0];
  return picked && CATEGORY_LABELS.includes(picked.category) ? picked.category : CATEGORY_FALLBACK;
}

/**
 * 一键归档时下拉框的默认值：取**建议里出现最多的分类**（并列时偏向「已蒸馏」）。
 * 用户改了下拉框就按他改的来 —— 这里只是"别让人从零选"。
 */
export function defaultCategory(suggestions = []) {
  const tally = new Map();
  for (const s of Array.isArray(suggestions) ? suggestions : []) {
    const c = CATEGORY_LABELS.includes(s?.category) ? s.category : CATEGORY_FALLBACK;
    tally.set(c, (tally.get(c) || 0) + 1);
  }
  let best = CATEGORY_FALLBACK;
  let bestCount = -1;
  for (const label of CATEGORY_LABELS) {
    const count = tally.get(label) || 0;
    if (count > bestCount) {
      best = label;
      bestCount = count;
    }
  }
  return best;
}

export const CATEGORY_LABELS = ['已蒸馏', '已废弃', '暂时不用'];

const safeMatch = (rule, entry) => {
  try {
    return rule.match(entry) === true;
  } catch {
    // 一条坏数据不该让整块建议消失
    return false;
  }
};

/** 「模型补的建议」放这里（库根、不进注入），面板读它并进候选。 */
export const MANUAL_CANDIDATES_FILE = '.archive-candidates.json';

/**
 * 「暂不归档」的忽略清单（库根、不进注入）。
 *
 * 只影响**建议区**：某条被标了「暂不归档」就不再被列成候选，它在「已在用」里照常能手动归档。
 * 存 JSON 数组（id 字符串），人也能直接改。
 */
export const DISMISSED_SUGGESTIONS_FILE = '.archive-suggestions-dismissed.json';

/** 清洗忽略清单：只认非空字符串 id、去重、去首尾空白。坏文件不该让面板 500。 */
export function normalizeDismissedSuggestions(parsed) {
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.ids) ? parsed.ids : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 「模型建议的主题」放这里（库根、不进注入）。
 *
 * 与 `MANUAL_CANDIDATES_FILE` 是**两条平行通道**：归档候选和主题归类是两件事，
 * 合用一个文件会让"我建议归档"与"我建议归类"在同一处排队，模型写一次就覆盖另一类。
 *
 * ⚠️ 归类**不做自动规则**（用户 2026-12-10 拍板：模型判断要花 token，由用户主动触发），
 * 这个文件只由人点「让模型归类」后、模型响应那段提示词时写。
 */
export const TOPIC_CANDIDATES_FILE = '.topic-candidates.json';

/** 建议主题名的长度上限（字）。面板一行放得下、也逼着模型别写成长句。 */
export const TOPIC_CAP = 24;

/**
 * 清洗 `.topic-candidates.json` 的内容（纯函数，不碰磁盘）。
 *
 * 只认 `[{ id, topic, why }]`：
 *   · `id` / `topic` 必须是非空字符串，缺一个就丢（没有主题的建议等于没建议）；
 *   · `topic` 超长按 `TOPIC_CAP` 截断（模型偶尔会写一句解释进来）；
 *   · 同一个 id 只留**第一条**（后写的当作笔误，不覆盖先给的）。
 * 一条坏数据不该让整块建议消失，也不该让面板 500。
 */
export function normalizeTopicCandidates(parsed) {
  const list = Array.isArray(parsed) ? parsed : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) continue;
    if (typeof raw.topic !== 'string' || !raw.topic.trim()) continue;
    const id = raw.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      topic: raw.topic.trim().slice(0, TOPIC_CAP),
      why: typeof raw.why === 'string' ? raw.why.trim() : '',
    });
  }
  return out;
}

/**
 * 生成归档建议。
 *
 * `manual` 是**模型或人另写**的候选（`<库根>/.archive-candidates.json`），用来补规则判不出来的语义判断
 * （用户 2026-12-09 提的：「手动能不能你补呢」）。它们与规则建议同权展示，但
 *   · `confidence: 'medium'`、`checked: false` —— 不是确定性信号，**绝不默认勾选**；
 *   · 命中同一条时以规则结论为准（规则的依据写得比人话清楚）。
 *
 * @param {{entries?: Array<object>, bytes?: number, budget?: number, limit?: number,
 *   manual?: Array<{id?: string, why?: string}>, dismissed?: Array<string>}} [input]
 *   `entries` 用 `injectPayload()` 的条目形状（`id/line/key/type/date/verifyWhen/overdueDays`）。
 * @returns {{overBudget: boolean, bytes: number, budget: number,
 *   suggestions: Array<{id:string,key:string|null,type:string,line:string,date:string|null,
 *     bytes:number,confidence:'high'|'medium',reasons:string[],checked:boolean}>,
 *   totals: {count:number, high:number, checked:number, savedBytes:number}}}
 */
export function suggestArchives(input = {}) {
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const bytes = Number.isFinite(input.bytes) ? input.bytes : 0;
  const budget = Number.isFinite(input.budget) ? input.budget : 0;
  const limit = Number.isFinite(input.limit) && input.limit > 0 ? input.limit : SUGGEST_LIMIT;
  // 「暂不归档」只挡建议区 —— 规则 / 手动 / 超预算补齐三路都要跳过，否则换个理由它又冒出来。
  const dismissed = new Set(normalizeDismissedSuggestions(input.dismissed));

  const suggestions = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    if (dismissed.has(entry.id)) continue;
    const hits = SUGGEST_RULES.filter((rule) => safeMatch(rule, entry));
    if (!hits.length) continue;
    const confidence = hits.some((rule) => rule.confidence === 'high') ? 'high' : 'medium';
    const item = {
      id: entry.id,
      key: entry.key ?? null,
      type: entry.type,
      line: String(entry.line ?? ''),
      date: entry.date ?? null,
      bytes: entryBytes(entry),
      confidence,
      reasons: hits.map((rule) => rule.reason(entry)),
      hits: hits.map((rule) => ({ id: rule.id, confidence: rule.confidence, category: rule.category })),
      checked: confidence === 'high',
    };
    item.category = categoryOfSuggestion(item);
    suggestions.push(item);
  }

  // 手动候选（模型/人写的）：补规则判不出来的语义判断
  const manual = Array.isArray(input.manual) ? input.manual : [];
  const seen = new Set(suggestions.map((s) => s.id));
  for (const raw of manual) {
    const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
    if (!id || seen.has(id) || dismissed.has(id)) continue;
    const entry = entries.find((e) => e && e.id === id);
    if (!entry) continue; // 条目已不在常驻层（被归档/改名）→ 静默跳过，别列一条点不动的
    const why = typeof raw?.why === 'string' && raw.why.trim() ? raw.why.trim() : '模型/人工补充的候选';
    // 建议里可以带归档类型（2026-12-10 用户要的：让模型顺手给出该退到哪一档）。
    // 只认现有三种分类，写了别的/不写都退回默认 —— 面板的"归到哪"下拉仍然是最终决定权。
    const category = CATEGORY_LABELS.includes(raw?.category) ? raw.category : CATEGORY_FALLBACK;
    seen.add(id);
    suggestions.push({
      id,
      key: entry.key ?? null,
      type: entry.type,
      line: String(entry.line ?? ''),
      date: entry.date ?? null,
      bytes: entryBytes(entry),
      confidence: 'medium',
      reasons: [why],
      hits: [{ id: 'manual', confidence: 'medium', category }],
      checked: false,
      source: 'manual',
      category,
    });
  }

  // 超预算：规则一条都没命中时，人仍然需要一份"可退场清单"。
  // 2026-12-14 真实库实测：42 条常驻、超 1652 字节，三条规则全没命中 → 面板只剩"今天没有候选"，
  // 而预算确实超着。这里把没被上面挑中的常驻条目全部列成 medium 候选（默认不勾，人自己挑），
  // 预算没超时**不加**（否则等于每轮都劝人归档）。
  if (budget > 0 && bytes > budget) {
    const rest = entries
      .filter((e) => e && typeof e.id === 'string' && e.id && !seen.has(e.id) && !dismissed.has(e.id))
      .sort((a, b) => entryBytes(b) - entryBytes(a));
    for (const [index, entry] of rest.entries()) {
      seen.add(entry.id);
      suggestions.push({
        id: entry.id,
        key: entry.key ?? null,
        type: entry.type,
        line: String(entry.line ?? ''),
        date: entry.date ?? null,
        bytes: entryBytes(entry),
        confidence: 'medium',
        reasons: [`预算超了 ${bytes - budget} 字节：按占用从大到小排第 ${index + 1}，挑不常用的退场`],
        hits: [{ id: 'over-budget', confidence: 'medium', category: '暂时不用' }],
        checked: false,
        source: 'over-budget',
        category: '暂时不用',
      });
    }
  }

  // 高置信在前；同置信度按"省得多"排（先腾出预算）
  suggestions.sort((a, b) => {
    if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
    return b.bytes - a.bytes;
  });

  const picked = suggestions.filter((s) => s.checked);
  return {
    overBudget: budget > 0 && bytes > budget,
    bytes,
    budget,
    dismissedCount: dismissed.size,
    suggestions: suggestions.slice(0, limit),
    totals: {
      count: suggestions.length,
      high: suggestions.filter((s) => s.confidence === 'high').length,
      checked: picked.length,
      savedBytes: picked.reduce((sum, s) => sum + s.bytes, 0),
      category: defaultCategory(suggestions),
      categories: CATEGORY_LABELS.map((label) => ({ label, count: suggestions.filter((s) => s.category === label).length })),
    },
  };
}
