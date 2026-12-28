#!/usr/bin/env node
/**
 * peer 范围契约测试 —— 我们声明的宿主 peer，必须覆盖**声称支持的内核版本**。
 *
 * 两条真踩过的语义化版本事实：
 *   ① **caret 跨不过 minor**：`^0.1.2-rc.1` = `>=0.1.2-rc.1 <0.2.0-0`，对 `0.2.0-rc.2` 判 false。
 *   ② **预发布版本的 tuple 规则**：一个带预发布的内核版本，只被**同一 `[major,minor,patch]`
 *      且自带预发布标签**的比较器接纳（`includePrerelease: false` 时）。
 *      于是 `>=0.1.2-rc.1 <0.3.0` 的 tuple 是 0.1.2，在**不认预发布的检查器**下对
 *      0.1.7-rc.2 / 0.2.0-rc.2 全判 false。
 *
 * ⚠️ **但别把这条说成"官方版静默不加载就是 peer 造成的"**（2026-10-01 代码审查纠正的因果）：
 *   DSH 真实的启动期预检**两代内核都用 `{ includePrerelease: true }`**
 *   （0.1.7-rc.2：`@deepseek-ai/dsh-app-boot/lib/index.js:300`；0.2.0-rc.2 从它自己的 `app.asar`
 *   解出来核过，同一行、同一选项），所以旧范围 `>=0.1.2-rc.1 <0.3.0` 在**真预检下两边都能过**。
 *   那次"官方版没加载"后来的结论是**我测错了**（搜了压缩的会话文件），不是 peer 的锅。
 *   后来一度写成逐条线 `^0.1.7-rc.1 || ^0.2.0-rc.1`（防御性收窄，排除 0.1.6 及更早）；
 *   **2026-12-14 起改成开放上界 `>=0.1.7-rc.1`**：逐线 caret 把 0.3 整条线挡在外面，
 *   用户在升级管家面板里选 0.3 时会看到本插件"无解（内核不支持）"—— 那是误报，不是内核真拒载。
 *   **2026-12-28 起改成 `>=0.2.3`**：三个路由都加了 DSH 的路由准入（`auth: 'required'`，
 *   0.2.3 起有），所以放弃更早的宿主；仍只写下限、不写上限。
 *
 * ⚠️ 真正该记住的差别（两条内核线**失败语义不同**，见 docs/design.md）：
 *   · 0.1.7 线把 peer 范围当**建议**：不匹配只写一行 `[desktop] compatibility warning: …`（app-boot:323-332），**插件照常加载**；
 *   · 0.2.x 线上，预检把不匹配升级成**deny** → 整行 `disabled`（stderr 只留 `disabling profile plugin …`）。
 *   所以在 0.2.x 线上 peer 是一道**硬闸门**：将来 0.3.x 内核一到、范围没跟上，我们会**整行静默消失**。
 *   → 发版检查表里要留一条"内核抬 minor 先复核 peer 范围"。
 *
 * 两层检查：
 *   ① **静态**（永远跑、零依赖）：只写一个 `>=` 下界、不写 `<` 上界；下界就是 `>=0.2.3`；
 *      不接受单条 `^0.x`（caret 跨不过 minor）。
 *   ② **语义**（装了 semver 才跑，否则 SKIP；`DSH_REQUIRE_SEMVER=1` 时 SKIP 变失败）：只钉
 *      `includePrerelease: true`（内核真预检就是这么调的），外加 vendor 配对、版本边界、
 *      开放上界的代价（1.0.0 也会被收下）。
 *      semver 来源：`DSH_SEMVER_DIR`（含 semver 的 node_modules），否则 `import('semver')`。
 *      本机跑全量：`DSH_SEMVER_DIR=D:\idea2023\ai\.dbg\peercheck\node_modules npm test`
 *
 * 跑：node test/peer-range-tests.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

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
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 声称支持的内核版本 —— 开放上界后这里是"至少覆盖这些"，不是"只覆盖这些"。 */
const SUPPORTED_HOSTS = ['0.2.3', '0.2.4', '0.3.0-rc.1', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0'];

/** 两个内核各自配套的 vendor 版本（问 npm 得到：0.1.7-rc.2 与 0.2.0-rc.2 都要 ~4.0.4 / ~3.18.4）。 */
const VENDOR_HOSTS = [
  ['@deepseek-ai/cordis', '4.0.4'],
  ['@deepseek-ai/schemastery', '3.18.4'],
];

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const peers = pkg.peerDependencies ?? {};
const dshPeers = Object.entries(peers).filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'));

const tupleOf = (host) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(host);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : host;
};
const hasPrereleaseComparatorFor = (range, tuple) =>
  new RegExp(`${tuple.replace(/\./g, '\\.')}-[0-9A-Za-z][0-9A-Za-z.-]*`).test(range);

/* ------------------------------------------------ ① 静态护栏（零依赖，永远跑） */

section('静态护栏：peer 范围的写法');
{
  check('确实声明了 @deepseek-ai/dsh* 的 peer', dshPeers.length > 0, `找到 ${dshPeers.length} 条`);

  // 单条 `^0.x` 跨不过 minor；要覆盖多条线就写成 `||` 并联、每条线一个**带预发布**的 caret。
  const caretOnly = dshPeers.filter(([, range]) => /^\^0\./.test(range.trim()) && !range.includes('||'));
  check(
    '不是"单条 `^0.x`"（caret 跨不过 minor；跨线要用 `||` 并联）',
    caretOnly.length === 0,
    caretOnly.map(([n, r]) => `${n}@${r}`).join(', '),
  );

  // 开放上界：只写下界、不写上界（2026-12-14 定，见 docs/design.md）。
  // 旧写法是"逐条线 caret 并联"，它要求每条线都带自己的预发布比较器；改成开放上界后，
  // 护栏换成"只有一个 >= 下界、没有 < 上界"，否则内核抬 minor 时整行会被静默禁用。
  const withUpper = dshPeers.filter(([, range]) => range.includes('<'));
  check('开放上界：不写 `<` 上界', withUpper.length === 0, withUpper.map(([n, r]) => `${n}@${r}`).join(', '));
  const noLower = dshPeers.filter(([, range]) => !/^>=/.test(range.trim()));
  check('只用一个 `>=` 下界（不并联、不用 caret）', noLower.length === 0, noLower.map(([n, r]) => `${n}@${r}`).join(', '));
  const wrongLower = dshPeers.filter(([, range]) => range.trim() !== '>=0.2.3');
  check('下限是 >=0.2.3（路由准入 auth:\'required\' 从 0.2.3 起）', wrongLower.length === 0, wrongLower.map(([n, r]) => `${n}@${r}`).join(', '));
  check('engines.dsh 也是 >=0.2.3', pkg.engines?.dsh === '>=0.2.3', String(pkg.engines?.dsh));

  const mem = fs.readFileSync(path.join(root, 'bin', 'mem.mjs'), 'utf8');
  const v = /const VERSION = '([^']+)'/.exec(mem);
  check('package.json 版本与 bin/mem.mjs 的 VERSION 一致', !!v && v[1] === pkg.version, `package.json=${pkg.version} mem.mjs=${v ? v[1] : '?'}`);
}

/* --------------------------------------- ② 语义检查（需要 semver，否则 SKIP） */

const require_ = createRequire(import.meta.url);

async function loadSemver() {
  const dir = process.env.DSH_SEMVER_DIR;
  if (dir) {
    for (const p of [path.join(dir, 'semver'), path.join(dir, 'node_modules', 'semver'), dir]) {
      try {
        return require_(p);
      } catch {
        /* 继续试下一个候选 */
      }
    }
  }
  try {
    return (await import('semver')).default;
  } catch {
    return null;
  }
}

const semver = await loadSemver();

if (!semver) {
  // ⚠️ 静默 SKIP 是个盲区：零依赖环境里"语义那一半"等于没跑，而测试仍然全绿。
  // 发版自检时要 `DSH_REQUIRE_SEMVER=1`，让"缺 semver"变成一条失败（而不是悄悄跳过）。
  if (process.env.DSH_REQUIRE_SEMVER) {
    check('DSH_REQUIRE_SEMVER=1 时必须装得上 semver（发版自检不允许 SKIP）', false,
      '设 DSH_SEMVER_DIR 指向含 semver 的 node_modules');
  } else {
    console.log('\nSKIP 语义检查：没找到 semver（设 DSH_SEMVER_DIR 指向含 semver 的 node_modules，或在有 semver 的环境跑）');
  }
} else {
  section('语义检查：semver.satisfies(host, range, { includePrerelease: true })');
  // 只钉 includePrerelease=true 这一种模式：内核真预检就是这么调的
  // （`dsh-app-boot` 的 `evaluatePluginCompatibility` 传的是 `{ includePrerelease: true }`）。
  // 旧版这里连 false 一起钉，是"怕遇到没开预发布的检查器"；改成开放上界后，
  // false 模式下预发布宿主天然不满足 —— 那不是我们的错，也就不该在这里钉死。
  for (const host of SUPPORTED_HOSTS) {
    for (const [name, range] of dshPeers) {
      check(
        `${name} 覆盖 ${host}`,
        semver.satisfies(host, range, { includePrerelease: true }),
        `${range} 不满足 ${host}`,
      );
    }
  }

  section('vendor 配对与边界/因果对照');

  for (const [name, host] of VENDOR_HOSTS) {
    check(`${name} 覆盖两个内核配套的 ${host}`, semver.satisfies(host, peers[name] ?? '', { includePrerelease: true }), `${peers[name]} 不满足 ${host}`);
  }

  const ourRange = dshPeers[0]?.[1] ?? '';
  const ok = (host, range = ourRange, includePrerelease = true) => semver.satisfies(host, range, { includePrerelease });
  check('覆盖 0.2.3 正式版与 0.2.4', ok('0.2.3') && ok('0.2.4'));
  check('覆盖 0.3.0-rc.1 / 0.3.0-rc.4 / 0.4.0-rc.1（上界敞开）', ok('0.3.0-rc.1') && ok('0.3.0-rc.4') && ok('0.4.0-rc.1'));
  check('覆盖 0.4.0 正式版', ok('0.4.0') === true);
  check('排除更早的线：0.2.2-rc.5 / 0.1.7-rc.2 / 0.1.6', ok('0.2.2-rc.5') === false && ok('0.1.7-rc.2') === false && ok('0.1.6') === false);
  check('已知的代价：开放上界也会收下 1.0.0（真到 1.0 需人工复核）', ok('1.0.0') === true);
  check('下限 0.2.3 的预发布不承诺（0.2.3-alpha.2 不满足）', ok('0.2.3-alpha.2') === false);

  // 被纠正的因果，钉在这里防复发：**真预检开了 includePrerelease**，所以旧范围其实能过
  // （说"官方版静默不加载 = peer 的锅"是错的 —— 那次是测错了）。
  const oldHosts = ['0.1.7-rc.2', '0.2.0-rc.2', '0.2.2-rc.5'];
  check(
    '对照（真相）：`>=0.1.2-rc.1 <0.3.0` 在 includePrerelease=true 下三种宿主全**满足**（所以它不是那次不加载的原因）',
    oldHosts.every((h) => semver.satisfies(h, '>=0.1.2-rc.1 <0.3.0', { includePrerelease: true }) === true),
  );
  check(
    '对照：`^0.1.2-rc.1` 在 includePrerelease=false 下不满足 0.2.0-rc.2（tuple 规则，caret 跨不过 minor）',
    semver.satisfies('0.2.0-rc.2', '^0.1.2-rc.1', { includePrerelease: false }) === false,
  );
  check(
    '对照：`>=0.1.2-rc.1 <0.3.0` 在 includePrerelease=false 下三种宿主全不满足（换个没开预发布的检查器就会踩）',
    oldHosts.every((h) => semver.satisfies(h, '>=0.1.2-rc.1 <0.3.0', { includePrerelease: false }) === false),
  );
}

/* ------------------------------------------------------------- 汇总 */

console.log(`\n${pass} 通过 / ${fail} 失败${semver ? '' : '（语义检查已 SKIP）'}`);
if (fail) {
  console.log('\n失败项：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
