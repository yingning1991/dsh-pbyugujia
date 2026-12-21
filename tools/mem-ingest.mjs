#!/usr/bin/env node
/**
 * mem-ingest.mjs —— 批量精炼入库
 *
 * 用法：
 *   node tools/mem-ingest.mjs --check batch.json     只校验，不写
 *   node tools/mem-ingest.mjs --write batch.json     校验通过就写库并落 Markdown
 *   node tools/mem-ingest.mjs --template > batch.json
 *
 * 写入统一走插件的 upsertNote，保证指纹、FTS/trigram、tags、mood 与主路径一致；
 * 每条数据库记录同步落 Markdown，避免下次启动把「有库无文件」当成冲突。
 */
import { readFileSync, existsSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  join(here, '..', '..', 'lib', 'index.js'),
  join(HOME, 'node_modules', 'dsh-pbyugujia', 'lib', 'index.js'),
];
let pluginEntry = candidates.find((p) => existsSync(p));
if (!pluginEntry) {
  try {
    const { createRequire } = await import('node:module');
    pluginEntry = createRequire(import.meta.url).resolve('dsh-pbyugujia');
  } catch { /* 交给下面的明确报错 */ }
}
if (!pluginEntry) throw new Error('找不到 dsh-pbyugujia 主插件；请从插件包 skeleton/tools 运行，或确认已安装到 DSH node_modules。');
const { _internal } = await import(pathToFileURL(pluginEntry).href);

const args = process.argv.slice(2);

if (args.includes('--template')) {
  console.log(JSON.stringify([{ title: '【他说的】一句话标题', body: '默认是什么：…\n哪些观察撑着它：…\n什么时候不成立：…', tags: [], importance: 4 }], null, 1));
  process.exit(0);
}

const wi = args.indexOf('--write'), ci = args.indexOf('--check');
const mode = wi >= 0 ? 'write' : 'check';
const file = wi >= 0 ? args[wi + 1] : args[ci + 1];
if (!file || file.startsWith('--')) {
  console.log('用法：node tools/mem-ingest.mjs --check|--write batch.json');
  process.exit(2);
}

const batch = JSON.parse(readFileSync(file, 'utf8'));
if (!Array.isArray(batch)) {
  console.log('batch 必须是数组');
  process.exit(2);
}

const MARKS = ['【他说的】', '【结果】', '【我判断】', '【资料转述】', '【场景】'];
const ok = [], dup = [], bad = [], conflict = [];
const seenInBatch = new Set();

// 只读校验连接；真正写入由插件负责。
let db = null;
const dbFile = _internal.dbPath();
if (existsSync(dbFile)) {
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
  } catch (e) {
    console.error('无法打开记忆库做重复/冲突检查：' + (e?.message || e));
    console.error('拒绝在未判重的情况下继续。请先运行 cli.js doctor，或确认数据库权限后重试。');
    process.exit(1);
  }
}
try {
  for (const [i, n] of batch.entries()) {
    const title = String(n.title || '').trim();
    const body = String(n.body || '').trim();
    const tag = `#${i + 1}`;

    if (!title) { bad.push(`${tag} 没有标题`); continue; }
    const lines = body.split('\n').filter((l) => l.trim());
    if (lines.length < 3) { bad.push(`${tag} 《${title}》正文只有 ${lines.length} 行，要三行（默认是什么/哪些观察撑着/什么时候不成立）`); continue; }
    if (!MARKS.some((m) => title.startsWith(m))) { bad.push(`${tag} 《${title}》标题缺证据标记`); continue; }

    const fp = _internal.fingerprint(title, body);
    if (seenInBatch.has(fp)) { dup.push(`${tag} 《${title}》与本批另一条重复`); continue; }
    seenInBatch.add(fp);

    const sameRow = db?.prepare("SELECT id FROM notes WHERE fp = ? AND coalesce(superseded_by,'')='' LIMIT 1").get(fp);
    if (sameRow) { dup.push(`${tag} 《${title}》库里已有（${sameRow.id}）`); continue; }
    const sameTitle = db?.prepare("SELECT id, fp FROM notes WHERE title = ? AND coalesce(superseded_by,'')=''").all(title) || [];
    if (sameTitle.length && !n.supersedes) {
      conflict.push(`${tag} 《${title}》同题已在库（${sameTitle.map((r) => r.id).join(',')}），要改说法请给 supersedes`);
      continue;
    }
    // 2026-12-06 加（源：OpenViking extract_loop 的 _validate_patch_operations）：
    // 改口时锚点必须先验。supersedes 指向的旧条里，如果找不到 anchors 给的原句，
    // 说明我记的是自己以为的版本，不是原文——这种改写正是 keep-diff 防的那种。
    // 改口必须给每个 supersedes 旧条提供唯一锚点；不带锚点、交叉 ID、漏旧条均拒绝。
    const supList = [...new Set((Array.isArray(n.supersedes) ? n.supersedes : n.supersedes ? [n.supersedes] : []).map(String))];
    if (supList.length) {
      const bad = [];
      const anchors = Array.isArray(n.anchors) ? n.anchors : [];
      if (!anchors.length) {
        bad.push(`supersedes 有 ${supList.length} 条旧记忆，但没提供 anchors`);
      }
      const anchorIds = anchors.map((a) => String(a?.id || ''));
      for (const id of anchorIds) {
        if (!supList.includes(id)) bad.push(`锚点 id ${id || '(空)'} 不在 supersedes 列表中`);
      }
      for (const id of supList) {
        if (anchorIds.filter((x) => x === id).length !== 1) {
          bad.push(`旧记忆 ${id} 必须且只能对应一个锚点`);
        }
      }
      for (const a of anchors) {
        const theId = String(a?.id || '');
        let oldBody = '';
        try {
          const row = db?.prepare("SELECT body FROM notes WHERE id = ?").get(theId);
          oldBody = row?.body || '';
        } catch { /* 读不到就当缺证据 */ }
        if (!oldBody) { bad.push(`${theId} 读不到正文`); continue; }
        const squeeze = (s) => String(s || '').replace(/\s+/g, '');
        const hay = squeeze(oldBody);
        const needle = squeeze(a.search);
        if (!needle) { bad.push(`${theId} 锚点是空的`); continue; }
        let c = 0;
        for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) c += 1;
        if (c === 0) bad.push(`${theId} 里找不到「${String(a.search).slice(0, 24)}」(not_found)`);
        else if (c > 1) bad.push(`${theId} 里「${String(a.search).slice(0, 24)}」出现 ${c} 次，要带上下文夹唯一(non_unique)`);
      }
      if (bad.length) {
        // 2026-12-07 改（gemini 审「让模型手填锚点当唯一放行条件会逼它硬凑」）：
        // 原做法是整条拒绝——模型想写就得回头补锚点，补不出就可能去翻一条能对上的原话硬凑。
        // 现在改成「降级不硬凑」：锚点对不上 = 我不清楚旧条原话长什么样，那就当**新增**落库，
        // 标题加「（待整理·原拟取代 X）」，supersedes 挂到档案不改库，台账留一行给人核。
        // 不静默：stdout 明写降级原因和路径，人看得见。
        const why = bad.join('；');
        const tagText = `｛待整理·原拟取代 ${supList.join('、')}｝`;
        const title2 = title + tagText;
        conflict.push(`${tag} 《${title}》锚点校验没过（已降级为新增·待整理，不再硬凑）：${why}`);
        const dropAnchors = { ...n };
        delete dropAnchors.anchors;
        delete dropAnchors.supersedes;
        ok.push({ ...dropAnchors, title: title2, body, tags: Array.isArray(n.tags) ? n.tags : [], importance: Number(n.importance) || 3, __degraded: { from: title, to: title2, targets: supList, why } });
        continue;
      }
    }
    ok.push({ ...n, title, body, tags: Array.isArray(n.tags) ? n.tags : [], importance: Number(n.importance) || 3 });
  }
} finally {
  try { db?.close(); } catch { /* ignore */ }
}

console.log(`读入 ${batch.length} 条 → 可写 ${ok.length} · 已有 ${dup.length} · 不合规 ${bad.length} · 冲突待定 ${conflict.length}`);
for (const x of [...bad, ...conflict, ...dup]) console.log('  · ' + x);

if (mode === 'write' && ok.length) {
  const now = new Date().toISOString();
  let added = 0;
  const written = [];
  const degraded = [];
  for (const x of ok) {
    try {
      const supersedes = Array.isArray(x.supersedes) ? x.supersedes : x.supersedes ? [x.supersedes] : [];
      const res = _internal.upsertNote({
        ...x,
        id: '', created: now, updated: now,
        supersedes: supersedes.map(String).join(','),
      });
      try {
        _internal.atomicWrite(join(_internal.notesDir(), res.id + '.md'), _internal.noteFileText(res.note));
      } catch (writeErr) {
        if (!res.updated) {
          try { _internal.deleteNote(res.id); } catch { /* 回滚失败由同步闸拦着 */ }
        }
        throw writeErr;
      }
      if (!res.updated && supersedes.length) _internal.markSuperseded(supersedes, res.id);
      written.push(res.id);
      if (x.__degraded) degraded.push({ ...x.__degraded, id: res.id });
      if (!res.updated) added += 1;
      console.log(`  ${res.updated ? '↻ 已存在，刷新' : '+ ' + res.id}  ${x.title}`);
    } catch (e) {
      bad.push(`《${x.title}》写入失败：${e?.message || e}`);
      console.error(`  ✗ 《${x.title}》写入失败：${e?.message || e}`);
    }
  }
  try { _internal.refreshSig(); } catch { /* 下次启动再对齐 */ }
  if (degraded.length) {
    // 降级台账：每次降级都留一行，人能翻到「哪条本来要取代谁、为什么没取代、最后落在哪个 id」
    const ledger = join(HOME, 'pbyugujia', 'know', 'anchor-degraded.jsonl');
    try {
      mkdirSync(dirname(ledger), { recursive: true });
      appendFileSync(ledger, degraded.map((d) => JSON.stringify({ at: now, ...d })).join('\n') + '\n');
    } catch (e) {
      console.error('  降级台账写不进去：' + (e?.message || e));
    }
    console.log(`⚠ 降级 ${degraded.length} 条（锚点对不上 → 当新增·待整理，台账 ${ledger}）`);
  }
  console.log(`已新增 ${added} 条；成功处理 ${written.length} 条`);
  if (bad.length) process.exitCode = 1;
} else if (mode === 'check' && ok.length) {
  console.log('（只校验没写。要写加 --write）');
}
