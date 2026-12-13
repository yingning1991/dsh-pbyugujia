#!/usr/bin/env node
/**
 * mem-sync-safe.mjs —— 重建前的只读差异检查与显式重建
 *
 *   node tools/mem-sync-safe.mjs --dry    只检查，不写数据库/Markdown
 *   node tools/mem-sync-safe.mjs --apply  冲突闸通过后，从 Markdown 重建索引
 *
 * reindexAll 的方向是 Markdown -> SQLite。库里有比文件更新的更正时，
 * --apply 会拒绝执行；请先把有效更正写回 Markdown，不要绕过冲突闸。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  join(here, '..', '..', 'lib', 'index.js'),
  join(HOME, 'node_modules', 'dsh-pbyugujia', 'lib', 'index.js'),
];
const pluginEntry = candidates.find((p) => existsSync(p));
if (!pluginEntry) throw new Error('找不到 dsh-pbyugujia 主插件；请从插件包运行或先确认安装路径。');
const { _internal } = await import(pathToFileURL(pluginEntry).href);

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const dry = argv.includes('--dry');
if (apply === dry) {
  console.error('请明确选择 --dry 或 --apply，避免误重建。');
  process.exit(2);
}

let problems = 0;
let total = 0;
try {
  const db = new DatabaseSync(_internal.dbPath(), { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, updated FROM notes ORDER BY id').all();
    let missing = 0, newerInDb = 0, same = 0;
    const details = [];
    total = rows.length;
    for (const r of rows) {
      let text = '';
      try { text = readFileSync(`${_internal.notesDir()}/${r.id}.md`, 'utf8'); }
      catch { missing += 1; details.push(`${r.id} 文件缺失`); continue; }
      const updated = (text.match(/^updated:\s*(.+)$/m) || [])[1]?.trim() || '';
      const dbTime = Date.parse(String(r.updated || '').replace(' ', 'T')) || 0;
      const fileTime = Date.parse(String(updated).replace(' ', 'T')) || 0;
      if (dbTime > fileTime) {
        newerInDb += 1;
        details.push(`${r.id} 库比 Markdown 新（${r.updated} > ${updated || '无 updated'}）`);
      } else same += 1;
    }
    problems = newerInDb + missing;
    console.log(`记忆 ${rows.length} 条：文件缺失 ${missing} · 库比文件新 ${newerInDb} · 其余 ${same}`);
    for (const p of details.slice(0, 30)) console.log('  · ' + p);
    if (details.length > 30) console.log(`  …另有 ${details.length - 30} 条`);
  } finally {
    db.close();
  }
} catch (e) {
  console.error('无法检查数据库：' + (e?.message || e));
  process.exit(1);
}

if (!apply) {
  if (problems) console.log('存在差异。先把数据库中的有效更正写回对应 Markdown，再考虑 --apply；不要直接覆盖。');
  else console.log('未发现库比文件新的记录。仍建议先运行 cli.js backup，再执行 --apply。');
  process.exitCode = problems ? 1 : 0;
} else {
  if (problems) {
    console.error('拒绝重建：存在库比文件新或文件缺失的记录，直接重建可能丢掉有效更正。');
    process.exit(1);
  }
  const n = _internal.reindexAll();
  _internal.refreshSig();
  console.log(`重建完成：${n}/${total} 条。请运行 memory-lint 与 recall-bench 复核。`);
}
