#!/usr/bin/env node
/**
 * daily-read.mjs —— 读 11 条 / 每日 AI 三件事 的规范流程闸（2026-12-03 建）
 *
 * 为什么：这两个活每天都要跑，但「搜什么、读几条、怎么交」全靠临场想，
 * 结果是同一条重复读、台账缺行、回话搬流水。把机械部分钉死，判断留给人。
 *
 * 用法：
 *   node tools/daily-read.mjs --batch 11            # 开局：今天要交什么、去重清单、检索默认路
 *   node tools/daily-read.mjs --batch ai
 *   node tools/daily-read.mjs --check --batch 11    # 收尾：台账与解读文件是否真的写够
 *   node tools/daily-read.mjs --check --batch ai
 *   node tools/daily-read.mjs --batch 11 --date 2026-12-04
 *
 * 判据（--check 退出码非 0 就是没做完）：
 *   11 条：台账当日 ≥11 行；解读文件存在且「**出处**」≥11 段。
 *   AI 三条：解读文件存在且「**出处**」≥3 段。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOME = process.env.HOME || os.homedir();
const ROOT = path.join(HOME, '.dsh', 'pbyugujia');
const LEDGER = path.join(ROOT, 'notes', '阅读台账.md');
const NOTES = path.join(ROOT, 'notes');
const LAND_LEDGER = path.join(NOTES, '落地账.md');

const args = process.argv.slice(2);
const val = (k, d = '') => {
  const i = args.indexOf(k);
  return i === -1 ? d : (args[i + 1] ?? '');
};
const has = (k) => args.includes(k);

const today = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();
const date = val('--date', today);
const batch = val('--batch', '11');

const fileOf = (b, d) => b === 'ai'
  ? path.join(NOTES, `${d}-每日AI三件事-解读.md`)
  : path.join(NOTES, `${d}-午后读-解读.md`);

function ledgerRows() {
  if (!fs.existsSync(LEDGER)) return [];
  return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(l => /^20\d\d-\d\d-\d\d ·/.test(l));
}

function nameOf(row) {
  const parts = row.split(' · ');
  return (parts[2] || '').replace(/（.*$/, '').trim();
}

function daysAgo(d0, d1) {
  return Math.round((new Date(d1) - new Date(d0)) / 86400000);
}

function show() {
  if (batch === 'ai') {
    console.log(`每日 AI 三件事 · ${date}`);
    console.log('开局：先跑 node tools/watch.mjs（零成本，只报有变化的）');
    console.log('交什么：notes/' + `${date}-每日AI三件事-解读.md` + '（三条 × 五段：出处/它说了什么/我怎么理解/要不要动手/读到哪一步）');
    console.log('落地关：每条末尾写 `落地：<路径>` 或 `情报：<为什么只当情报>`，只写 notes 不算落地');
    console.log('落地账：notes/落地账.md 每落一处记一行（日期｜批次｜来源｜落地物｜路径｜改变哪个动作）');
    console.log('回话：三条结果，每条「出了什么 → 我用得上吗 → 代价」，≤120 字');
    console.log('检索：node tools/search.mjs "词" --n 8（内置 web_search 已废）');
    console.log('收尾：node tools/daily-read.mjs --check --batch ai');
    return;
  }
  const rows = ledgerRows().filter(r => r.startsWith('2026') && daysAgo(r.slice(0, 10), date) <= 30);
  const names = [...new Set(rows.map(nameOf))].filter(Boolean);
  console.log(`读 11 条 · ${date}`);
  console.log(`今天要交：台账 +11 行、notes/${date}-午后读-解读.md（五段 ×11）`);
  console.log(`四词条：① AI/DSH 生态 ② 插件 ③ 记忆方案 ④ 省 token（各 2 条）；B 类 3 条我自己挑`);
  console.log(`去重：近 30 天已读 ${rows.length} 条 / ${names.length} 个来源，别重复——`);
  console.log('  ' + names.slice(-24).join('、') + (names.length > 24 ? ' …' : ''));
  console.log('检索：node tools/search.mjs "词" --n 8；要正文 --extract <url>；最多 2 页');
  console.log('落地关：每条末尾写 `落地：<路径>` 或 `情报：<为什么只当情报>`，只写 notes 不算落地');
  console.log('落地账：notes/落地账.md 每落一处记一行（日期｜批次｜来源｜落地物｜路径｜改变哪个动作）');
  console.log('回话：≤5 行——读了几条、哪几处落了地（改了哪个动作）、路径');
  console.log('收尾：node tools/daily-read.mjs --check --batch 11');
}

function check() {
  const f = fileOf(batch, date);
  const need = batch === 'ai' ? 3 : 11;
  const rows = ledgerRows().filter(r => r.startsWith(date));
  const exists = fs.existsSync(f);
  const body = exists ? fs.readFileSync(f, 'utf8') : '';
  const segs = (body.match(/\*\*出处\*\*/g) || []).length;
  // 逐行数裁决：允许 `- A1 … → 情报：`、`**落地**：…` 这些写法
  let lands = 0, intel = 0;
  const landPaths = [];
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\*/g, '').replace(/^[\s\-\d.、]+/, '');
    if (line.includes('落地：')) {
      lands++;
      // 2026-12-07 加：把「落地：」后面那个路径抓出来，回头核它今天真改过没有
      const m = line.match(/`([^`]+\.(?:md|mjs|json|txt|js|py|yml|yaml))`/)
        || line.match(/((?:notes|tools|out|journal|growth|learnings|tasks|kb)\/[^\s，,（(）)]+)/);
      if (m) landPaths.push({ p: m[1].trim(), line });
    } else if (line.includes('情报：')) intel++;
  }
  // 2026-12-07 加：验收器原先是「正文里出现『落地：』就算落地」，只数字不核文件——
  // 12-07 我就这么在解读里写了「已把 X 写进 Y」，Y 当轮其实一个字没动（文件 mtime 07:56
  // 才被改，解读 07:45 写完）。现在改成核真文件：路径必须存在、且当天改过；
  // 记忆类落地（写「记忆/ fy-」的）不按文件核。声称了但文件没动 = 没落地，判失败。
  const stale = [];
  for (const { p, line } of landPaths) {
    // 路径像文件（notes/ tools/ … 开头）就一律核文件，别被「fy-」这类记忆 id 误当成记忆落地放过
    const looksLikePath = /^(notes|tools|out|journal|growth|learnings|tasks|kb)\//.test(p) || p.startsWith('/');
    if (!looksLikePath && /记忆|fy-\d{6}/.test(line)) continue;
    const abs = path.isAbsolute(p) ? p : path.join(ROOT, p);
    let st;
    try { st = fs.statSync(abs); } catch { stale.push(`${p}（文件不存在）`); continue; }
    const mtimeDay = new Date(st.mtimeMs + 8 * 3600e3).toISOString().slice(0, 10);
    if (mtimeDay !== date) { stale.push(`${p}（最后改动 ${mtimeDay}，不是今天）`); continue; }
    // 2026-12-07 加第二道：光看 mtime 挡不住「改个无关字」。要求落地行写出
    // 「关键词：X」，并去那个文件里查 X 真的在不在。写不出关键词 = 你没真读自己改了什么。
    const kw = line.match(/关键词[：:]\s*([^\s）)，,；;、]+)/);
    if (!kw) { stale.push(`${p}（落地行没写「关键词：X」，没法证明改的是这条阅读要的东西）`); continue; }
    let content = '';
    try { content = fs.readFileSync(abs, 'utf8'); } catch { /* 上面 stat 过了，读不到算空 */ }
    if (!content.includes(kw[1])) stale.push(`${p}（关键词「${kw[1]}」在文件里找不到——写进去的不是这个词）`);
  }
  const ledgerLand = fs.existsSync(LAND_LEDGER)
    ? fs.readFileSync(LAND_LEDGER, 'utf8').split('\n').filter(l => l.startsWith(date)).length
    : 0;
  const fails = [];
  if (!exists) fails.push(`解读文件不存在：${f}`);
  if (lands + intel < need) fails.push(`落地/情报标注 ${lands + intel}/${need} 条——每条都要明确裁决，只写笔记不算`);
  if (stale.length) fails.push(`落地没落到实处：${stale.join('；')}——要么现在去改那个文件，要么把它改成「待落地：下一步做什么」`);
  if (lands > 0 && ledgerLand < lands) fails.push(`落地账当日 ${ledgerLand} 行 < 落地 ${lands} 处`);
  if (segs < need) fails.push(`「出处」段 ${segs} < ${need}`);
  if (batch !== 'ai' && rows.length < 11) fails.push(`台账当日 ${rows.length} 行 < 11`);
  console.log(`[check ${batch} ${date}] 台账 ${rows.length} 行｜解读 ${exists ? '有' : '无'}｜出处段 ${segs}/${need}｜落地 ${lands} 处 / 情报 ${intel} 条｜落地账 ${ledgerLand} 行`);
  if (fails.length) {
    console.log('✗ 没做完：\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('✓ 交齐');
}

if (has('--check')) check();
else show();