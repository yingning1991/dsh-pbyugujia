#!/usr/bin/env node
/**
 * ctx.mjs —— 当前会话离压缩线还有多远（2026-11-05 立）
 *
 * 为什么：搬家决策一直按「花多少钱」算，真正的风险是「上下文快到压缩线」。
 * 压缩线不是 80 万——deepseek-flash 输出上限 256k，按 compaction-basic 的公式：
 *   threshold = floor(min(W × 0.8, W − O − headroom))，W=1,000,000，O=256,000，headroom=65,536
 *   = 678,464
 * 这个数会随窗口/输出上限变，所以本工具每次从会话文件和配置现算，不写死结论。
 *
 * 用法：
 *   node tools/ctx.mjs           # 当前会话：现在多少、峰值多少、离阈值多少
 *   node tools/ctx.mjs --line    # 一行，给复盘/搬家前
 *
 * 只读当前会话文件，零模型调用。
 */
import fs from 'node:fs';
const { readFileSync, existsSync, readdirSync } = fs;
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { costOf } from './cost.mjs';

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SID = process.env.DSH_SESSION_ID || '';
const HEADROOM = 65536; // dsh-compaction-basic 默认余量
const WARN_PREPARE = 600000; // 安全线：到 600k 必须写保护清单
// 主理人 2026-12-03 定：只盯窗口百分比，过 30% 就提醒（原 11-06/12-02 的 25%/30%/35% 各档、以及按钱判断的线，全部作废）；
// 更早 11-05「过 30% 才明显增多」、11-10 的 60% 也都不再是判据。
const MOVE_PCT = 0.30;   // 提醒线（2026-12-03 主理人定：盯百分比，过 30% 就提醒；价格不再当判据）
// 主理人 2026-11-06 定（钱线，压在百分比之上）：看「单次请求」多少钱，过 ¥0.1 就搬。
// 依据是他当晚的原话「这次搬家不到一毛。对话超过一毛一次我就搬家」——搬家成本 < 1 毛，单次过线则搬一次就回本。
// 百分比两档只当仪表盘参考，真触发看这个数。
const MOVE_YUAN = 0.1;

// 本会话今日的单次均价（分母要报出来；失败请求不计入，跟 cost.mjs 一致）
function sessionCost() {
  try {
    const day = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    const uf = path.join(HOME, 'token-usage', `usage-${day}.jsonl`);
    if (!existsSync(uf)) return null;
    let n = 0, sum = 0;
    for (const line of readFileSync(uf, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.sessionId !== SID) continue;
      if (String(j.requestId || '').startsWith('failure')) continue;
      n++; sum += costOf(j.time, j.usage || {});
    }
    return n ? { n, sum, avg: sum / n } : null;
  } catch { return null; }
}


// 2026-11-15 加（pending ctxsplit）：静态前缀体量——每轮都会注入的那几份，一共多少字、占窗口几成。
// 依据：借 dsh-context 的分层堆叠条；今天动 CORE 时只有直觉没有表，加一条前要先看得见它占几成。
const STATIC_FILES = [
  ["CORE", path.join(HOME, "pbyugujia", "CORE.md")],
  ["AGENTS", path.join(HOME, "AGENTS.md")],
  ["人格", path.join(HOME, "pbyugujia", "SOUL.md")],
  ["记忆", path.join(HOME, "memory", "MEMORY.md")],
];
function staticPrefix(W) {
  const parts = []; let chars = 0;
  for (const [name, f] of STATIC_FILES) {
    let n = 0;
    try { n = readFileSync(f, "utf8").length; } catch {}
    if (!n) continue;
    parts.push({ name, chars: n }); chars += n;
  }
  return { chars, pct: W ? (chars / W) * 100 : 0, parts };
}

// 找当前会话文件
function findSession() {
  const root = path.join(HOME, 'sessions');
  if (!existsSync(root)) return null;
  for (const ws of readdirSync(root)) {
    const dir = path.join(root, ws, SID);
    const f = path.join(dir, 'session.v4.jsonl.zstd');
    if (existsSync(f)) return f;
  }
  return null;
}

// 窗口和输出上限：从配置/请求头现读
function readLimits(file) {
  let W = 1000000, O = 256000;
  try {
    const patch = readFileSync(path.join(HOME, 'profiles/web/cordis.patch.yml'), 'utf8');
    const m = patch.match(/contextWindow:\s*(\d+)/);
    if (m) W = Number(m[1]);
  } catch {}
  try {
    const out = execFileSync('zstd', ['-d', '-c', file], { maxBuffer: 512 * 1024 * 1024 }).toString('utf8');
    let last = null, peak = 0, steps = 0;
    for (const line of out.split('\n')) {
      if (!line) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      const cfg = j.type === 'request/header' ? j.data?.header?.config : null;
      if (cfg && cfg.maxTokens) O = cfg.maxTokens;
      const u = j.data?.usage;
      if (u) {
        steps++;
        const ctx = (u.inputTokens || 0) + (u.cacheReadTokens || 0);
        last = ctx;
        if (ctx > peak) peak = ctx;
      }
    }
    return { W, O, last, peak, steps };
  } catch { return { W, O, last: null, peak: null, steps: 0 }; }
}

const f = findSession();
if (!f) { console.log('找不到当前会话文件（DSH_SESSION_ID=' + SID + '）'); process.exit(2); }
const { W, O, last, peak, steps } = readLimits(f);
const threshold = Math.floor(Math.min(W * 0.8, W - O - HEADROOM));
const winPct = last == null ? 0 : Math.round((last / W) * 100);      // 右下角口径：占窗口
const thrPct = last == null ? 0 : Math.round((last / threshold) * 100); // 占压缩线（内部参考）
const left = last == null ? null : threshold - last;
const moveLine = Math.floor(W * MOVE_PCT);
const level = last == null ? '未知' : last >= threshold ? '已压/该压' : last >= WARN_PREPARE ? '必须备包' : last >= moveLine ? '到线（过 30%）' : '宽裕';

const money = sessionCost();
const moneyTxt = money
  ? `单次 ¥${money.avg.toFixed(3)}（分母 ${money.n} 次，合计 ¥${money.sum.toFixed(3)}）${money.avg >= MOVE_YUAN ? ' ← 过 0.1，该搬' : ''}`
  : '单次 ?（今天还没有本会话的用量记录）';


const SP = staticPrefix(W);
const spDetail = SP.parts.map((x) => x.name + " " + (x.chars / 1000).toFixed(1) + "k").join(" / ");
if (process.argv.includes("--prefix")) {
  console.log(`静态前缀 ${(SP.chars / 1000).toFixed(1)}k 字（${spDetail}）· 占窗口 ${SP.pct.toFixed(1)}%`);
  process.exit(0);
}

if (process.argv.includes('--line')) {
  if (last == null) console.log('上下文：读不到用量');
  else console.log(`窗口 ${winPct}%（${(last / 1000).toFixed(0)}k/${(W / 1000).toFixed(0)}k）；压缩线 ${(threshold / 1000).toFixed(0)}k（${thrPct}%）；${level}；提醒线 30%`);
} else {
  console.log(`当前会话 ${String(SID).slice(-8)} · ${steps} 次模型请求`);
  console.log(`现在 ${last == null ? '?' : (last / 1000).toFixed(1) + 'k'} / 窗口 ${(W / 1000).toFixed(0)}k（${winPct}%，右下角口径）`);
  console.log(`压缩线 ${(threshold / 1000).toFixed(0)}k（占线 ${thrPct}%${left != null ? `，离压线还剩 ${(left / 1000).toFixed(0)}k` : ''}）`);
  console.log(`峰值 ${(peak / 1000).toFixed(1)}k · 状态：${level}`);
  console.log(`钱线：${moneyTxt}——过 0.1 就搬（搬家 < 0.1，搬一次即回本）`);
  console.log(`静态前缀 ${(SP.chars / 1000).toFixed(1)}k（${spDetail}）· 占窗口 ${SP.pct.toFixed(1)}%`);
  console.log(`口径：W=${W} · O=${O} · headroom=${HEADROOM} → floor(min(0.8W, W−O−headroom))`);
  if (last != null && last >= WARN_PREPARE) console.log('→ 到 600k 了：先写 protected 清单，再考虑搬家。');
  if (last != null && last >= moveLine) console.log(`→ 过 30%（${(moveLine / 1000).toFixed(0)}k）：到线就提醒，收手或换窗。`);
}
