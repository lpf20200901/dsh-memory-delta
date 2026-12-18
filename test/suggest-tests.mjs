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
import { SUGGEST_LIMIT, SUGGEST_RULES, entryBytes, suggestArchives, MANUAL_CANDIDATES_FILE, TOPIC_CANDIDATES_FILE, TOPIC_CAP, DISMISSED_SUGGESTIONS_FILE, normalizeTopicCandidates, normalizeDismissedSuggestions } from '../src/suggest.mjs';
import { readManualCandidates, readTopicCandidates, readDismissedSuggestions, writeDismissedSuggestions } from '../src/panel.mjs';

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

  // 2026-12-10：模型建议里可以带归档类型（面板的下拉仍是最终决定）
  // 用一条规则命不中的普通条目，避免撞"规则优先"那条纪律
  const plainEntries = [{ id: 'plain-cat', line: '一条普通结论' }];
  const typed = suggestArchives({ entries: plainEntries, manual: [{ id: 'plain-cat', why: 'x', category: '暂时不用' }] });
  check('手动候选写了合法分类 → 照用（暂时不用）', typed.suggestions[0].category === '暂时不用', typed.suggestions[0].category);
  check('手动候选的分类也进 hits（行上的 → 标签与默认分类同源）', typed.suggestions[0].hits[0].category === '暂时不用');
  const bogus = suggestArchives({ entries: plainEntries, manual: [{ id: 'plain-cat', why: 'x', category: '乱填的' }] });
  check('写了不认识的分类 → 退回默认已蒸馏（不原样显示）', bogus.suggestions[0].category === '已蒸馏', bogus.suggestions[0].category);
  const noCat = suggestArchives({ entries: plainEntries, manual: [{ id: 'plain-cat', why: 'x' }] });
  check('没写分类 → 已蒸馏（老文件兼容）', noCat.suggestions[0].category === '已蒸馏');

  // 提示词必须把三种分类写给模型（否则它又只能猜）
  const promptSrc = readFileSync(path.join(here, '..', 'client', 'client.js'), 'utf8');
  check('「让模型补建议」提示词带上三种归档分类', ['已蒸馏', '已废弃', '暂时不用'].every((c) => promptSrc.includes(c)) && promptSrc.includes('category 只能填这三种之一'), '');
  check('提示词示例的格式含 category 字段', promptSrc.includes('"category":"已蒸馏"'), '');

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
  writeFileSync(file, JSON.stringify([{ id: 'a', why: '理由', category: ' 已废弃 ' }, { id: 'b', why: 'x', category: 42 }]));
  check('category 去空白带出；不是字符串就当没写', (() => {
    const r = readManualCandidates(dir);
    return r.candidates[0].category === '已废弃' && r.candidates[1].category === '';
  })(), JSON.stringify(readManualCandidates(dir).candidates));
  writeFileSync(file, '{ 坏 json');
  const bad = readManualCandidates(dir);
  check('坏 JSON → 空列表 + 一句错误（面板显示但不 500）', bad.candidates.length === 0 && /JSON/.test(bad.error || ''));
  rmSync(dir, { recursive: true, force: true });
}

/* ------------------------------------------------- 模型建议的主题（2026-12-10） */
section('normalizeTopicCandidates：只收 {id, topic}、去重、超长截断');
{
  const ok = normalizeTopicCandidates([
    { id: 'a', topic: '环境与沙箱', why: '讲的是本机环境' },
    { id: '  b  ', topic: '  面板  ', why: '  面板改造  ' },
  ]);
  check('合法两条都收，id/topic/why 去空白', ok.length === 2 && ok[0].id === 'a' && ok[1].id === 'b' && ok[1].topic === '面板' && ok[1].why === '面板改造');

  const dirty = normalizeTopicCandidates([
    null,
    'str',
    { id: '' },
    { id: 'x' }, // 没 topic
    { id: 'y', topic: '   ' },
    { id: 'ok', topic: '流程与复盘' },
  ]);
  check('缺 id / 缺 topic / 非对象都丢掉', dirty.length === 1 && dirty[0].id === 'ok', JSON.stringify(dirty));
  check('非数组 → 空列表', normalizeTopicCandidates('nope').length === 0 && normalizeTopicCandidates(undefined).length === 0);

  const dup = normalizeTopicCandidates([
    { id: 'd', topic: '甲' },
    { id: 'd', topic: '乙' },
  ]);
  check('同一 id 只留第一条（后写的当笔误）', dup.length === 1 && dup[0].topic === '甲', JSON.stringify(dup));

  const long = normalizeTopicCandidates([{ id: 'l', topic: '字'.repeat(TOPIC_CAP + 10) }]);
  check(`topic 超长截到 ${TOPIC_CAP} 字`, long[0].topic.length === TOPIC_CAP && long[0].topic === '字'.repeat(TOPIC_CAP));
  check('没写 why 时给空串（不写 undefined）', long[0].why === '');
}

section('readTopicCandidates：坏文件不炸面板');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-topic-'));
  const file = path.join(dir, TOPIC_CANDIDATES_FILE);
  check('文件名是 .topic-candidates.json', TOPIC_CANDIDATES_FILE === '.topic-candidates.json');
  check('文件不存在 → 空列表、无错误', (() => {
    const r = readTopicCandidates(dir);
    return r.candidates.length === 0 && !r.error;
  })());
  writeFileSync(file, JSON.stringify([{ id: 'a', topic: '环境与沙箱', why: 'x' }, { id: 'b' }]));
  check('读到合法建议、丢掉缺 topic 的', (() => {
    const r = readTopicCandidates(dir);
    return r.candidates.length === 1 && r.candidates[0].id === 'a' && r.candidates[0].topic === '环境与沙箱';
  })());
  writeFileSync(file, '[{ 坏 json');
  const bad = readTopicCandidates(dir);
  check('坏 JSON → 空列表 + 一句错误', bad.candidates.length === 0 && /JSON/.test(bad.error || ''));
  rmSync(dir, { recursive: true, force: true });
}

section('超预算：规则没命中时也给出可退场清单');
{
  const entries = [
    { id: 'a', key: 'a', type: 'fact', line: '沙箱后端不可用时用完全权限跑命令', date: '2026-12-01' },
    { id: 'b', key: 'b', type: 'fact', line: 'PowerShell 5.1 默认按 GBK 读无 BOM 文件', date: '2026-12-01' },
  ];
  const over = suggestArchives({ entries, bytes: 6000, budget: 5000 });
  check('超预算时把没命中的常驻条目补成候选', over.suggestions.length === 2);
  check('补进来的默认不勾', over.suggestions.every((s) => s.checked === false));
  check('来源标成 over-budget', over.suggestions.every((s) => s.source === 'over-budget'));
  check('分类落到「暂时不用」', over.suggestions.every((s) => s.category === '暂时不用'));
  check('overBudget 标记为 true', over.overBudget === true);
  const under = suggestArchives({ entries, bytes: 100, budget: 5000 });
  check('没超预算时不硬补候选', under.suggestions.length === 0 && under.overBudget === false);
  const mixed = suggestArchives({ entries: [{ id: 'c', key: 'c', type: 'fact', line: '这件事已修复', date: null }], bytes: 6000, budget: 5000 });
  check('规则命中与超预算补齐不重复', mixed.suggestions.length === 1 && mixed.suggestions[0].source !== 'over-budget');
}

section('接线：归类建议进 state、客户端渲染「让模型归类」');
{
  const panel = readFileSync(path.join(here, '..', 'src', 'panel.mjs'), 'utf8');
  check('panel.mjs 引了 readTopicCandidates/normalize', panel.includes('readTopicCandidates') && panel.includes('normalizeTopicCandidates'));
  check('buildMemoryState 返回 topicSuggestions', /topicSuggestions:\s*topicSugs/.test(panel));
  check('与现状相同的建议被过滤（应用后自然消失）', panel.includes("String(current ?? '') !== s.topic"));
  check('坏文件错误也回给客户端', panel.includes('topicSuggestionsError: topicFile.error'));
  const client = readFileSync(path.join(here, '..', 'client', 'client.js'), 'utf8');
  check('客户端读 state.topicSuggestions', client.includes('state.topicSuggestions'));
  check('分组头有「让模型归类」', client.includes("'让模型归类'"));
  check('提示词指向 .topic-candidates.json', client.includes('.topic-candidates.json'));
  check('提示词写明"只写建议、不改条目"', client.includes('只写这一个文件，不要改条目'));
  check('应用走既有 op:topic（不新开写库路径）', client.includes('doTopic(e.id, s.topic)'));
  check('建议行只有「点一下应用」一个入口', client.includes('模型建议：') && client.includes('suggestionRow'));
}

section('「暂不归档」：dismissed 三路都过滤、计数如实');
{
  const entries = [
    { id: 'due', line: '普通结论', verifyWhen: '2026-12-01', overdueDays: 6 },
    { id: 'man', line: '普通结论' },
    { id: 'other', line: '普通结论' },
    { id: 'keep', line: '截至 1 月 快照' },
  ];
  const input = { entries, bytes: 9000, budget: 5000, manual: [{ id: 'man', why: '模型觉得可以退' }] };
  const base = suggestArchives(input);
  check('基线：规则 / 手动 / 超预算补齐 都会出现', base.suggestions.some((s) => s.id === 'due') && base.suggestions.some((s) => s.id === 'man') && base.suggestions.some((s) => s.id === 'other'));
  check('没忽略时 dismissedCount 为 0', base.dismissedCount === 0);

  const noDue = suggestArchives({ ...input, dismissed: ['due'] });
  check('忽略规则命中的 → 摘要里没有它', !noDue.suggestions.some((s) => s.id === 'due') && noDue.dismissedCount === 1);
  const noMan = suggestArchives({ ...input, dismissed: ['man'] });
  check('忽略手动候选 → 手动通道也跳过它', !noMan.suggestions.some((s) => s.id === 'man'));
  const noOther = suggestArchives({ ...input, dismissed: ['other'] });
  check('忽略超预算补齐的 → 补齐通道也跳过它', !noOther.suggestions.some((s) => s.id === 'other'));
  const noSnap = suggestArchives({ ...input, dismissed: ['keep'] });
  check('忽略中置信快照 → 也不出现', !noSnap.suggestions.some((s) => s.id === 'keep'));
  check('忽略不影响 totals.count 之外的字段口径（savedBytes 0）', suggestArchives({ ...input, dismissed: ['due', 'man', 'other', 'keep'] }).totals.count === 0);

  check('normalizeDismissedSuggestions：只认字符串 id、去重、去空白', JSON.stringify(normalizeDismissedSuggestions([' a ', 'a', '', 42, null, 'b'])) === JSON.stringify(['a', 'b']));
  check('normalizeDismissedSuggestions：{ids:[...]} 也认', JSON.stringify(normalizeDismissedSuggestions({ ids: ['x', 'x'] })) === JSON.stringify(['x']));
  check('normalizeDismissedSuggestions：非数组 → []', normalizeDismissedSuggestions('nope').length === 0);
}

section('readDismissedSuggestions / writeDismissedSuggestions');
{
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-dismissed-'));
  try {
    check('文件不存在 → 空清单、无 error', (() => { const r = readDismissedSuggestions(dir); return r.ids.length === 0 && !r.error; })());
    const saved = writeDismissedSuggestions(dir, ['a', ' a ', 'b', 42, '']);
    check('写的时候清洗 + 去重', JSON.stringify(saved) === JSON.stringify(['a', 'b']));
    check('落盘的是可读 JSON（数组）', JSON.parse(readFileSync(path.join(dir, DISMISSED_SUGGESTIONS_FILE), 'utf8')).join(',') === 'a,b');
    check('读回来一致', JSON.stringify(readDismissedSuggestions(dir).ids) === JSON.stringify(['a', 'b']));
    writeFileSync(path.join(dir, DISMISSED_SUGGESTIONS_FILE), '{ 坏 json');
    const bad = readDismissedSuggestions(dir);
    check('坏文件：空清单 + error（不抛、不 500）', bad.ids.length === 0 && typeof bad.error === 'string' && bad.error.includes(DISMISSED_SUGGESTIONS_FILE));
    const cleared = writeDismissedSuggestions(dir, []);
    check('清空写成 []（恢复建议）', cleared.length === 0 && JSON.stringify(readDismissedSuggestions(dir).ids) === '[]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

section('接线：暂不归档 / 恢复 的 state 与客户端');
{
  const panel = readFileSync(path.join(here, '..', 'src', 'panel.mjs'), 'utf8');
  check('panel.mjs 读忽略清单并传给 suggestArchives', panel.includes('readDismissedSuggestions(L.root)') && panel.includes('dismissed: dismissed.ids'));
  check('ACTION_OPS 白名单有 dismiss-suggestions / restore-suggestions', /ACTION_OPS\s*=\s*\[[^\]]*'dismiss-suggestions'/.test(panel) && /ACTION_OPS\s*=\s*\[[^\]]*'restore-suggestions'/.test(panel));
  check('两个新 op 都不要求单条 id', panel.includes("usesIdList = op === 'batch' || op === 'dismiss-suggestions'") && panel.includes("op !== 'restore-suggestions'"));
  check('忽略清单走独立文件（不混进候选文件）', DISMISSED_SUGGESTIONS_FILE !== MANUAL_CANDIDATES_FILE && panel.includes('DISMISSED_SUGGESTIONS_FILE'));
  const client = readFileSync(path.join(here, '..', 'client', 'client.js'), 'utf8');
  check('客户端有「暂不归档」按钮文案', client.includes("'暂不归档'") && client.includes('暂不归档失败'));
  check('客户端发 op:dismiss-suggestions（ids 数组）', client.includes("op: 'dismiss-suggestions'") && client.includes("op: 'restore-suggestions'"));
  check('建议区默认收起、可点开', client.includes("isOpen('suggest', false)") && client.includes("toggleSection('suggest', false)"));
  check('有已忽略时的「恢复已忽略的 N 条」入口', client.includes('恢复已忽略的 ${dismissedCount} 条'));
  check('行内按钮用 stop(ev) 防触发行 label 的 checkbox', client.includes('dismissSuggestion(s.id)') && /dismissSuggestion = \(id\)/.test(client));
}

/* ------------------------------------------------------------- 汇总 */
console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
