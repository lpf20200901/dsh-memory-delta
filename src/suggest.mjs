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
    match: (e) => Number.isFinite(e?.overdueDays) && e.overdueDays >= 0,
    reason: (e) => `复核期到了（${e?.verifyWhen || 'verify_when'}，已过 ${e.overdueDays} 天没复核）`,
  },
  {
    id: 'done-word',
    confidence: 'high',
    match: (e) => doneMatch(e?.line),
    reason: () => '首行写着“已…”：事情已经收尾，不必每轮再提醒一次',
  },
  {
    id: 'snapshot-word',
    confidence: 'medium',
    // 只认"截至/当时/目前共 + 数字"这种真带时点的写法（真实库里 `…上游卡索引快照` 就被误伤过）。
    match: (e) => /(截至|当时|目前共)\s*[0-9]/.test(String(e?.line ?? '')),
    reason: () => '像时点快照：里面的数字会过时',
  },
];

const safeMatch = (rule, entry) => {
  try {
    return rule.match(entry) === true;
  } catch {
    // 一条坏数据不该让整块建议消失
    return false;
  }
};

/**
 * 生成归档建议。
 *
 * @param {{entries?: Array<object>, bytes?: number, budget?: number, limit?: number}} [input]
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

  const suggestions = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) continue;
    const hits = SUGGEST_RULES.filter((rule) => safeMatch(rule, entry));
    if (!hits.length) continue;
    const confidence = hits.some((rule) => rule.confidence === 'high') ? 'high' : 'medium';
    suggestions.push({
      id: entry.id,
      key: entry.key ?? null,
      type: entry.type,
      line: String(entry.line ?? ''),
      date: entry.date ?? null,
      bytes: entryBytes(entry),
      confidence,
      reasons: hits.map((rule) => rule.reason(entry)),
      checked: confidence === 'high',
    });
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
    suggestions: suggestions.slice(0, limit),
    totals: {
      count: suggestions.length,
      high: suggestions.filter((s) => s.confidence === 'high').length,
      checked: picked.length,
      savedBytes: picked.reduce((sum, s) => sum + s.bytes, 0),
    },
  };
}
