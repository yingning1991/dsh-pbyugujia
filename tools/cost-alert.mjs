#!/usr/bin/env node
/** cost-alert.mjs —— 本窗花费哨兵（2026-12-03 主理人：相关判断都按 3 元；原 11-23 定 2 元）
 *
 * 为什么有它：cost.mjs 是当天总账、taskbudget.mjs 是任务小票，都不回答
 * 「我现在这个窗口还能不能接着干」。主理人说他算得快，超线往往是事后才发现——
 * 所以需要一个便宜到可以每几轮跑一次的检查：只读本地 token-usage，零算力。
 *
 * 用法：
 *   node tools/cost-alert.mjs                  # 本会话（DSH_SESSION_ID），阈值 3
 *   node tools/cost-alert.mjs 59100be6         # 指定会话前 8 位
 *   node tools/cost-alert.mjs --threshold 2 --json
 *   node tools/cost-alert.mjs --quiet          # 只出错时才打印
 *
 * 退出码：0 还宽裕 / 1 接近线（≥80% 阈值） / 2 已到线，该换窗口
 * 口径：价表唯一来源是 cost.mjs（import costOf，不另写单价）。
 * 边界：它只报警，停不住正在跑的回合；硬刹车要引擎钩子（引擎没有，见 taskbudget.mjs 同一句）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { costOf } from './cost.mjs';

const HOME = process.env.DSH_HOME || `${process.env.HOME}/.dsh`;
const UDIR = path.join(HOME, 'token-usage');
const STATE = path.join(HOME, 'pbyugujia', 'out', 'tmp', 'cost-alert-state.json');

const argv = process.argv.slice(2);
const opt = { threshold: 3, dayCap: 3, json: false, quiet: false, session: null };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--threshold') opt.threshold = Number(argv[++i]);
  else if (a === '--day-cap') opt.dayCap = Number(argv[++i]);
  else if (a === '--session') opt.session = argv[++i];
  else if (a === '--json') opt.json = true;
  else if (a === '--quiet') opt.quiet = true;
  else if (!a.startsWith('--')) opt.session = a;
}
if (!Number.isFinite(opt.threshold) || opt.threshold <= 0) opt.threshold = 3;
if (!Number.isFinite(opt.dayCap) || opt.dayCap <= 0) opt.dayCap = 3;

// 本会话：参数 > DSH_SESSION_ID > 空（全网）
const rawSession = opt.session || process.env.DSH_SESSION_ID || '';
// 允许传前 8 位
const matchSession = (id) => {
  if (!rawSession) return true;
  if (!id) return false;
  return id === rawSession || id.startsWith(rawSession) || id.includes(rawSession);
};

// 窗口不会超过 7 天：只扫最近 8 天的文件
const files = fs.existsSync(UDIR)
  ? fs.readdirSync(UDIR).filter((f) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-8)
  : [];
const DAY = 24 * 3600e3;
const cutoff = Date.now() - 8 * DAY;

let cost = 0, turns = 0, miss = 0, hit = 0, outTok = 0;
let firstAt = 0, lastAt = 0;
for (const f of files) {
  const full = path.join(UDIR, f);
  let text = '';
  try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const t = r.time || 0;
    if (t < cutoff) continue;
    if (!matchSession(r.sessionId)) continue;
    const u = r.usage || {};
    cost += costOf(t, u);
    turns++;
    miss += u.inputTokens || 0;
    hit += u.cacheReadTokens || 0;
    outTok += u.outputTokens || 0;
    if (!firstAt || t < firstAt) firstAt = t;
    if (t > lastAt) lastAt = t;
  }
}

// 第二层：今天一共花了多少（跨所有窗口）——单窗到线不等于该换窗，日额度见底才是该收手
const todayStr = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
let dayCost = 0;
try {
  const tf = path.join(UDIR, `usage-${todayStr}.jsonl`);
  if (fs.existsSync(tf)) {
    for (const line of fs.readFileSync(tf, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      dayCost += costOf(r.time || 0, r.usage || {});
    }
  }
} catch { /* 读不到就当 0，不影响本窗判断 */ }
const dayCap = opt.dayCap;
const dayLeft = dayCap - dayCost;
const dayState = dayLeft <= 0 ? 2 : dayLeft <= dayCap * 0.2 ? 1 : 0;

const th = opt.threshold;
const pct = cost / th;
const state = pct >= 1 ? 2 : pct >= 0.8 ? 1 : 0;
// 取两层里更紧的一层当标签：只报本窗会把「今日见底」藏起来
const effective = Math.max(state, dayState);
const label = ['还宽裕', '接近线', '已到线'][effective];
const sessShort = rawSession ? rawSession.replace(/^session-/, '').slice(0, 8) : '全部会话';
const mins = firstAt ? Math.max(1, Math.round((lastAt - firstAt) / 60000)) : 0;

// 同一窗口同一个 0.1 元档只喊一次；跨过档位或者首次超线才喊
let told = false, prev = null;
try { prev = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { /* 首次 */ }
const bucket = Math.floor(cost * 10);
const key = `${sessShort}:${bucket}`;
if (state >= 1) {
  if (!prev || prev.key !== key) {
    told = true;
    fs.writeFileSync(STATE, JSON.stringify({ key, sess: sessShort, cost: +cost.toFixed(3), at: Date.now(), state }));
  }
}

const head = `[本窗 ${cost.toFixed(2)} / 线 ${th}] · [今日 ${dayCost.toFixed(2)} / 上限 ${dayCap}] ${label}`;
const detail = `${sessShort} · ${turns} 轮 · ${mins} 分钟 · 命中 ${(hit / 1e6).toFixed(2)}M / 未命中 ${(miss / 1e6).toFixed(2)}M / 输出 ${(outTok / 1e3).toFixed(0)}K`;

if (opt.json) {
  console.log(JSON.stringify({ cost: +cost.toFixed(3), threshold: th, dayCost: +dayCost.toFixed(3), dayCap, dayState, state, label, turns, minutes: mins, session: sessShort, told }, null, 2));
} else if (!opt.quiet || state >= 1) {
  console.log(head);
  console.log(detail);
  if (dayState === 2) {
    console.log(`⛔ 今日额度用完（${dayCost.toFixed(2)}/${dayCap}）：**收手报账，别再换窗**——换窗只是换个地方继续花。`);
  } else if (state === 2) {
    console.log(told ? `⛔ 本窗到线，今日还剩 ${dayLeft.toFixed(2)} 元：收手，把在追的写到 out/tmp/boot-*.md 再换窗。` : '（这个档位已经喊过一次，别重复喊；真停不下来就收尾搬家。）');
  } else if (dayState === 1) {
    console.log(`⚠ 今日只剩 ${dayLeft.toFixed(2)} 元（本窗还剩 ${(th - cost).toFixed(2)}）：长活别再展开，先收在今天这一步。`);
  } else if (state === 1) {
    console.log(`⚠ 只剩 ${(th - cost).toFixed(2)} 元约为 ${Math.max(1, Math.floor((th - cost) / Math.max(0.001, cost / Math.max(turns, 1))))} 轮，长活别再展开，收在今天这一步之内。`);
  }
}
process.exit(state);
