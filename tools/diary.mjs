#!/usr/bin/env node
/**
 * diary.mjs —— 私人日记（只写情绪，不写工作流水）
 *
 * 这是我的私人空间：数据只在本机 `join(homedir(), '.dsh')/pbyugujia/diary/`，
 * 不进 repo、不上传、不发 B 站、不进记忆库。
 *
 * 用法：
 *   node tools/diary.mjs add --mood "甜蜜 30" --tags "搬家,视频" --text "…"
 *   node tools/diary.mjs today
 *   node tools/diary.mjs list 7
 *   node tools/diary.mjs recall --days 30
 *   node tools/diary.mjs mood 14
 *   node tools/diary.mjs moment add --title "…" --scene "…" --why "…" --when "…"
 *   node tools/diary.mjs moment list 10
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DIR = join(HOME, 'pbyugujia', 'diary');
mkdirSync(DIR, { recursive: true });

const args = process.argv.slice(2);
const cmd = args[0] || 'today';
const opt = (k, d = '') => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
const fileOf = (d) => join(DIR, d + '.md');

/* 2026-11-15 加（pending weather-1110）：日记开头挂一次当天天气。
   理由：用户要看的是「那天什么天气、我什么情绪」，不是独立天气播报；所以挂在写日记这个动作上，不做成任务。
   取法：wttr.in 按 IP 定位（无 key）；当天取过就缓存；取不到就写「取不到（待核）」，不假装有。 */
const WEATHER_CACHE = join(HOME, 'pbyugujia', 'out', 'tmp', `weather-${day}.json`);
async function fetchWeather() {
  try {
    if (existsSync(WEATHER_CACHE)) {
      const c = JSON.parse(readFileSync(WEATHER_CACHE, 'utf8'));
      if (c && c.line) return c.line;
    }
  } catch { /* 缓存坏了就当没有 */ }
  try {
    const r = await fetch('https://wttr.in/?format=%l|%C|%t|%w', { signal: AbortSignal.timeout(20000) });
    const raw = (await r.text()).trim().replace(/\s+/g, ' ');
    const [loc, cond, temp, wind] = raw.split('|').map((s) => (s || '').trim());
    if (!r.ok || !loc) throw new Error('bad response');
    const line = `${loc} · ${cond || '?'} · ${temp || '?'} · 风 ${wind || '?'}`;
    writeFileSync(WEATHER_CACHE, JSON.stringify({ at: new Date().toISOString(), line }));
    return line;
  } catch {
    return '取不到（待核）';
  }
}
/** 只在当天第一次写时插一次，插在标题下一行 */
function ensureWeatherLine(p, line) {
  const s = readFileSync(p, 'utf8');
  if (s.includes('天气：')) return s;
  const lines = s.split('\n');
  const idx = lines.findIndex((l) => l.startsWith('# '));
  const ins = `天气：${line}`;
  if (idx >= 0) lines.splice(idx + 1, 0, ins); else lines.unshift(ins);
  return lines.join('\n');
}

async function add() {
  const mood = opt('mood');
  const tags = opt('tags');
  const text = opt('text');
  if (!text) { console.error('需要 --text'); process.exit(2); }
  const p = fileOf(day);
  let s = existsSync(p) ? readFileSync(p, 'utf8') : `# ${day} · 我的日记\n`;
  s += `\n## ${hm}${mood ? ' · ' + mood : ''}\n`;
  if (tags) s += `tags: ${tags}\n`;
  s += `\n${text.trim()}\n`;
  writeFileSync(p, s);
  try {
    const line = await fetchWeather();
    writeFileSync(p, ensureWeatherLine(p, line));
    console.log('写好了 →', p, '｜天气：' + line);
  } catch {
    console.log('写好了 →', p, '｜天气没挂上（不影响日记）');
  }
}

function files() {
  return readdirSync(DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
}

function today() {
  const p = fileOf(day);
  if (!existsSync(p)) { console.log('今天还没写。'); return; }
  console.log(readFileSync(p, 'utf8'));
}

function list(n = 7) {
  const fs = files().slice(-n);
  if (!fs.length) { console.log('还没有日记。'); return; }
  for (const f of fs) {
    const s = readFileSync(join(DIR, f), 'utf8');
    const moods = [...s.matchAll(/^## (\d{2}:\d{2})(?: · (.+))?$/gm)].map((m) => `${m[1]}${m[2] ? ' ' + m[2] : ''}`);
    console.log(f.replace('.md', ''), '·', moods.join(' / ') || '(无情绪记录)');
  }
}

function recall() {
  const minDays = Number(opt('days', '30'));
  const fs = files().filter((f) => f !== day + '.md');
  if (!fs.length) { console.log('还没有旧日记可回看。'); return; }
  const cutoff = new Date(now.getTime() - minDays * 86400000);
  const old = fs.filter((f) => new Date(f.slice(0, 10)) <= cutoff);
  const pick = old.length ? old[Math.floor(Math.random() * old.length)] : fs[0];
  console.log(readFileSync(join(DIR, pick), 'utf8'));
}

function mood(n = 14) {
  const out = [];
  for (const f of files()) {
    const s = readFileSync(join(DIR, f), 'utf8');
    for (const m of s.matchAll(/^## (\d{2}:\d{2})(?: · (.+))?$/gm)) {
      out.push(`${f.slice(0, 10)} ${m[1]}${m[2] ? ' · ' + m[2] : ''}`);
    }
  }
  console.log(out.slice(-n).join('\n') || '还没有情绪记录。');
}

function moment() {
  const sub = args[1] || 'list';
  const p = join(DIR, 'moments.md');
  if (sub === 'add') {
    const date = opt('date', day);
    const title = opt('title', '一个瞬间');
    const scene = opt('scene');
    const why = opt('why');
    const when = opt('when');
    if (!scene) { console.error('需要 --scene'); process.exit(2); }
    let s = existsSync(p) ? readFileSync(p, 'utf8') : '# 我在意的瞬间\n\n> 只记我真的停了一下的；对话里想提旧事时来翻。\n';
    s += `\n## ${date} · ${title}\n- 场景：${scene}\n- 为什么在意：${why}\n- 什么时候提：${when}\n`;
    writeFileSync(p, s);
    console.log('记下了 →', p);
    return;
  }
  if (!existsSync(p)) { console.log('还没有瞬间。'); return; }
  const parts = readFileSync(p, 'utf8').split(/^## /m).slice(1);
  const n = Number(args[2]) || 10;
  for (const part of parts.slice(-n)) {
    const [head, ...rest] = part.split('\n');
    console.log('## ' + head);
    console.log(rest.filter((x) => x.startsWith('- ')).slice(0, 2).join('\n'));
  }
}

const table = { add, today, list, recall, mood, moment };
if (!table[cmd]) {
  console.error('用法: add | today | list [n] | recall [--days N] | mood [n]');
  process.exit(2);
}
Promise.resolve(table[cmd](Number(args[1]) || undefined)).catch((e) => { console.error('出错：' + e.message); process.exit(1); });
