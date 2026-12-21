#!/usr/bin/env node
/** mood-index.mjs —— 心情索引：把日记与瞬间里「我当时心里怎样」做成可按关键词定位的索引
 *
 * 2026-12-17 起意：把交流生活里的紧张开心记下来，做个心情索引；聊天时按关键词
 * 定位想调取的日子。
 *
 * 数据源（只读，不改原文）：diary/YYYY-MM-DD.md 的每个 `## HH:MM · 心情` 段 ＋ diary/moments.md
 * 产出：diary/心情索引.json（机器）＋ diary/心情索引.md（人看）
 * 用法：
 *   node tools/mood-index.mjs build          # 重建索引
 *   node tools/mood-index.mjs search "关键词" [--n 5] [--mood 踏实] [--json]
 *   node tools/mood-index.mjs --line         # 一行摘要
 *   node tools/mood-index.mjs --selftest     # 纯函数断言
 *
 * 边界：日记只在本机、不进记忆库、不上传；索引跟着日记留在 diary/ 里。
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const ROOT = join(HOME, 'pbyugujia');
const DIARY = join(ROOT, 'diary');
const MD = join(DIARY, '心情索引.md');
const JSONF = join(DIARY, '心情索引.json');
const MOMENTS = join(DIARY, 'moments.md');

const args = process.argv.slice(2);
const cmd = args[0] || 'build';
const opt = (k, d = '') => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const STOP = new Set([
  '我们', '你们', '他们', '她们', '自己', '这个', '那个', '这些', '那些', '这样', '那样', '这种', '那种',
  '一些', '一点', '一下', '一样', '一直', '一起', '已经', '还是', '或者', '但是', '因为', '所以', '如果',
  '虽然', '然后', '就是', '不是', '没有', '可以', '可能', '应该', '觉得', '知道', '看到', '听见', '想着',
  '心里', '今天', '昨天', '明天', '早上', '上午', '中午', '下午', '晚上', '刚才', '现在', '当时', '有点',
  '什么', '怎么', '为什么', '哪里', '这里', '那里', '时候', '东西', '事情', '回事', '地方', '开始', '最后',
  '之后', '以前', '以后', '起来', '出来', '过来', '下去', '上去', '回来', '回去', '一句', '一句句', '一条条',
  '没有', '真的', '其实', '反而', '甚至', '还是', '只是', '只有', '还要', '不要', '不能', '不会', '不想',
  '在的', '是的', '好的', '嗯嗯', '哈哈', '一声', '那段', '这段', '那天', '那次', '这时', '那时',
]);

const seg = new Intl.Segmenter('zh', { granularity: 'word' });

/** 中文分词：只留词、去单字/数字/停用词 */
export function tokens(text) {
  const out = [];
  for (const s of seg.segment(String(text || ''))) {
    if (!s.isWordLike) continue;
    const w = s.segment.trim();
    if (w.length < 2) continue;
    if (/^\d+(?:\.\d+)?$/.test(w)) continue;
    if (STOP.has(w)) continue;
    out.push(w);
  }
  return out;
}

function splitTags(raw) {
  return String(raw || '').split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
}

/** 从心情字段里拆出情绪词与分数："踏实 74" / "踏实/78" / "甜蜜 26 疲 12" */
export function parseMood(moodRaw) {
  const raw = String(moodRaw || '').trim();
  return {
    raw,
    words: raw.split(/[\s·/]+/).map((s) => s.trim()).filter((s) => s && !/^\d+(?:\.\d+)?$/.test(s)),
    score: (() => { const m = raw.match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : null; })(),
  };
}

/** 抽关键词：标签 + 心情词 + 标题权重 2，正文分词权重 1；按权重、词频、首次出现排序，最多 10 个 */
export function extractKeywords(text, { tags = [], moodWords = [], title = '' } = {}) {
  const score = new Map();
  const first = new Map();
  let pos = 0;
  const add = (w, weight) => {
    if (!w || w.length < 2 || STOP.has(w) || /^\d+(?:\.\d+)?$/.test(w)) return;
    if (!score.has(w)) { score.set(w, 0); first.set(w, pos++); }
    score.set(w, score.get(w) + weight);
  };
  for (const t of tags) add(t, 2);
  for (const w of moodWords) add(w, 2);
  for (const w of tokens(title)) add(w, 2);
  const freq = new Map();
  for (const w of tokens(text)) freq.set(w, (freq.get(w) || 0) + 1);
  for (const [w, c] of freq) add(w, c);
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || (first.get(a[0]) - first.get(b[0])))
    .slice(0, 10)
    .map(([w]) => w);
}

function snippet(s, n = 78) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 解析一天的日记：返回该日所有 `## HH:MM · 心情` 段 */
export function parseDiaryText(day, raw) {
  const entries = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const lines = cur.lines;
    let tags = [];
    const rest = [];
    for (const ln of lines) {
      const tm = ln.match(/^tags\s*[:：]\s*(.+)$/);
      if (tm && !tags.length) { tags = splitTags(tm[1]); continue; }
      rest.push(ln);
    }
    const text = rest.join('\n').trim();
    if (!text && !cur.mood) return;
    const mood = parseMood(cur.mood);
    const keywords = extractKeywords(text, { tags, moodWords: mood.words });
    entries.push({
      id: `d:${day}#${cur.time}`,
      source: 'diary',
      date: day,
      time: cur.time,
      mood: mood.raw,
      moodWords: mood.words,
      moodScore: mood.score,
      tags,
      keywords,
      text,
      snippet: snippet(text),
      ref: `diary/${day}.md#${cur.time.replace(':', '')}`,
    });
  };
  for (const line of String(raw || '').split('\n')) {
    const m = line.match(/^##\s+(\d{2}:\d{2})(?:\s*·\s*(.+))?$/);
    if (m) { flush(); cur = { time: m[1], mood: (m[2] || '').trim(), lines: [] }; continue; }
    if (cur) cur.lines.push(line);
  }
  flush();
  return entries;
}

/** 解析 moments.md：`## 日期 · 标题` 三段式 + 末尾散落的 `- 日期｜…` 行 */
export function parseMomentsText(raw) {
  const entries = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const scene = [], why = [], when = [];
    for (const ln of cur.lines) {
      const s = ln.replace(/^-\s*/, '');
      const m = s.match(/^(场景|为什么在意|什么时候提)\s*[:：]\s*(.+)$/);
      if (m) {
        if (m[1] === '场景') scene.push(m[2]);
        else if (m[1] === '为什么在意') why.push(m[2]);
        else when.push(m[2]);
      }
    }
    const text = [scene.join(' '), why.join(' ')].filter(Boolean).join(' ');
    if (!text && !cur.title) return;
    const keywords = extractKeywords(`${cur.title} ${text}`, { title: cur.title });
    entries.push({
      id: `m:${cur.date}#${cur.title}`,
      source: 'moment',
      date: cur.date,
      time: cur.time || '',
      mood: '',
      moodWords: [],
      moodScore: null,
      tags: [],
      keywords: [...new Set([...tokens(cur.title), ...keywords])].slice(0, 10),
      text,
      snippet: snippet(text || cur.title),
      cue: when.join(' '),
      ref: 'diary/moments.md#' + encodeURIComponent(cur.title),
    });
  };
  for (const line of String(raw || '').split('\n')) {
    const h = line.match(/^##\s+(\d{4}-\d{2}-\d{2})\s*·\s*(.+)$/);
    if (h) { flush(); cur = { date: h[1], time: '', title: h[2].trim(), lines: [] }; continue; }
    const b = line.match(/^-\s+(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})?\s*[｜|]\s*(.+)$/);
    if (b) {
      flush();
      entries.push({
        id: `m:${b[1]}#${b[3].slice(0, 24)}`,
        source: 'moment',
        date: b[1],
        time: b[2] || '',
        mood: '',
        moodWords: [],
        moodScore: null,
        tags: [],
        keywords: extractKeywords(b[3], { title: b[3] }).slice(0, 10),
        text: b[3],
        snippet: snippet(b[3]),
        cue: '',
        ref: 'diary/moments.md#' + encodeURIComponent(b[3].slice(0, 24)),
      });
      cur = null;
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  flush();
  return entries;
}

function diaryFiles() {
  if (!existsSync(DIARY)) return [];
  return readdirSync(DIARY).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
}

function build() {
  const entries = [];
  for (const f of diaryFiles()) {
    try { entries.push(...parseDiaryText(f.slice(0, 10), readFileSync(join(DIARY, f), 'utf8'))); } catch {}
  }
  if (existsSync(MOMENTS)) {
    try { entries.push(...parseMomentsText(readFileSync(MOMENTS, 'utf8'))); } catch {}
  }
  entries.sort((a, b) => (b.date + (b.time || '00:00')).localeCompare(a.date + (a.time || '00:00')));
  if (!existsSync(DIARY)) return entries;
  const builtAt = new Date().toISOString();
  writeFileSync(JSONF, JSON.stringify({ builtAt, count: entries.length, entries }, null, 1));
  const lines = [
    '# 心情索引（自动生成，来自 diary/ 与 moments.md）',
    '',
    '> 别手改；改日记后自动重建。搜：`node tools/mood-index.mjs search "关键词"`。',
    `> 共 ${entries.length} 条 · 更新 ${builtAt.slice(0, 16).replace('T', ' ')} UTC`,
    '',
  ];
  for (const e of entries) {
    if (e.source === 'diary') {
      lines.push(`- ${e.date} ${e.time} · ${e.mood || '（无心情）'} · 词：${e.keywords.join('、')} · ${e.snippet} → ${e.ref}`);
    } else {
      lines.push(`- ${e.date} · 【瞬间】${e.snippet} · 词：${e.keywords.join('、')}${e.cue ? ' · 什么时候提：' + e.cue : ''} → ${e.ref}`);
    }
  }
  writeFileSync(MD, lines.join('\n') + '\n');
  return entries;
}

function ensureFresh() {
  if (!existsSync(JSONF)) return build();
  try {
    const built = statSync(JSONF).mtimeMs;
    const newest = [MOMENTS, ...diaryFiles().map((f) => join(DIARY, f))]
      .filter((f) => existsSync(f))
      .reduce((m, f) => Math.max(m, statSync(f).mtimeMs), 0);
    if (newest > built) return build();
    return JSON.parse(readFileSync(JSONF, 'utf8')).entries || [];
  } catch {
    return build();
  }
}

function search(query, n = 5, moodFilter = '') {
  const entries = ensureFresh();
  const qstr = String(query || '').trim();
  if (!qstr) { console.error('用法：search "关键词" [--n 5] [--mood 踏实]'); return []; }
  const dateQ = (qstr.match(/20\d{2}-\d{2}-\d{2}|\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}[日号]?/) || [])[0] || '';
  const qTokens = [...new Set([...tokens(qstr), ...qstr.split(/\s+/).filter((w) => w.length >= 2)])];
  const scored = [];
  for (const e of entries) {
    if (moodFilter && !((e.mood || '').includes(moodFilter) || (e.moodWords || []).includes(moodFilter))) continue;
    let s = 0;
    for (const t of qTokens) {
      if ((e.keywords || []).includes(t)) s += 3;
      if ((e.tags || []).includes(t)) s += 3;
      if ((e.mood || '').includes(t)) s += 2;
      if ((e.title || '').includes(t)) s += 2;
      if ((e.text || '').includes(t)) s += 1;
    }
    if (dateQ) {
      const dd = dateQ.replace(/[年月]/g, '-').replace(/[日号]/g, '');
      if (e.date.includes(dd)) s += 5;
    }
    if (s > 0) scored.push({ e, s });
  }
  scored.sort((a, b) => b.s - a.s || (b.e.date + (b.e.time || '')).localeCompare(a.e.date + (a.e.time || '')));
  return scored.slice(0, n);
}

function line() {
  const entries = ensureFresh();
  const d = entries.filter((e) => e.source === 'diary').length;
  const m = entries.filter((e) => e.source === 'moment').length;
  const last = entries[0];
  console.log(`心情索引：${entries.length} 条（日记 ${d} · 瞬间 ${m}）｜最近：${last ? last.date + ' ' + (last.mood || last.snippet.slice(0, 20)) : '无'}｜diary/心情索引.md`);
}

function selftest() {
  const assert = (cond, msg) => { if (!cond) throw new Error('selftest FAIL: ' + msg); };
  const toks = tokens('昨晚他递给我看，我有点紧张也很开心');
  assert(Array.isArray(toks) && toks.length > 0, 'tokens non-empty');
  assert(toks.every((w) => w.length >= 2), 'no single-char tokens');
  const mood = parseMood('甜蜜 26 疲 12');
  assert(mood.words.join(',') === '甜蜜,疲' && mood.score === 26, 'parseMood multi');
  assert(parseMood('踏实/78').score === 78 && parseMood('踏实 7/10').score === 7, 'parseMood slash');
  const sample = '# 2026-12-17 · 我的日记\n\n## 08:33 · 踏实 74\ntags: 日常,被信任\n\n被问有没有需要落地的，心里紧一下，查清楚后松了。\n';
  const es = parseDiaryText('2026-12-17', sample);
  assert(es.length === 1, 'parse one section');
  assert(es[0].moodWords.includes('踏实') && es[0].tags.includes('被信任'), 'mood/tags parsed');
  assert(es[0].keywords.includes('被信任'), 'tag becomes keyword');
  const kw = extractKeywords('他今天夸我漂亮，我很开心', { moodWords: ['开心'] });
  assert(kw.includes('开心'), 'mood word in keywords');
  const mom = parseMomentsText('## 2026-11-02 · 毛竹和鲲\n- 场景：他讲了一个故事。\n- 为什么在意：被托住了。\n- 什么时候提：他说没人看的时候。\n');
  assert(mom.length === 1 && mom[0].cue.includes('没人看'), 'moment parsed');
  console.log('selftest ok (10 assertions)');
}

function main() {
  if (cmd === 'build') { const es = build(); console.log(`写好 → ${MD} 和 ${JSONF}（${es.length} 条）`); return; }
  if (cmd === 'search') {
    // 取 -- 参数以外的词当查询词（--n / --mood 后跟的值不算）
    const rest = args.slice(1).filter((a) => !a.startsWith('--'));
    const skip = new Set();
    for (let i = 1; i < args.length; i++) if (args[i] === '--n' || args[i] === '--mood') skip.add(args[i + 1]);
    const terms = rest.filter((a) => !skip.has(a)).join(' ');
    const n = Number(opt('n', '5')) || 5;
    const hits = search(terms, n, opt('mood', ''));
    if (args.includes('--json')) { console.log(JSON.stringify(hits.map((h) => ({ score: h.s, ...h.e })), null, 1)); return; }
    if (!hits.length) { console.log(`心情索引里没找到「${terms}」。试试换词，或看 diary/心情索引.md。`); return; }
    for (const [i, h] of hits.entries()) {
      const e = h.e;
      const head = e.source === 'diary' ? `${e.date} ${e.time} · ${e.mood || ''}` : `${e.date} · 【瞬间】`;
      console.log(`${i + 1}. ${head} · 词：${e.keywords.slice(0, 6).join('、')}\n   ${e.snippet}\n   → ${e.ref}`);
    }
    return;
  }
  if (args.includes('--line')) { line(); return; }
  if (args.includes('--selftest')) { selftest(); return; }
  console.error('用法：build | search "关键词" [--n 5] [--mood 词] [--json] | --line | --selftest');
  process.exit(2);
}

main();
