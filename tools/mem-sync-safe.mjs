#!/usr/bin/env node
/**
 * mem-sync-safe.mjs —— 记忆库与 notes/ 文件的安全对齐 + 重索引
 *
 * 为什么要有它（2026-11-17 踩的坑）：
 *   插件的 reindexAll 方向是「文件 → 库」。文件若是旧版，会把库里的新更正**静默覆盖**。
 *   当晚两条更正（`.gh-token` 改名、一处措辞）就这么差点没了，靠备份手工救回。
 *   所以重索引前必须先比「库 vs 文件，谁更新」，把新的一方写回旧的一侧，再重建。
 *
 * 用法：
 *   node tools/mem-sync-safe.mjs --dry   # 只看差异，不动任何东西（默认也是 dry）
 *   node tools/mem-sync-safe.mjs --apply # 备份 → 双向对齐 → 重索引 → 复核
 *
 * 判「谁新」的顺序：
 *   1) 两边都有 `updated` → 比时间，新的赢
 *   2) 时间相同但正文不同 → 判冲突，**保留库**（库是运行期写入的，通常更新），并报出来
 *   3) 只有库有 → 写回文件；只有文件有 → 交给重索引新建
 */
import { readFileSync, readdirSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh');
const DIR = join(HOME, 'pbyugujia');
const NOTES = join(DIR, 'notes');
const DB = join(DIR, 'memory.db');
const APPLY = process.argv.includes('--apply');

const rows = new Map();
const db = new DatabaseSync(DB);
for (const r of db.prepare('select id,title,body,importance,updated from notes').all()) rows.set(r.id, r);

const files = new Map();
for (const f of readdirSync(NOTES).filter((x) => x.endsWith('.md'))) {
  const p = join(NOTES, f);
  const txt = readFileSync(p, 'utf8');
  const m = txt.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) continue;
  const fm = m[1];
  const id = (fm.match(/^id:\s*(.+)$/m) || [])[1]?.trim();
  if (!id) continue;
  const updated = (fm.match(/^updated:\s*(.+)$/m) || [])[1]?.trim() || '';
  files.set(id, { path: p, id, updated, body: txt.slice(m[0].length).trim() });
}

const dbOnly = [...rows.keys()].filter((i) => !files.has(i));
const fileOnly = [...files.keys()].filter((i) => !rows.has(i));
const conflicts = [];
const dbNewer = [];
const fileNewer = [];

for (const id of rows.keys()) {
  const f = files.get(id);
  if (!f) continue;
  const a = rows.get(id);
  if ((a.body || '').trim() === f.body) continue;
  const tu = (s) => (s ? Date.parse(String(s).replace(' ', 'T')) || 0 : 0);
  const d = tu(a.updated), e = tu(f.updated);
  if (d > e) dbNewer.push(id);
  else if (e > d) fileNewer.push(id);
  else conflicts.push(id); // 时间相同、内容不同 → 保库
}

const line = (t) => console.log(t);
line(`库 ${rows.size} 条 / 文件 ${files.size} 个`);
line(`只在库（会被重索引丢掉，需写回文件）：${dbOnly.length}${dbOnly.length ? ' → ' + dbOnly.slice(0, 8).join(', ') : ''}`);
line(`只在文件（重索引会新建）：${fileOnly.length}${fileOnly.length ? ' → ' + fileOnly.slice(0, 8).join(', ') : ''}`);
line(`库更新（会覆盖文件）：${dbNewer.length}${dbNewer.length ? ' → ' + dbNewer.slice(0, 8).join(', ') : ''}`);
line(`文件更新（会覆盖库）：${fileNewer.length}${fileNewer.length ? ' → ' + fileNewer.slice(0, 8).join(', ') : ''}`);
line(`同时间但内容不同（保库）：${conflicts.length}${conflicts.length ? ' → ' + conflicts.slice(0, 8).join(', ') : ''}`);

if (!APPLY) {
  line('\n[dry] 没动任何东西。要对齐并重建：加 --apply');
  process.exit(0);
}

// 1) 备份
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const bak = join(DIR, `memory.db.bak-${stamp}-presync`);
copyFileSync(DB, bak);
line(`\n备份 → ${bak}`);

// 2) 双向对齐：文件按库写回（库更新 / 冲突），库按文件写回（文件更新）
const frontmatterOf = (p) => {
  const t = readFileSync(p, 'utf8');
  const m = t.match(/^---\n[\s\S]*?\n---\n?/);
  return { fm: m ? m[0] : '', body: t.slice(m ? m[0].length : 0) };
};
for (const id of dbNewer.concat(conflicts)) {
  const f = files.get(id);
  if (!f) continue;
  const { fm } = frontmatterOf(f.path);
  writeFileSync(f.path, fm + rows.get(id).body.trim() + '\n', 'utf8');
}
for (const id of dbOnly) {
  const a = rows.get(id);
  const p = join(NOTES, `${id}.md`);
  const fm = `---\nid: ${id}\ntitle: ${a.title}\nimportance: ${a.importance || 1}\nupdated: ${a.updated || ''}\n---\n\n`;
  writeFileSync(p, fm + (a.body || '').trim() + '\n', 'utf8');
}
// 文件更新的那批：库按文件改（否则重索引后再比就分不清了）
for (const id of fileNewer) {
  const f = files.get(id);
  db.prepare('update notes set body=? where id=?').run(f.body, id);
}

// 3) 重索引（文件 → 库）
const lib = await import('file://' + join(HOME, 'node_modules/dsh-pbyugujia/lib/index.js'));
const n = lib._internal.reindexAll();
line(`重索引完成 → ${n} 条`);

// 4) 复核（表名不写死：notes_fts / notes_trgm，别再猜成 fts）
const after = new DatabaseSync(DB);
const cnt = after.prepare('select count(*) c from notes').get().c;
const tbl = (n) => {
  try { return after.prepare(`select count(*) c from ${n}`).get().c; } catch { return -1; }
};
const fts = tbl('notes_fts');
const trgm = tbl('notes_trgm');
const ok = cnt === fts && cnt === trgm;
line(`复核：notes ${cnt} / notes_fts ${fts} / notes_trgm ${trgm} ${ok ? '✅ 一致' : '❌ 不一致'}`);
if (!ok) process.exitCode = 1;
