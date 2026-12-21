#!/usr/bin/env node
/**
 * recall-bench.mjs —— 记忆检索评测（2026-11-06 建，2026-12-02 校准）
 *
 * 2026-12-02 校准（P0）：
 *   1) 口径分开：简化口径（FTS+trgm 双路）与生产口径（插件 search，含 RRF）**分别报**，
 *      同一次运行可以都跑，但绝不合成一个数字。`--prod` 只跑生产，`--simple` 只跑简化。
 *   2) 开发题/留出题分开：默认跑开发题 out/tmp/recall-bench.json（诊断用）；
 *      `--holdout` 跑 out/tmp/recall-holdout.json（晋级用，没见过的真实问法）。旧题不删、不改答案。
 *   3) 反面对照：`--negatives` 跑 out/tmp/recall-negatives.json——旧版记忆、过期记忆、
 *      无关记忆、改口旧词、数字、路径，要求「不许把不该当现行的条目排进前 3」。
 *   4) 题集失效：expect 已被取代时显式报告并剔出分母，脚本不自动追新答案。
 *
 * 用法：
 *   node tools/recall-bench.mjs                 # 开发题 × 两种口径，分开报
 *   node tools/recall-bench.mjs --prod          # 只跑生产口径
 *   node tools/recall-bench.mjs --holdout --prod --json
 *   node tools/recall-bench.mjs --negatives
 *   node tools/recall-bench.mjs --all           # 开发+留出+反面对照
 *   node tools/recall-bench.mjs --prod --now=2026-12-04T00:00:00Z  # 固定时钟，便于新旧规则对照
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const ROOT = path.join(HOME, 'pbyugujia');
const DB = path.join(ROOT, 'memory.db');
const DEV_FILE = path.join(ROOT, 'out/tmp/recall-bench.json');
const HOLD_FILE = path.join(ROOT, 'out/tmp/recall-holdout.json');
const NEG_FILE = path.join(ROOT, 'out/tmp/recall-negatives.json');

const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const json = has('--json');
const PROD_ONLY = has('--prod');
const SIMPLE_ONLY = has('--simple');
const SPLIT = has('--split');
const NOW_ARG = argv.find((x) => x.startsWith('--now='));
const FIXED_NOW = NOW_ARG ? Date.parse(NOW_ARG.slice(6)) : NaN;
if (NOW_ARG && !Number.isFinite(FIXED_NOW)) {
  console.error('--now 需要合法 ISO 时间，例如 --now=2026-12-04T00:00:00Z');
  process.exit(2);
}
const SETS = has('--all') ? ['dev', 'holdout'] : has('--holdout') ? ['holdout'] : has('--dev') ? ['dev'] : ['dev'];
const MODES = PROD_ONLY ? ['prod'] : SIMPLE_ONLY ? ['simple'] : ['simple', 'prod'];
const MODE_LABEL = { simple: '简化口径', prod: '生产口径' };
// --json 时只出 JSON：人读的行全部走 say()，避免污染机器可读结果。
const say = (...a) => { if (!json) console.log(...a); };

const db = new DatabaseSync(DB, { readOnly: true });
const followStale = db.prepare('SELECT id, superseded_by FROM notes WHERE id = ?');
let prodSearch = null;
if (MODES.includes('prod')) {
  const mod = await import(path.join(HOME, 'node_modules', 'dsh-pbyugujia', 'lib', 'index.js'));
  prodSearch = (q) => mod._internal.search(q, 20, false, false, { noBump: true, ...(Number.isFinite(FIXED_NOW) ? { now: FIXED_NOW } : {}) }).map((x) => String(x.row.id));
}

/* ---------- 简化口径：复刻两路召回 + 先 FTS 后 trgm 的顺序（只测找不找得到） ---------- */
function tokens(s) {
  const t = String(s || '').normalize('NFKC').toLowerCase();
  const out = [];
  const seen = new Set();
  const push = (x) => { if (x && !seen.has(x)) { seen.add(x); out.push(x); } };
  let cjk = '', word = '';
  const flushCjk = () => {
    if (!cjk) return;
    if (cjk.length === 1) push(cjk);
    else for (let i = 0; i < cjk.length - 1; i += 1) push(cjk.slice(i, i + 2));
    cjk = '';
  };
  const flushWord = () => { if (word) { push(word); word = ''; } };
  for (const ch of t) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) { flushWord(); cjk += ch; }
    else if (/[a-z0-9]/.test(ch)) { flushCjk(); word += ch; }
    else { flushCjk(); flushWord(); }
  }
  flushCjk(); flushWord();
  return out;
}
function chunks(s) {
  return String(s).normalize('NFKC').toLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 3);
}
function ftsTop(q, limit = 20) {
  const toks = tokens(q);
  if (!toks.length) return [];
  const esc = (t) => `"${t.replace(/"/g, '""')}"`;
  for (const joiner of ['AND', 'OR']) {
    try {
      const expr = toks.map(esc).join(` ${joiner} `);
      const rows = db.prepare(
        `SELECT f.id AS id FROM notes_fts f JOIN notes n ON n.id = f.id
         WHERE notes_fts MATCH ? AND n.superseded_by = ''
         ORDER BY bm25(notes_fts) LIMIT ?`
      ).all(expr, limit);
      if (rows.length) return rows.map((r) => String(r.id));
    } catch { /* 下一档 */ }
  }
  return [];
}
function trgmTop(q, limit = 20) {
  const cs = chunks(q);
  if (!cs.length) return [];
  const expr = cs.map((s) => `"${s.replace(/"/g, '""')}"`).join(' AND ');
  try {
    return db.prepare(
      `SELECT f.id AS id FROM notes_trgm f JOIN notes n ON n.id = f.id
       WHERE notes_trgm MATCH ? AND n.superseded_by = ''
       ORDER BY bm25(notes_trgm) LIMIT ?`
    ).all(expr, limit).map((r) => String(r.id));
  } catch { return []; }
}
function simpleSearch(q) {
  const seen = new Set();
  const out = [];
  for (const id of [...ftsTop(q), ...trgmTop(q)]) {
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

/* ---------- 常驻桶（只有开发题有 kind=resident） ---------- */
const RESIDENT_FILES = [path.join(ROOT, 'CORE.md'), path.join(HOME, 'AGENTS.md'), path.join(HOME, 'memory', 'MEMORY.md')];
const residentText = RESIDENT_FILES.map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');
const residentMissing = (x) => (x.must || []).filter((k) => !residentText.includes(k));

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
function loadSet(which) {
  const file = which === 'dev' ? DEV_FILE : HOLD_FILE;
  if (!fs.existsSync(file)) return { file, missing: true, questions: [] };
  // 留出题冻结：答题集一旦冻结，改一处哈希就变——防止「考不过就改答案」。
  let freeze = null;
  if (which === 'holdout') {
    const ff = path.join(ROOT, 'out/tmp/recall-holdout.freeze.json');
    if (fs.existsSync(ff)) {
      try {
        const meta = JSON.parse(fs.readFileSync(ff, 'utf8'));
        const now = sha256(fs.readFileSync(file));
        freeze = { expected: meta.sha256, actual: now, ok: meta.sha256 === now, frozen_at: meta.frozen_at };
      } catch (err) { freeze = { ok: false, error: err.message }; }
    } else freeze = { ok: false, error: '没有 freeze 文件' };
  }
  const questions = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stale = [];
  for (const item of questions) {
    const r = followStale.get(item.expect);
    if (!r) { item.stale = 'deleted'; stale.push(item); }
    else if (r.superseded_by) { item.stale = 'superseded'; item.latest = r.superseded_by; stale.push(item); }
  }
  return { file, missing: false, questions, stale, freeze };
}

function runOne(questions, mode) {
  const search = mode === 'prod' ? prodSearch : simpleSearch;
  let hit1 = 0, hit3 = 0, hit5 = 0, hit20 = 0, rr = 0;
  const misses = [];
  const per = [];
  for (const item of questions) {
    if (item.kind === 'resident' || item.stale) continue;
    const full = search(item.q);
    const rank = full.indexOf(item.expect) + 1;
    if (rank === 1) hit1 += 1;
    if (rank > 0 && rank <= 3) hit3 += 1;
    if (rank > 0 && rank <= 5) hit5 += 1;
    if (rank > 0 && rank <= 20) hit20 += 1;
    rr += rank > 0 ? 1 / rank : 0;
    per.push({ q: item.q, expect: item.expect, rank, got: full.slice(0, 3) });
    if (!(rank > 0 && rank <= 3)) misses.push({ q: item.q, expect: item.expect, got: full.slice(0, 3) });
  }
  const n = per.length;
  return {
    mode, label: MODE_LABEL[mode], n,
    hit1, hit3, hit5, hit20,
    hit1Rate: n ? +((hit1 / n) * 100).toFixed(1) : null,
    hit3Rate: n ? +((hit3 / n) * 100).toFixed(1) : null,
    hit5Rate: n ? +((hit5 / n) * 100).toFixed(1) : null,
    hit20Rate: n ? +((hit20 / n) * 100).toFixed(1) : null,
    mrr: n ? +(rr / n).toFixed(3) : null,
    noiseProxyRate: n ? +(((n - hit3) / n) * 100).toFixed(1) : null,
    misses, per,
  };
}

function printMetrics(set, m) {
  say(`[${set} · ${m.label}] ${m.n} 题｜命中@1 ${m.hit1}（${m.hit1Rate}%）· 命中@3 ${m.hit3}（${m.hit3Rate}%）· 命中@5 ${m.hit5} · 入候选@20 ${m.hit20} · MRR ${m.mrr} · 噪音代理 ${m.noiseProxyRate}%`);
  if (has('--misses') && m.misses.length) {
    say('  漏检：');
    for (const x of m.misses) say(`    「${x.q}」应中 ${x.expect}，实际前3 ${x.got.join(',') || '无'}`);
  }
}

function runNegatives() {
  if (!fs.existsSync(NEG_FILE)) {
    say(`[反面对照] 题集不存在：${path.relative(ROOT, NEG_FILE)}——先写再跑，脚本不替你编标准答案`);
    return { missing: true };
  }
  const cases = JSON.parse(fs.readFileSync(NEG_FILE, 'utf8'));
  const search = MODES.includes('prod') && prodSearch ? prodSearch : simpleSearch;
  const mode = MODES.includes('prod') && prodSearch ? 'prod' : 'simple';
  const failures = [];
  let checked = 0;
  for (const c of cases) {
    if (!c.q || !Array.isArray(c.forbid)) continue;
    checked += 1;
    const full = search(c.q);
    const top3 = full.slice(0, 3);
    const hitForbidden = top3.filter((id) => c.forbid.includes(id));
    if (hitForbidden.length) failures.push({ q: c.q, forbid: c.forbid, got: top3, why: c.why || null });
  }
  const out = { mode, label: MODE_LABEL[mode], total: checked, pass: checked - failures.length, fail: failures.length, failures };
  say(`[反面对照 · ${out.label}] ${checked} 题｜通过 ${out.pass}｜失败 ${out.fail}${failures.length ? '（不许把旧版/过期/无关当现行）' : ''}`);
  for (const f of failures) say(`  ✗ 「${f.q}」不该出现 ${f.forbid.join(',')}，实际前3 ${f.got.join(',')}`);
  return out;
}

const setsOut = {};
for (const which of SETS) {
  const set = loadSet(which);
  if (set.missing) {
    say(`[${which}] 题集不存在：${path.relative(ROOT, set.file)}`);
    setsOut[which] = { missing: true, file: path.relative(ROOT, set.file) };
    continue;
  }
  if (set.stale.length) {
    say(`（${which} 题集失效 ${set.stale.length} 条——${set.stale.map((x) => x.q + (x.stale === 'deleted' ? '（已删）' : `（已被取代→${x.latest}）`)).join('、')}；显式剔出分母，不自动改答案）`);
  }
  if (which === 'holdout') {
    if (set.freeze?.ok) say(`[留出题] 冻结校验通过｜${set.freeze.frozen_at}｜sha ${String(set.freeze.actual).slice(0, 12)}`);
    else say(`[留出题] ✗ 冻结校验失败（${set.freeze?.error || '哈希不符'}）——题集在冻结后被改过，这一轮不能用于晋级`);
  }
  const retrievalQ = set.questions.filter((x) => x.kind !== 'resident' && !x.stale);
  const residentQ = set.questions.filter((x) => x.kind === 'resident');
  const metrics = {};
  for (const mode of MODES) {
    metrics[mode] = runOne(set.questions, mode);
    if (which === 'holdout' && set.freeze) metrics[mode].frozen = set.freeze.ok === true;
    printMetrics(which, metrics[mode]);
  }
  if (which === 'dev' && residentQ.length) {
    const miss = residentQ.filter((x) => residentMissing(x).length > 0);
    say(`[常驻桶] ${residentQ.length - miss.length}/${residentQ.length} 条已在 CORE/AGENTS/MEMORY 里${miss.length ? `；缺：${miss.map((x) => `「${x.q}」缺 ${residentMissing(x).join('、')}`).join('；')}` : ''}`);
    metrics.resident = { total: residentQ.length, ok: residentQ.length - miss.length, miss: miss.map((x) => ({ q: x.q, missing: residentMissing(x) })) };
  }
  if (SPLIT && metrics.prod && metrics.simple) {
    say(`[${which}] 口径差：简化 hit@3 ${metrics.simple.hit3Rate}% → 生产 ${metrics.prod.hit3Rate}%（两个数字各自独立，不合成）`);
  }
  setsOut[which] = { file: path.relative(ROOT, set.file), stale: set.stale.map((x) => x.q), freeze: set.freeze || null, metrics };
}

let negOut = null;
if (has('--negatives') || has('--all')) negOut = runNegatives();

if (json) {
  console.log(JSON.stringify({ sets: setsOut, negatives: negOut, modes: MODES, at: new Date().toISOString() }, null, 1));
} else if (setsOut.dev?.metrics?.prod) {
  // 只有一句总结：开发题用于诊断；晋级看留出题（若本次跑了）。
  const p = setsOut.dev.metrics.prod;
  console.log(`→ 开发题（诊断）生产口径 hit@3 ${p.hit3Rate}%${setsOut.holdout?.metrics?.prod ? `；留出题（晋级）生产口径 hit@3 ${setsOut.holdout.metrics.prod.hit3Rate}%` : ''}。两个口径、两类题分开看，不混报。`);
}