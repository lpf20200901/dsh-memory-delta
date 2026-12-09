#!/usr/bin/env node
/**
 * 建议归档（`src/suggest.mjs`）的单元测试 —— 纯逻辑，不碰文件系统、不依赖 DSH。
 * 跑：node test/suggest-tests.mjs
 *
 * 钉住三件事：
 *   1. `entryBytes` 与真正注入的渲染同源（LINE_CAP / KEY_CAP / key===id 不写）；
 *   2. 判据的置信度与默认勾选（高置信勾、中置信不勾）；
 *   3. 排序、上限、totals 的字节数 —— 面板顶部显示的那个"预计省 N 字节"就是它。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { KEY_CAP, LINE_CAP } from '../src/planner.mjs';
import { SUGGEST_LIMIT, SUGGEST_RULES, entryBytes, suggestArchives, MANUAL_CANDIDATES_FILE } from '../src/suggest.mjs';
import { readManualCandidates } from '../src/panel.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const section = (t) => console.log(`\n${t}`);

const here = path.dirname(fileURLToPath(import.meta.url));

/* --------------------------------------------------------- entryBytes */
section('entryBytes：和注入渲染同源');
{
  const e = { id: 'k1', key: 'k1', line: '结论 abc' };
  check('普通一条 = "- 结论 abc\\n" 的字节数', entryBytes(e) === Buffer.byteLength('- 结论 abc\n', 'utf8'), String(entryBytes(e)));
  check('key 与 id 相同 → 不写 [key]', entryBytes({ id: 'k1', key: 'k1', line: 'x' }) === Buffer.byteLength('- x\n', 'utf8'));
  check('key 与 id 相同与不同差一个 [key] 段', entryBytes({ id: 'a', key: 'a', line: 'x' }) < entryBytes({ id: 'a', key: 'bbb', line: 'x' }));

  const long = '字'.repeat(LINE_CAP + 30);
  const bytes = entryBytes({ id: 'a', key: 'a', line: long });
  const expected = Buffer.byteLength(`- ${'字'.repeat(LINE_CAP - 1)}…\n`, 'utf8');
  check('超长首行按 LINE_CAP 截断（cap-1 字 + …）', bytes === expected, `${bytes} vs ${expected}`);
  check('空首行也不炸', entryBytes({ id: 'a', line: undefined }) === Buffer.byteLength('- \n', 'utf8'));
  check('key 超长按 KEY_CAP 截断', entryBytes({ id: 'zz', key: 'k'.repeat(KEY_CAP + 10), line: 'x' }) === Buffer.byteLength(`- x [${'k'.repeat(KEY_CAP - 1)}…]\n`, 'utf8'));
}

/* ------------------------------------------------------- suggestArchives */
section('suggestArchives：判据、置信度、默认勾选');
{
  const none = suggestArchives({});
  check('空输入 → overBudget false、0 条、savedBytes 0', none.overBudget === false && none.suggestions.length === 0 && none.totals.savedBytes === 0);

  const plain = suggestArchives({ entries: [{ id: 'p', type: 'fact', line: '普通结论' }] });
  check('没有命中任何判据 → 不出现', plain.suggestions.length === 0);

  const due = suggestArchives({
    entries: [{ id: 'd', type: 'fact', line: '普通结论', verifyWhen: '2026-12-01', overdueDays: 6 }],
  });
  check('复核期已过 → 1 条、高置信、默认勾选', due.suggestions.length === 1 && due.suggestions[0].confidence === 'high' && due.suggestions[0].checked === true);
  check('原因里带 verify_when 与过期天数', /2026-12-01/.test(due.suggestions[0].reasons[0]) && /6 天/.test(due.suggestions[0].reasons[0]));
  check('totals.high / checked 都是 1', due.totals.high === 1 && due.totals.checked === 1);
  check('totals.savedBytes = 该条的字节数', due.totals.savedBytes === due.suggestions[0].bytes && due.totals.savedBytes > 0);

  const done = suggestArchives({ entries: [{ id: 'x', line: '侧车落盘修复已实测验证' }] });
  check('首行"已…" → 高置信、默认勾', done.suggestions.length === 1 && done.suggestions[0].confidence === 'high' && done.suggestions[0].checked);
  const done2 = suggestArchives({ entries: [{ id: 'y', line: '三渠道已全部对齐 v1.3.3' }] });
  check('"已对齐"也算收尾词', done2.suggestions.length === 1);

  const snap = suggestArchives({ entries: [{ id: 's', line: '截至 2026-10-15 下载 2079' }] });
  check('时点快照 → 中置信、默认不勾', snap.suggestions.length === 1 && snap.suggestions[0].confidence === 'medium' && snap.suggestions[0].checked === false);

  const both = suggestArchives({ entries: [{ id: 'b', line: '截至 10-15 已合并 PR' }] });
  check('同时命中中+高 → 按高置信算、勾上', both.suggestions[0].confidence === 'high' && both.suggestions[0].checked === true);
  check('两条原因都保留', both.suggestions[0].reasons.length === 2);
  check('totals.count 统计"中+高"全部', both.totals.count === 1);

  // 真实库里抓到过的假阳性（2026-12-07 实测，必须挡住）
  const definition = suggestArchives({
    entries: [{ id: 'def1', line: '产品进度的"版本已发布"判定 = 先读 dev-progress.json，再并入 .git tag' }],
  });
  check('定义式首行（含"判定"）不算收尾', definition.suggestions.length === 0);
  const enumeration = suggestArchives({
    entries: [{ id: 'def2', line: '记忆归档只看四类：已被取代、时点快照已过期、问题已修/项目已落地、离线参照' }],
  });
  check('枚举里的"已落地、"不算收尾', enumeration.suggestions.length === 0);
  const nounSnapshot = suggestArchives({
    entries: [{ id: 'def3', line: '工具本身只跟两件事：内核准入实现与上游卡索引快照（一条 refresh 命令）' }],
  });
  check('"索引快照"是名词，不算时点快照', nounSnapshot.suggestions.length === 0);
}

section('suggestArchives：排序、上限、脏数据');
{
  const entries = [
    { id: 'm1', line: '截至 1 月 快照', key: 'm1' },
    { id: 'h1', line: '已修复', key: 'h1' },
    { id: 'h2', line: '已发布', key: 'h2' },
  ];
  // h1 short / h2 long：同为高置信，长的排前面
  const long = suggestArchives({
    entries: [
      { id: 'h1', line: '已修复', key: 'h1' },
      { id: 'h2', line: `已发布 ${'长'.repeat(60)}`, key: 'h2' },
      { id: 'm1', line: '截至 1 月 快照', key: 'm1' },
    ],
  });
  check('高置信全部排在中置信前面', long.suggestions.map((s) => s.confidence).join(',') === 'high,high,medium');
  check('同置信度按字节从多到少', long.suggestions[0].bytes >= long.suggestions[1].bytes);

  const many = suggestArchives({
    entries: Array.from({ length: SUGGEST_LIMIT + 5 }, (_, i) => ({ id: `t${i}`, line: '已修复', key: `t${i}` })),
  });
  check('超过 SUGGEST_LIMIT 时只列上限条数', many.suggestions.length === SUGGEST_LIMIT, String(many.suggestions.length));
  check('但 totals.count 报真实总数', many.totals.count === SUGGEST_LIMIT + 5, String(many.totals.count));

  const dirty = suggestArchives({
    entries: [null, { line: '已修复' }, { id: '', line: '已修复' }, { id: 'ok', line: '已修复' }],
  });
  check('无 id / 空 id / null 都跳过', dirty.suggestions.length === 1 && dirty.suggestions[0].id === 'ok');
  check('entries 不是数组也不炸', suggestArchives({ entries: 'nope' }).suggestions.length === 0);
}

section('suggestArchives：预算口径');
{
  const over = suggestArchives({ entries: [], bytes: 6964, budget: 5000 });
  check('bytes > budget → overBudget true', over.overBudget === true);
  check('overBudget 反映的是传入的字节，不重算', over.bytes === 6964 && over.budget === 5000);
  const fine = suggestArchives({ bytes: 4109, budget: 5000 });
  check('未超 → false', fine.overBudget === false);
  check('budget 为 0（未配置）→ 不算超', suggestArchives({ bytes: 99, budget: 0 }).overBudget === false);
}

section('接线：panel.mjs 真的把建议塞进 state 了');
{
  const panel = readFileSync(path.join(here, '..', 'src', 'panel.mjs'), 'utf8');
  check('panel.mjs 引了 suggestArchives', panel.includes("from './suggest.mjs'"));
  check('buildMemoryState 返回 archiveSuggestions', /archiveSuggestions:\s*\(\(\)/.test(panel) && panel.includes('manual: manual.candidates'));
  const client = readFileSync(path.join(here, '..', 'client', 'client.js'), 'utf8');
  check('客户端消费 state.archiveSuggestions', client.includes('state.archiveSuggestions'));
  check('客户端用 checkbox 勾选', client.includes("type: 'checkbox'"));
  check('归档走既有 batch 路由（不新开写库路径）', client.includes("runBatch('archive'"));
  check('批次带上分类（category）', client.includes("runBatch('archive', pickedIds, { category: catNow })"));
  check('客户端有分类下拉（已蒸馏/已废弃/暂时不用）', client.includes("['已蒸馏', '已废弃', '暂时不用']"));
  check('判据表非空且都有 confidence', SUGGEST_RULES.length >= 2 && SUGGEST_RULES.every((r) => r.confidence === 'high' || r.confidence === 'medium'));
}

section('归档分类：每条建议带 category，下拉默认取众数');
{
  const done = suggestArchives({ entries: [{ id: 'd1', line: '这个坑已修复' }] });
  check('“已…”收尾 → 已蒸馏', done.suggestions[0].category === '已蒸馏');
  const snap = suggestArchives({ entries: [{ id: 's1', line: '截至 2026-12-01 下载 3 次' }] });
  check('时点快照 → 已废弃', snap.suggestions[0].category === '已废弃');
  const due = suggestArchives({ entries: [{ id: 'o1', line: '等着复核', verifyWhen: '2周后', overdueDays: 3 }] });
  check('复核期已过 → 暂时不用', due.suggestions[0].category === '暂时不用');
  check('优先级：高置信判据出场时取它（不会因为“像快照”就归成已废弃）', (() => {
    const r = suggestArchives({ entries: [{ id: 'm1', line: '截至 12-01 已合并 PR' }] });
    return r.suggestions[0].category === '已蒸馏';
  })());
  check('totals.category = 出现最多的分类', snap.totals.category === '已废弃');
  check('totals.categories 三类都报（含 0）', snap.totals.categories.length === 3 && snap.totals.categories.every((c) => Number.isFinite(c.count)));
  check('categories 计数正确', (() => {
    const r = suggestArchives({
      entries: [
        { id: 'a', line: '已修复' },
        { id: 'b', line: '已发布' },
        { id: 'c', line: '截至 12-01 有 2 条' },
      ],
    });
    const map = Object.fromEntries(r.totals.categories.map((c) => [c.label, c.count]));
    return map['已蒸馏'] === 2 && map['已废弃'] === 1 && map['暂时不用'] === 0;
  })());
  check('空列表时默认分类回落到已蒸馏', suggestArchives({ entries: [] }).totals.category === '已蒸馏');
}

section('手动候选（模型/人写的 .archive-candidates.json）');
{
  const entries = [
    { id: 'keep-1', line: '已被取代的老结论' },
    { id: 'done-1', line: '这个坑已修复' },
  ];
  const withManual = suggestArchives({
    entries,
    bytes: 5200,
    budget: 5000,
    manual: [{ id: 'keep-1', why: '后面 v1.3.4 已经顶掉它了' }],
  });
  const manual = withManual.suggestions.find((s) => s.id === 'keep-1');
  check('手动候选会出现在建议里', !!manual);
  check('带 source=manual 标记', manual && manual.source === 'manual');
  check('手动候选绝不默认勾选（不是确定性信号）', manual && manual.checked === false && manual.confidence === 'medium');
  check('理由用候选文件里那句 why', manual && manual.reasons[0] === '后面 v1.3.4 已经顶掉它了');
  check('手动候选也带分类（默认已蒸馏）', manual && manual.category === '已蒸馏');
  check('手动候选的字节数与规则建议同源', manual && manual.bytes > 0);

  const overlap = suggestArchives({
    entries,
    manual: [{ id: 'done-1', why: '重复' }],
  });
  const doneRow = overlap.suggestions.find((s) => s.id === 'done-1');
  check('同一 id 命中规则时以规则为准（不重复列、confidence 仍是 high）', overlap.suggestions.filter((s) => s.id === 'done-1').length === 1 && doneRow.confidence === 'high' && doneRow.source !== 'manual');

  const stale = suggestArchives({
    entries: [{ id: 'plain', line: '一条普通结论' }],
    manual: [{ id: 'not-exist', why: 'x' }, { id: '', why: 'y' }, null],
  });
  check('常驻层里没有的 id / 空 id / null 都跳过', stale.suggestions.length === 0);

  const noWhy = suggestArchives({ entries, manual: [{ id: 'keep-1' }] });
  check('没写 why 时给一句默认理由', noWhy.suggestions[0].reasons[0].length > 0);
}

section('readManualCandidates：坏文件不炸面板');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-manual-'));
  const file = path.join(dir, MANUAL_CANDIDATES_FILE);
  check('文件不存在 → 空列表、无错误', (() => {
    const r = readManualCandidates(dir);
    return r.candidates.length === 0 && !r.error;
  })());
  writeFileSync(file, JSON.stringify([{ id: 'a', why: '理由' }, { id: '  ' }, 'x']));
  check('只收 { id 非空 }、去空白', (() => {
    const r = readManualCandidates(dir);
    return r.candidates.length === 1 && r.candidates[0].id === 'a' && r.candidates[0].why === '理由';
  })());
  writeFileSync(file, '{ 坏 json');
  const bad = readManualCandidates(dir);
  check('坏 JSON → 空列表 + 一句错误（面板显示但不 500）', bad.candidates.length === 0 && /JSON/.test(bad.error || ''));
  rmSync(dir, { recursive: true, force: true });
}

/* ------------------------------------------------------------- 汇总 */
console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
