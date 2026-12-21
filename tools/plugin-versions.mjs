#!/usr/bin/env node
/** plugin-versions.mjs —— 已装插件与 npm 最新版对照（2026-12-06 建，来源：daily-read 读到 dsh-plugins-update）
 *
 * 为什么有它：dsh-plugins-update 解决「插件更新要卸载重装」，我们本机不装它（Android 侧用不上），
 * 但「先知道哪个落后」这一步是通用的。原先是手动一条条 curl，现在一条命令。
 *
 * 用法：node tools/plugin-versions.mjs [--json]
 * 只读：读 profiles/web/node_modules 下每个包的 package.json ＋ registry.npmmirror.com 的 latest。
 * 不升级、不改 profile —— 升级要用户点头（改 profile 属他的载体）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PROFILE = path.join(os.homedir(), '.dsh', 'profiles', 'web', 'node_modules');
const REG = 'https://registry.npmmirror.com';
const asJson = process.argv.includes('--json');

function installed() {
  let names = [];
  try { names = fs.readdirSync(PROFILE); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (n.startsWith('.')) continue;
    const pj = path.join(PROFILE, n, 'package.json');
    try {
      const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (!j.name || !j.version) continue;
      // 只认 DSH 插件：名字带 dsh-，或包里声明了 cordis/dsh 字段。普通依赖库不列。
      const isPlugin = /^(@[^/]+\/)?dsh-/.test(j.name) || j.cordis || j.dsh;
      if (!isPlugin) continue;
      out.push({ name: j.name, version: j.version });
    } catch { /* 目录不是包，跳过 */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function latest(name) {
  try {
    const r = await fetch(`${REG}/${encodeURIComponent(name)}/latest`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return { err: `HTTP ${r.status}` };
    const j = await r.json();
    return { version: j.version };
  } catch (e) {
    return { err: String(e.message || e).slice(0, 60) };
  }
}

function cmp(a, b) {
  const pa = String(a).split(/[.-]/), pb = String(b).split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0', y = pb[i] ?? '0';
    const nx = Number(x), ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) { if (nx !== ny) return nx < ny ? -1 : 1; }
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const rows = [];
for (const p of installed()) {
  const l = await latest(p.name);
  const state = l.err ? '未查到' : cmp(p.version, l.version) === 0 ? '最新' : cmp(p.version, l.version) < 0 ? '落后' : '领先';
  rows.push({ name: p.name, local: p.version, latest: l.version || `(${l.err})`, state });
}

if (asJson) { console.log(JSON.stringify(rows, null, 2)); process.exit(0); }

const behind = rows.filter((r) => r.state === '落后');
const w = Math.max(...rows.map((r) => r.name.length), 10);
console.log(`已装插件 ${rows.length} 个｜落后 ${behind.length} 个\n`);
for (const r of rows) {
  console.log(`${r.name.padEnd(w)}  本地 ${String(r.local).padEnd(10)} 最新 ${String(r.latest).padEnd(10)} ${r.state}`);
}
if (behind.length) {
  console.log(`\n落后清单（升级要用户点头，改 profile 不擅自做）：`);
  for (const r of behind) console.log(`  · ${r.name} ${r.local} → ${r.latest}`);
  process.exitCode = 1;
}