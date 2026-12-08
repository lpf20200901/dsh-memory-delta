/**
 * `mem stats` 的体检口径 —— 命令行只是一个壳，真正要钉死的是 `computeStats()`：
 * 它报的字节必须与注入同源（同一份 injectPayload），各层条数、到期数、可归档候选、
 * 主题分布都得对得上，否则"看一眼家底"就会给出错的数字。
 *
 * 跑：node test/stats-tests.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { computeStats, createEntry, ensureLayout, promoteEntry } from '../bin/mem.mjs';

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-stats-'));
const L = ensureLayout(root, { create: true });

// 造一个可预期的库：2 条事实（同主题）+ 1 条决策（另一主题）+ 1 条还在收件箱
const f1 = createEntry(L, { type: 'fact', conclusion: '这条已实测验证完毕，看完就删掉。', topic: '主题甲' });
promoteEntry(L, f1.id);
const f2 = createEntry(L, { type: 'fact', conclusion: '第二条事实：沙箱里 npm.cmd 才是能跑的那个。', topic: '主题甲' });
promoteEntry(L, f2.id);
const d1 = createEntry(L, { type: 'decision', conclusion: '归档类别只看退场理由，不看时间新旧。', topic: '主题乙' });
promoteEntry(L, d1.id);
createEntry(L, { type: 'fact', conclusion: '还在收件箱里等确认的一条。' });

section('computeStats：空库与有库');
const empty = computeStats(fs.mkdtempSync(path.join(os.tmpdir(), 'mem-stats-empty-')));
check('空库不抛', empty && typeof empty === 'object');
check('空库字节为 0', empty.bytes === 0, `got ${empty.bytes}`);
check('空库各层为 0', empty.where.facts === 0 && empty.where.inbox === 0);
check('空库无候选', empty.candidates.count === 0);
check('空库默认预算 3072', empty.budget === 3072, `got ${empty.budget}`);

const s = computeStats(root);
check('有库字节 > 0', s.bytes > 0, `bytes=${s.bytes}`);
check('有库不超预算', s.over === false && s.overBy === 0);
check('常驻条数 = 3', s.active === 3, `active=${s.active}`);
check('事实 2 / 决策 1', s.where.facts === 2 && s.where.decisions === 1, JSON.stringify(s.where));
check('收件箱 1', s.where.inbox === 1, `inbox=${s.where.inbox}`);
check('归档 0', s.where.archive === 0);
// 收件箱里的候选 status 也是 active（"active" 只表示没退场，不区分层）
check('status 口径：active 4 条（含收件箱那条）', s.status.active === 4, JSON.stringify(s.status));
check('到期 0', s.due === 0 && s.overdue === 0);

section('主题分布');
check('两个主题', s.topics.length === 2, JSON.stringify(s.topics));
check('条数多的排前面', s.topics[0].topic === '主题甲' && s.topics[0].count === 2, JSON.stringify(s.topics));
check('主题乙 1 条', s.topics[1].topic === '主题乙' && s.topics[1].count === 1);

section('可归档候选（与面板同一套判据）');
check('至少 1 条候选', s.candidates.count >= 1, `count=${s.candidates.count}`);
check('候选里有"已…验证"那条', s.candidates.checked >= 1, `checked=${s.candidates.checked}`);
check('savedBytes 是非负数', Number.isInteger(s.candidates.savedBytes) && s.candidates.savedBytes >= 0);

section('预算与 JSON');
const tight = computeStats(root, { budget: 1 });
check('预算 1 字节时报超支', tight.over === true && tight.overBy > 0, `overBy=${tight.overBy}`);
check('显式预算覆盖默认值', tight.budget === 1);
const roundTrip = JSON.parse(JSON.stringify(s));
check('JSON 往返不丢字段', JSON.stringify(roundTrip) === JSON.stringify(s));
check('JSON 里没有 undefined', !JSON.stringify(s).includes('undefined'));

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) {
  console.log(failures.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
}
