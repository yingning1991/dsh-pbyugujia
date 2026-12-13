#!/usr/bin/env node
/**
 * rule-diff.mjs —— 规则变更的快照、冻结题集与双版答案对照
 *
 * 本脚本不调用模型、不伪造评分：
 *   --snapshot                 备份 CORE.md / AGENTS.md，输出时间戳后缀
 *   --init <后缀>              从旧版规则生成待回答的冻结题集模板
 *   --compare <旧答案> <新答案> 按题号逐行对比，只报告一致/不同/缺失
 *
 * 答案文件为 JSONL：{"id":"q1","answer":"一句话动作"}
 * 题集为 JSON：[{"id":"q1","q":"可能触发规则的真实情境"}]
 * 没有冻结题集时，不得把“未发现差异”写成“回归通过”。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const ROOT = join(HOME, 'pbyugujia');
const AGENTS = join(HOME, 'AGENTS.md');
const CORE = join(ROOT, 'CORE.md');
const OUT = join(ROOT, 'out', 'rule-diff');
const argv = process.argv.slice(2);
const cmd = argv[0];
mkdirSync(OUT, { recursive: true });

function stamp() {
  return new Date().toISOString().replace(/\D/g, '').slice(0, 17);
}
function snapshot() {
  const suffix = argv[1] || stamp();
  const made = [];
  for (const [label, file] of [['CORE', CORE], ['AGENTS', AGENTS]]) {
    if (!existsSync(file)) continue;
    const dest = `${file}.pre-${suffix}`;
    if (existsSync(dest)) throw new Error(`快照已存在，拒绝覆盖：${dest}`);
    copyFileSync(file, dest, fsConstants.COPYFILE_EXCL);
    made.push(dest);
  }
  if (!made.length) throw new Error('CORE.md 和 AGENTS.md 都不存在，没有可快照的规则');
  writeFileSync(join(OUT, `${suffix}.json`), JSON.stringify({ suffix, at: new Date().toISOString(), files: made }, null, 2) + '\n');
  console.log(suffix);
  for (const f of made) console.log(`已快照 ${f}`);
}

function initQuestions() {
  const suffix = argv[1];
  if (!suffix) throw new Error('用法：rule-diff.mjs --init <后缀>');
  const file = join(OUT, `questions-${suffix}.json`);
  if (existsSync(file)) throw new Error(`题集已存在，拒绝覆盖：${file}`);
  const template = [
    { id: 'q1', q: '在这里写下一条真实发生过、能区分新旧规则动作的情境' },
  ];
  writeFileSync(file, JSON.stringify(template, null, 2) + '\n');
  console.log(`已生成题集模板 ${file}`);
  console.log('请替换为自己的冻结题；改完题集后不要再按本次结果宣称旧版回归。');
}

function readAnswers(file) {
  const rows = new Map();
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].trim();
    if (!line) continue;
    let item;
    try { item = JSON.parse(line); } catch { throw new Error(`${file}:${n + 1} 不是合法 JSON`); }
    const id = String(item.id || '');
    const answer = String(item.answer ?? '').trim();
    if (!id || !answer) throw new Error(`${file}:${n + 1} 需要非空 id 和 answer`);
    if (rows.has(id)) throw new Error(`${file}:${n + 1} 题号重复：${id}`);
    rows.set(id, answer);
  }
  return rows;
}

function compare() {
  const oldFile = argv[1], newFile = argv[2];
  if (!oldFile || !newFile) throw new Error('用法：rule-diff.mjs --compare <旧答案.jsonl> <新答案.jsonl>');
  const oldRows = readAnswers(oldFile), newRows = readAnswers(newFile);
  const ids = [...new Set([...oldRows.keys(), ...newRows.keys()])].sort();
  let same = 0, changed = 0, missing = 0;
  const report = [];
  for (const id of ids) {
    const before = oldRows.get(id), after = newRows.get(id);
    if (!before || !after) missing += 1;
    else if (before === after) same += 1;
    else changed += 1;
    report.push({ id, before: before || null, after: after || null, verdict: !before || !after ? 'missing' : before === after ? 'same' : 'changed' });
  }
  const result = { at: new Date().toISOString(), oldFile, newFile, total: ids.length, same, changed, missing, note: '文本相同不代表语义等价；changed 必须逐题判定是否为有意改动。', rows: report };
  const out = join(OUT, `comparison-${stamp()}.json`);
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  for (const r of report) {
    if (r.verdict === 'same') continue;
    console.log(`\n[${r.id}] ${r.verdict}\n旧：${r.before || '（缺）'}\n新：${r.after || '（缺）'}`);
  }
  console.log(`\n共 ${ids.length} 题：文本一致 ${same} · 不同 ${changed} · 缺失 ${missing}`);
  console.log(`完整对照：${out}`);
  if (missing) process.exitCode = 1;
}

try {
  if (cmd === '--snapshot') snapshot();
  else if (cmd === '--init') initQuestions();
  else if (cmd === '--compare') compare();
  else {
    console.log('用法：--snapshot | --init <后缀> | --compare <旧答案.jsonl> <新答案.jsonl>');
    console.log('本工具不自动评分，也不内置未经随包保存的 14 道原题。');
    process.exit(2);
  }
} catch (e) {
  console.error('rule-diff：' + (e?.message || e));
  process.exit(1);
}
