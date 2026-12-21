#!/usr/bin/env node
// move-jobs.mjs —— 搬家建任务走本地路由（零模型算力）
//
// 2026-11-23 立。以前建 17 条要用 schedule_create：17 段 prompt 全文进工具参数（按输出
// 4 元/M 计，约 0.019 元）＋17 条回执 20k 又按未命中买一遍（约 0.024 元）。现在改成
// 插件 lib/jobs-build.mjs 在 3080 挂的本地路由，读 slim 清单直接调 ctx.schedule。
//
// 用法：
//   node tools/move-jobs.mjs --go          # 建 + 核一条命令（搬家标准动作；省到 1 轮）
//   node tools/move-jobs.mjs --check        # 只看清单会建什么（dryRun，不建）
//   node tools/move-jobs.mjs               # 只建（默认清单 = out/tmp/ 最新 jobs-slim-*）
//   node tools/move-jobs.mjs --manifest out/tmp/jobs-slim-YYYYMMDD-HHMM.json --session session-xxxx
//
// 前 5 请求口径不变；这一步现在是 1 次 bash，不再有模型往返。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = process.env.DSH_HOME || join(homedir(), '.dsh');
const PROJ = path.join(HOME_DIR, 'pbyugujia');
const argv = process.argv.slice(2);
const flag = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};

function latestManifest() {
  const dir = path.join(ROOT, 'out', 'tmp');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^jobs-slim-.*\.json$/.test(f)) : [];
  if (!files.length) return '';
  files.sort();
  return path.join('out', 'tmp', files[files.length - 1]);
}

// 2026-12-03 加（新窗默认 cwd 是 DSH workspace，`--manifest out/tmp/...` 会被当成 workspace 下的文件）：
// 相对路径一律按 pbyugujia 根解析；绝对路径原样；只给文件名时补 out/tmp/。
function manifestCandidates(p) {
  if (!p || p === true) return [];
  if (path.isAbsolute(p)) return [p];
  const out = [path.resolve(PROJ, p), path.resolve(ROOT, p), path.resolve(process.cwd(), p)];
  if (!String(p).includes('/')) out.push(path.join(PROJ, 'out', 'tmp', p));
  return out;
}

function manifestAbs(p) {
  const cands = manifestCandidates(p);
  const hit = cands.find((c) => fs.existsSync(c));
  if (hit) return hit;
  console.error(`✗ 找不到清单：${p}`);
  for (const c of cands) console.error(`    试过：${c}`);
  console.error('  传绝对路径，或只给文件名（会在 out/tmp/ 里找）。');
  process.exit(2);
}

function currentSession() {
  const env = process.env.DSH_SESSION_ID || process.env.DSH_SESSION || '';
  if (env.startsWith('session-')) return env;
  // 兜底：读引擎的调度库，找出最近写入的那条任务属于哪个会话
  try {
    const p = path.join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'schedule.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const rows = Object.values(j.tables?.tasks || {});
    rows.sort((a, b) => String(b.record?.updatedAt || '').localeCompare(String(a.record?.updatedAt || '')));
    for (const r of rows) if (String(r.sessionId || '').startsWith('session-')) return r.sessionId;
  } catch { /* 读不到就走参数 */ }
  return '';
}

const go = Boolean(flag('go', false));   // 建完同一条命令里立刻核，少一轮就少一次注入税
const dry = Boolean(flag('check', false)) && !go;
const verify = Boolean(flag('verify', false)) || go;
const verifyOnly = Boolean(flag('verify-only', false));
const handoverOnly = Boolean(flag('handover-only', false));
const leftoversOnly = Boolean(flag('leftovers-only', false));
// 2026-12-03 用户定：给搬家代码时要带上「为什么搬」——新窗照字面核，不用猜
const moveReason = String(flag('reason', '') || '').trim();
const handover = Boolean(flag('handover', false)) || go;   // 搬家默认连交付自检一起做
const manifest = flag('manifest', '') || latestManifest();
// 2026-11-26 踩过：--session 常只给 8 位（搬家习惯），改绑就把截断号写进了三处绑定文件。
// 现在只要给的是环境会话号的前缀，自动升成全号。
const sessionRaw = flag('session', '') || currentSession();
const envFull = process.env.DSH_SESSION_ID || process.env.DSH_SESSION || '';
const session = sessionRaw && envFull.startsWith(sessionRaw) ? envFull : sessionRaw;
// 2026-11-24 加（用户「现在就做」）：一条命令把仪式收全——旧窗快照 → 建 → 核 → 改绑 → 记账 → thread。
const fromSession = flag('from', '');            // 旧窗前 8 位；给了才导快照、才记账
const noFinish = Boolean(flag('no-finish', false));   // 只建不记账（排障用）
const finishOnly = Boolean(flag('finish-only', false)); // 脚本已建完，只补记账＋thread

const force = Boolean(flag('force', false));      // 本会话已齐也照样再建一遍（排障用）

// 2026-11-26 加：以前没有 --help，`--help` 被当无参跑＝真建了 13 条，
// 重跑 --go 又建一遍、本窗翻成 26 条。现在 --help 只打印用法就退。
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`用法（不带参数的默认行为是「直接建」，别拿 --help 试水）：
  node tools/move-jobs.mjs --go [--from <旧窗8位>]   建＋核＋改绑＋记账，一条收全（搬家标准动作）
  node tools/move-jobs.mjs --check                   dryRun：只看清单会建什么
  node tools/move-jobs.mjs --verify-only             只核：条数／正文逐字／会话号
  node tools/move-jobs.mjs --handover-only           只做改绑＋交付自检
  node tools/move-jobs.mjs --finish-only --from X    只补记账＋thread
  通用：--manifest <清单> --session <session-xxxx> --force（已齐也重建）--no-finish`);
  process.exit(0);
}

// 2026-11-29 加（48abaa38 踩过：旧窗里跑 --go，13 条建回原窗成 26 条，四项核还全绿）：
// --from 只是快照来源，目标窗口永远是「命令运行的这个会话」。两者相同＝原地重建，不是搬家。
// 与 --force 无关：--force 只表示「本会话已齐也重建」，绕不过「换窗」这件事。
if (fromSession && sidShort(fromSession) === sidShort(session)) {
  console.error(`旧窗就是当前窗口（${sidShort(fromSession)}）：--from 和当前会话相同，只会原地重建，不是搬家。`);
  console.error('要搬家：先开一个新窗口，在新窗里跑同一条命令。要原地重建：去掉 --from（只建不记账）。');
  process.exit(2);
}

if (!manifest) { console.error('没有清单：out/tmp/jobs-slim-*.json'); process.exit(2); }
// 2026-12-03：绝对路径交给 3080 路由，服务端不用再猜 cwd
const manifestFile = manifestAbs(manifest);
if (!session) { console.error('没有会话号：传 --session session-xxxxxxxx'); process.exit(2); }

// 只校验：不建、不发请求（搬完复核、或平时想看一眼条数都用它）
// 只看本窗花了多少（搬家后复盘用，不写盘）
if (argv.includes('--cost-only')) {
  const cb = costBreakdown(session);
  console.log(cb ? `本窗 ${cb.n} 请求 / ${cb.cost.toFixed(4)} 元｜均未命中 ${cb.avgMiss}｜最大 ${cb.maxMiss}（第 ${cb.maxIdx} 个）` : '没量到（今天没有这家窗的用量记录）');
  process.exit(0);
}
if (verifyOnly) { const r = verifyCounts(session, manifest); process.exit(r.ok ? 0 : 1); }
if (handoverOnly) { await printHandover(session); process.exit(0); }
if (leftoversOnly) { if (!fromSession) { console.error('--leftovers-only 要带 --from <旧窗8位>'); process.exit(2); } reportLeftovers(fromSession, manifest); process.exit(0); }
// 2026-12-02 加（b852d1f9 踩过）：清单 0 条时 --go 照样建 0 条、照样收尾，还提示
// 「旧窗还有 active——跑完这条就关旧窗」。关窗走 session-stop 会批量删该会话任务，
// 清单却没内容可回档（15:48 那次 0 条清单 + 关旧窗，旧窗任务就没了）。
// 闸两条：① 清单为空 → 不建不收尾；② 清单条数 < 旧窗 active → 不建，先补清单（--force 才放行）。
function oldActiveCount(from) {
  try {
    const store = JSON.parse(fs.readFileSync(
      path.join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'schedule.json'),
      'utf8',
    ));
    const rows = Object.values(store.tables?.tasks || {});
    const norm = (s) => String(s || '').replace(/^session-/, '').slice(0, 8);
    const want = norm(from);
    return rows.filter((r) => r.status === 'active' && norm(r?.target?.sessionId || r?.sessionId) === want).length;
  } catch { return -1; }
}

if (!dry && !verifyOnly) {
  const jobs = JSON.parse(fs.readFileSync(manifestAbs(manifest), 'utf8'));
  if (!Array.isArray(jobs) || jobs.length === 0) {
    console.error('✗ 清单是 0 条：不建、不记账、不做收尾。');
    if (fromSession) {
      const n = oldActiveCount(fromSession);
      if (n > 0) console.error(`  旧窗 ${sidShort(fromSession)} 还有 ${n} 条 active——关窗会批量删掉它们、且这份清单没内容可回档。先跑 move-prep 生成非空清单，或确认要砍再加 --force。`);
    }
    process.exit(2);
  }
  if (fromSession && !force) {
    const oldN = oldActiveCount(fromSession);
    if (oldN > jobs.length) {
      console.error(`✗ 清单 ${jobs.length} 条 < 旧窗 active ${oldN} 条：这样建完再关窗会丢 ${oldN - jobs.length} 条。`);
      console.error('  先补清单（move-prep --from <旧窗8位>）再搬；确实只搬一部分加 --force。');
      process.exit(2);
    }
  }
}

// 补收尾：任务已建好、只补「记账＋thread」时用（脚本跑到一半断了也能接上）
if (finishOnly) {
  if (!fromSession) { console.error('--finish-only 要带 --from <旧窗8位>'); process.exit(2); }
  await finishRitual(fromSession, session, null);
  process.exit(0);
}

// 幂等闸（2026-11-26 加）：同一份清单重跑 --go 不该把本窗翻倍。
// 齐了就跳过建、直接核＋改绑＋记账；已有重复就停下报出来，别叠第三遍。
if (!dry && !force) {
  const have = sessionTitles(session);
  if (have) {
    const jobs = JSON.parse(fs.readFileSync(manifestAbs(manifest), 'utf8'));
    const cnt = new Map();
    for (const h of have) cnt.set(h.title, (cnt.get(h.title) || 0) + 1);
    const dupes = jobs.filter((j) => (cnt.get(j.title) || 0) > 1).map((j) => j.title);
    if (dupes.length) {
      console.error(`⚠ 本会话已有重复任务（同一标题 >1 条）：${dupes.slice(0, 3).join('、')}${dupes.length > 3 ? ` 等 ${dupes.length} 组` : ''}`);
      console.error('  先清重复再跑；确要再建一遍加 --force。');
      process.exit(3);
    }
    if (jobs.every((j) => cnt.get(j.title) === 1)) {
      console.log(`本会话已有 ${jobs.length} 条，跳过建。注意：--force 只会在本窗再建一遍，不会换窗；真搬家请在新窗跑。`);
      const r = verifyCounts(session, manifest);
      if (r.block) process.exit(1);
      if (handover) await printHandover(session);
      if (!noFinish && fromSession) await finishRitual(fromSession, session, r.ok);
      process.exit(0);
    }
  }
}

// 硬闸：关旧窗前先导快照（11-15 丢过 19 条任务）。导 0 条不等于丢——清单在就能重建。
if (moveReason) {
  console.log('── 为什么搬 ──');
  console.log('  ' + moveReason);
} else {
  console.log('── 为什么搬 ──');
  console.log('  ⚠ 没带 --reason：新窗只能靠原话猜。旧窗给代码时补一句「超额／水位／成本线哪条」。');
}
if (!dry && fromSession) snapshotOld(fromSession);

const body = { sessionId: session, manifest: manifestFile, dryRun: dry };
// 2026-11-23：主路径换成 jobs-build-2（老路径的 handler 会握死 ctx，报 inactive context）；
// 老路径留作兜底，插件还是旧版时也能跑。
const URLS = [
  'http://127.0.0.1:3080/dsh-pbyugujia/jobs-build-2',
  'http://127.0.0.1:3080/dsh-pbyugujia/jobs-build',
];

let out = { ok: false, error: '未调用' };
for (const url of URLS) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const got = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (got.ok) { out = got; break; }
    // 只有「路由不存在」才换下一条（404；静态兜底对 POST 回 405）；业务报错直接报出来
    if (res.status === 404 || res.status === 405) { out = got; continue; }
    out = got; break;
  } catch (error) {
    out = { ok: false, error: String(error?.message || error) };
  }
}

if (!out.ok) {
  console.error('建任务失败：', out.error || JSON.stringify(out.errors || out));
  process.exit(1);
}
console.log(`${dry ? '试跑' : '已建'} ${out.count} 条｜清单 ${manifestFile}｜会话 ${session.slice(0, 16)}`);
for (const c of out.created) {
  // 试跑时插件只回 title+rrule（scheduledAt 要等真建才有），把 rrule 摊成一行打出来
  const timing = c.rrule ? c.rrule.replace(/\n/g, ' | ') : (c.scheduledAtLocal ? `→ ${c.scheduledAtLocal}` : '');
  console.log('  ·', c.title, timing ? `— ${timing}` : '');
}
if (out.errors?.length) { console.error('失败：', JSON.stringify(out.errors)); process.exit(1); }

let verifyOk = null;   // 收尾要按真实核验结果写，不能无论跑没跑都写「四项绿」
if (verify) {
  const r = verifyCounts(session, manifest);
  verifyOk = r.ok;
  // 本窗自己不齐＝真错，不记账；旧窗还响＝正常，只警告，收尾照做（否则一条命令走不到底）。
  if (r.block) { console.error('✗ 本窗不齐：先修，不记账。'); process.exit(1); }
}
// 2026-12-03 加（用户：把搬家做成规矩流程，不要每次乱想）：建完自动把旧窗残留的
// 「暂停/未启用的同名单」列出来并落 JSON——agent 照单删（schedule_edit delete），
// 不用自己翻 store、比备份、判断哪条是副本。只列 paused/inactive 且标题在清单里的，
// active 一条不碰（那是真双挂，得人看）。
let leftovers = null;
if (!dry && fromSession) {
  leftovers = reportLeftovers(fromSession, manifest);
}
if (handover) await printHandover(session);
if (dry) {
  printFinishPreview(fromSession, session);
} else if (!noFinish && fromSession) {
  await finishRitual(fromSession, session, verifyOk);
} else if (!fromSession) {
  console.log('（没给 --from：跳过旧窗快照与记账；要一条收全就带 --from <旧窗8位>）');
}


// 旧窗残留：同名的 paused/inactive 副本（搬家后清掉，免以后一恢复就双跑）
function reportLeftovers(from, manifestPath) {
  const norm = (s) => String(s || '').replace(/^session-/, '').slice(0, 8);
  const want = norm(from);
  const titles = new Set(JSON.parse(fs.readFileSync(manifestAbs(manifestPath), 'utf8')).map((j) => j.title));
  let rows = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(HOME_DIR, 'storages', 'schedule.json'), 'utf8'));
    rows = j.tables?.tasks || {};
  } catch { return null; }
  const hit = Object.entries(rows)
    .filter(([, r]) => norm(r?.target?.sessionId || r?.sessionId) === want)
    .filter(([, r]) => (r.status === 'paused' || r.status === 'inactive'))
    .filter(([, r]) => titles.has(r.record?.title))
    .map(([id, r]) => ({ id, title: r.record?.title, status: r.status }));
  const activeSame = Object.entries(rows)
    .filter(([, r]) => norm(r?.target?.sessionId || r?.sessionId) === want)
    .filter(([, r]) => r.status === 'active' && titles.has(r.record?.title))
    .map(([id, r]) => ({ id, title: r.record?.title }));

  if (!hit.length && !activeSame.length) {
    console.log('── 旧窗残留 ──');
    console.log('  0 条：旧窗没有同名副本，不用清');
    return { cleaned: 0, activeSame: 0 };
  }
  const outFile = path.join(ROOT, 'out', 'tmp', `move-cleanup-${Date.now()}.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ from, at: new Date().toISOString(), remove: hit, activeSame }, null, 1));
  console.log('── 旧窗残留 ──');
  if (hit.length) {
    console.log(`  ${hit.length} 条同名副本（paused/inactive）：照单删，别留着——哪天有人恢复就是双跑`);
    for (const h of hit.slice(0, 15)) console.log(`   · ${h.id}｜${h.title}`);
    console.log(`  清单：${path.relative(ROOT, outFile)}`);
  }
  if (activeSame.length) console.log(`  ⚠ ${activeSame.length} 条同名且 active：这是真双挂，先关旧窗再核，别用这份清单删`);
  return { cleaned: hit.length, activeSame: activeSame.length, file: outFile };
}

/**
 * 本地校验，顶替原来的「搬家轻核」模型步骤（2026-11-23 用户问：轻核还要不要）。
 * 查三件：① 本会话 active 条数等于清单条数；② 别处没有 active（否则两边各响一次）；
 * ③ 打印本会话最早的下一条触发，人眼看一眼就是清单里该先到的那条。
 * 不查：rrule 的未来展开是否正确（建的时候 dryRun 已逐条打印，够用）。
 */
function verifyCounts(sessionId, manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestAbs(manifestPath), 'utf8'));
  const store = JSON.parse(fs.readFileSync(
    path.join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'schedule.json'),
    'utf8',
  ));
  const rows = Object.values(store.tables?.tasks || {});
  // 会话号有两处：新格式在 target.sessionId，老条目在顶层 sessionId
  const sidOf = (r) => r?.target?.sessionId || r?.sessionId || '';
  // --session 常只给前 8 位（搬家习惯）。先归一化成 8 位再比——直接 startsWith 会把
  // 「session-20f3…」和「20f309dc」判成两个窗（2026-11-24 实测踩到，全绿被误报成 ✗）。
  const normSid = (s) => String(s || '').replace(/^session-/, '').slice(0, 8);
  const same = (a, b) => { const x = normSid(a); const y = normSid(b); return Boolean(x && y && x === y); };
  const active = rows.filter((r) => r.status === 'active');
  const mine = active.filter((r) => same(sidOf(r), sessionId));
  const others = active.filter((r) => !same(sidOf(r), sessionId));
  const titles = new Set(mine.map((r) => r.record?.title));
  const missing = manifest.map((j) => j.title).filter((t) => !titles.has(t));
  // 正文逐字对账（2026-11-23 补）：条数齐 ≠ 正文齐。14:30 那次开工单少 11 条句尾「执行。」，
  // 只核条数查不出；19:00 单跑一道逐字，现在并进同一条命令，新窗不用再多一步。
  const promptOf = Object.fromEntries(mine.map((r) => [r.record?.title, String(r.record?.prompt ?? "")]));
  const promptDiff = manifest.filter((j) => promptOf[j.title] !== j.prompt).map((j) => j.title);
  const next = mine
    .map((r) => r.record?.scheduledAt)
    .filter(Boolean)
    .sort()[0];

  // 会话号核对：环境里的会话号与传入的一致才算「真核过」，防止核了个错的窗
  const envSession = process.env.DSH_SESSION_ID || process.env.DSH_SESSION || '';
  const sessionOk = !envSession || same(envSession, sessionId);

  // 分两类：block＝本窗自己不齐（真错，别记账）；others＝旧窗还响（正常顺序：新窗先跑、他再关旧窗）。
  // 2026-11-24 改：以前 others 也算 bad，会卡住收尾——但他必须在新窗先跑才能导旧窗快照，
  // 那时旧窗 13 条还 active，一条命令就对不上了。现在 others 只警告，收尾照做。
  const block = mine.length !== manifest.length || missing.length || promptDiff.length || !sessionOk;
  const ok = !block;
  console.log(`校验：清单 ${manifest.length} / 本会话 active ${mine.length} / 别处 active ${others.length}${envSession ? ` / 会话号 ${sessionOk ? '一致' : '不一致'}` : ' / 会话号 未给(跳过)'}`);
  if (missing.length) console.log('  缺：', missing.join('、'));
  if (promptDiff.length) console.log('  正文不同：', promptDiff.join('、'));
  if (next) {
    const local = new Date(next).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    console.log(`  下一条：${local}`);
  }
  if (others.length) console.log('  旧窗还有 active：', others.map((r) => `${(sidOf(r) || '?').slice(0, 12)}·${r.record?.title}`).slice(0, 3).join('、'), `等 ${others.length} 条——跑完这条就关旧窗，关完可 --verify-only 复核`);
  console.log(block ? '  ✗ 本窗不齐，先修，别关旧窗' : others.length ? '  ✓ 本窗齐；旧窗还响，关它就消' : '  ✓ 条数与清单一致，别处为空');
  return { ok, block, others: others.length };
}

// 本会话此刻的 active 任务（标题＋正文），给幂等闸用；读不到返回 null＝不拦。
function sessionTitles(sessionId) {
  const p = path.join(HOME_DIR, 'storages', 'schedule.json');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const norm = (s) => String(s || '').replace(/^session-/, '').slice(0, 8);
    const mine = Object.values(j.tables?.tasks || {}).filter(
      (r) => r.status === 'active' && norm(r?.target?.sessionId || r?.sessionId) === norm(sessionId),
    );
    return mine.map((r) => ({ title: r.record?.title, prompt: String(r.record?.prompt ?? '') }));
  } catch { return null; }
}

// ── 交付自检：记忆能查、在追能接、外部绑定跟着走（全是本地动作，零模型算力）──
function memoryProbe(words = ['搬家', '记忆']) {
  const dbPath = path.join(PROJ, 'memory.db');
  if (!fs.existsSync(dbPath)) return `记忆库不存在：${dbPath}`;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('select * from notes').all();
    const hits = rows.filter((r) => words.some((w) => JSON.stringify(r).includes(w)));
    const sample = hits.slice(0, 2).map((r) => String(r.title || r.id || '').slice(0, 30));
    return `${rows.length} 条 · 命中「${words.join('/')}」${hits.length} 条${sample.length ? `｜${sample.join('；')}` : '｜⚠ 没命中，别当搬成了'}`;
  } catch (e) {
    return `查询失败：${e.message}`;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function threadTail(n = 2) {
  const p = path.join(HOME_DIR, 'dafeiyu', 'thread.md');
  if (!fs.existsSync(p)) return '没有 thread.md';
  const lines = fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().startsWith('-'));
  return lines.slice(-n).map((l) => l.replace(/\s+/g, ' ').slice(0, 120)).join(' ‖ ');
}

async function rebind(sessionId) {
  const sid = sessionId.startsWith('session-') ? sessionId : `session-${sessionId}`;
  const done = [];
  if (!/^session-[0-9a-f-]{20,}$/.test(sid)) { done.push(`改绑跳过：会话号不完整（${sid}），拒绝写入三处绑定`); return done; }
  try {
    const r = await fetch('http://127.0.0.1:3080/dsh-fish-home/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ 会话: sid }),
    });
    const j = await r.json().catch(() => ({}));
    done.push(`鱼鱼窝桥 ${j.ok ? '已改' : '失败'}`);
  } catch (e) { done.push(`鱼鱼窝桥 失败(${e.message})`); }

  const bp = path.join(HOME_DIR, 'worlds/bloom-harness/yingning/binding.json');
  // 2026-12-06：花语乡 12-04 已删（worlds 改名 removed-20261204，patch 里没有 bloom 段）。
  // 旧版在 binding 不存在时静默跳过，patch 无 sessionId 时报「本来一致」，两处都让人以为还绑着。
  // 现在 binding 不在就明说跳过，不再报「已改」。
  const bloomThere = fs.existsSync(bp);
  try {
    if (bloomThere) {
      const j = JSON.parse(fs.readFileSync(bp, 'utf8'));
      j.sessionId = sid;
      fs.writeFileSync(bp, JSON.stringify(j));
      done.push('花语乡 binding 已改');
    } else {
      done.push('花语乡 已移除（binding 不在），跳过');
    }
  } catch (e) { done.push(`花语乡 binding 失败(${e.message})`); }

  if (!bloomThere) return done.join('｜');

  try {
    const yp = path.join(HOME_DIR, 'profiles/web/cordis.patch.yml');
    if (fs.existsSync(yp)) {
      const src = fs.readFileSync(yp, 'utf8');
      if (!/sessionId:\s*"session-/.test(src)) {
        done.push('patch 无 bloom 段，跳过');
      } else {
        const out = src.replace(/(sessionId:\s*")session-[0-9a-f-]+(")/g, `$1${sid}$2`);
        if (out !== src) {
          fs.copyFileSync(yp, `${yp}.bak-move`);
          fs.writeFileSync(yp, out);
          done.push('patch bloom 段 已改');
        } else done.push('patch bloom 段 本来一致');
      }
    }
  } catch (e) { done.push(`patch 失败(${e.message})`); }
  return done.join('｜');
}

async function printHandover(sessionId) {
  console.log('── 交付自检（本地，零模型算力） ──');
  console.log('  记忆：', memoryProbe());
  console.log('  在追：', threadTail(2));
  console.log('  改绑：', await rebind(sessionId));
  // 2026-11-27：原先「近 7 天原话」要 4 次 fish_thread（4 个请求≈0.04 元），现在一条本地命令。
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'move-recap.mjs')], { encoding: 'utf8' });
  for (const line of String(r.stdout || r.stderr || '').trim().split('\n')) console.log('  ' + line);
  // 2026-12-06：花语乡已移除；rebind() 会明确打印跳过，不再保留插件重载分支。
}

// ── 2026-11-24：仪式收全（旧窗快照已在前面做过；这里只补记账＋thread）──
function sidShort(id) { return String(id || '').replace(/^session-/, '').slice(0, 8); }

function snapshotOld(from) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'preclose.mjs'), '--session', from], { encoding: 'utf8' });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  const m = text.match(/导出 (\d+) 条/);
  const n = m ? Number(m[1]) : -1;
  console.log('── 旧窗快照 ──');
  if (n < 0) console.log(`  ✗ 没导出来：${text.trim().split('\n').slice(-2).join(' / ')}`);
  else if (n === 0) console.log('  0 条——旧窗任务已清或还没建；清单在，内容不丢');
  else console.log(`  ${n} 条，条数对上再关旧窗`);
  return n;
}

function moveCostOf(toFull) {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  // move-cost 只认前 8 位（它按 replace(/^session-/,'').slice(0,8) 比），传全号会「没有记录」
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'move-cost.mjs'), sidShort(toFull), today, '--json'], { encoding: 'utf8' });
  try {
    const j = JSON.parse(r.stdout);
    return { cost: Number(j.cost), requests: Number(j.requests) };
  } catch { return { cost: null, requests: null }; }
}

function appendThread(line) {
  const p = path.join(HOME_DIR, 'dafeiyu', 'thread.md');
  try { fs.appendFileSync(p, `${line}\n`); return line; } catch (e) { return `写 thread 失败：${e.message}`; }
}

function costBreakdown(sessionId) {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const udir = path.join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'token-usage');
  const file = path.join(udir, `usage-${today}.jsonl`);
  const norm = (s) => String(s || '').replace(/^session-/, '').slice(0, 8);
  if (!fs.existsSync(file)) return null;
  const rate = { peak: { miss: 2, hit: 0.04, out: 8 }, idle: { miss: 1, hit: 0.02, out: 4 } };
  const isPeak = (ms) => {
    const d = new Date(ms + 8 * 3600e3), wd = d.getUTCDay(), h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return wd >= 1 && wd <= 5 && ((h >= 9 && h < 12) || (h >= 14 && h < 18));
  };
  let n = 0, cost = 0, missSum = 0, maxMiss = 0, maxIdx = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (norm(j.sessionId) !== norm(sessionId)) continue;
    const u = j.usage || {}, r = isPeak(j.time) ? rate.peak : rate.idle;
    n++; missSum += u.inputTokens || 0;
    cost += ((u.inputTokens || 0) * r.miss + (u.cacheReadTokens || 0) * r.hit + (u.outputTokens || 0) * r.out) / 1e6;
    if ((u.inputTokens || 0) > maxMiss) { maxMiss = u.inputTokens || 0; maxIdx = n; }
  }
  if (!n) return null;
  return { n, cost, avgMiss: Math.round(missSum / n), maxMiss, maxIdx };
}

async function finishRitual(from, to, verifyOk = null) {
  const jobs = JSON.parse(fs.readFileSync(manifestAbs(manifest), 'utf8'));
  const rc = moveCostOf(to);
  const costTxt = Number.isFinite(rc.cost) ? `${rc.cost.toFixed(4)} 元/${rc.requests} 请求` : '没量到';
  const now = new Date(Date.now() + 8 * 3600e3);
  const day = now.toISOString().slice(0, 10);
  const hhmm = now.toISOString().slice(11, 16);
  const verifyTxt = verifyOk === true ? 'verify 四项绿' : verifyOk === false ? 'verify 有红项' : 'verify 未跑（补收尾）';
  const why = moveReason ? `；为什么：${moveReason}` : '';
  // 2026-12-06：花语乡已删，rebindTxt 里带的是「跳过」，thread 不再写「改绑三处已改／花语乡待重载」这种空话。
  const bloomGone = !fs.existsSync(path.join(HOME_DIR, 'worlds/bloom-harness/yingning/binding.json'));
  const rebindTxt = bloomGone ? '改绑：鱼鱼窝桥已改（花语乡已移除，跳过）' : '改绑三处（鱼鱼窝桥/bloom binding/patch）已改';
  const reloadTxt = bloomGone ? '' : '；花语乡待重载';
  const facts = `搬家收工（${sidShort(from)} → ${sidShort(to)}，${jobs.length} 条）：${verifyTxt}；${rebindTxt}；仪式 ${costTxt}${reloadTxt}${why}。`;
  const lr = spawnSync(process.execPath, [
    path.join(ROOT, 'tools', 'move-ledger.mjs'), 'add',
    '--from', sidShort(from), '--to', sidShort(to),
    '--note', moveReason ? `${jobs.length} 条｜${moveReason}` : `${jobs.length} 条`,
    '--ritual', Number.isFinite(rc.cost) ? String(rc.cost) : '',
    '--ritual-req', Number.isFinite(rc.requests) ? String(rc.requests) : '',
  ], { encoding: 'utf8' });
  const ledgerTxt = `${lr.stdout || ''}${lr.stderr || ''}`.trim().split('\n')[0] || '没回执';
  console.log('── 收尾（账＋thread）──');
  console.log('  账本：', ledgerTxt);
  console.log('  thread：', appendThread(`- ${day} ${hhmm}｜${facts}`));
  // 成本拆解：本窗累计之外，把「哪一个请求把未命中撑大」也指出来——搬家变贵通常是旁支工具输出。
  const cb = costBreakdown(to);
  if (cb) {
    console.log(`  成本：本窗累计 ${cb.cost.toFixed(4)} 元 / ${cb.n} 请求；均未命中 ${cb.avgMiss} token`);
    if (cb.maxMiss > 8000) console.log(`  ⚠ 最大一次未命中 ${cb.maxMiss} token（第 ${cb.maxIdx} 个请求）——搬家窗口别跑 list_plugins／大段 dump`);
  }
}

function printFinishPreview(from, to) {
  const jobs = JSON.parse(fs.readFileSync(manifestAbs(manifest), 'utf8'));
  const rc = moveCostOf(to);
  console.log('── 收尾预览（--check，不写盘）──');
  console.log(`  旧窗快照：${from ? sidShort(from) : '没给 --from，跳过'}`);
  console.log(`  账本：${jobs.length} 条；本窗此刻累计 ${Number.isFinite(rc.cost) ? rc.cost.toFixed(4) + ' 元/' + rc.requests + ' 请求' : '没量到'}（这就是仪式花费）`);
  console.log('  thread：一行收工；花语乡已移除，无需重载（原话已由 move-recap 出）');
}
