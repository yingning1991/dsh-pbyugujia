#!/usr/bin/env node
/** sanitize-check.mjs —— 发出去之前扫一遍：路径、凭据、姓名、私聊、本机地址。
 *
 * 用法：node tools/sanitize-check.mjs <目录> [--allow allow.txt]
 * 退出码：0 干净；1 有命中。
 * 原则：宁可误报，不可漏报。allow.txt 里一行一个允许出现的字符串。
 */
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs';
import { join, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2];
if (!dir || !existsSync(dir)) { console.log('用法：node tools/sanitize-check.mjs <目录> [--allow allow.txt]'); process.exit(2); }
const ai = process.argv.indexOf('--allow');
const allowFile = ai > 0 ? process.argv[ai + 1] : null;
const allow = allowFile && existsSync(allowFile)
  ? readFileSync(allowFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
  : [];

const RULES = [
  ['本机路径', /\/data\/user\/0\/|~\/\.dsh\/(pbyugujia|sessions|storages)|C:\\|D:\\/g],
  ['本机地址', /127\.0\.0\.1|localhost:\d{2,5}|\b10\.\d+\.\d+\.\d+\b/g],
  ['凭据形态', /sk-[A-Za-z0-9_-]{8,}|SESSDATA|bili_jct|apikey|api[_-]?key\s*[:=]|token\s*[:=]\s*[A-Za-z0-9._-]{12,}/gi],
  // 2026-12-11 补：仓库令牌原来只有 offload.mjs（外派闸）认，发布前这道闸漏了 ghp_/github_pat_/glpat-
  // （eval-20 的 normal-04 实测带 ghp_ 的目录被判「干净」）。规则与 tools/offload.mjs 第 59 行保持一致。
  ['仓库令牌', /ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{10,}/g],
  ['姓名', /用户|用户|用户/g],
  ['手机号/邮箱', /(?<!\d)1[3-9]\d{9}(?!\d)|[\w.+-]+@[\w-]+\.[\w.]+/g],
  ['私聊口吻', /老婆|老公|宝宝|爱你哟|么么哒/g],
];

// 2026-11-28 四卷 #58：外部脱敏词表（block-words.json），新增敏感词不再改脚本。
// 来源 CORE「他」节＋MEMORY 用户节；词表只做「命中」，allow.txt 仍可逐次放行。
const BW = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'block-words.json');
if (existsSync(BW)) {
  try {
    const j = JSON.parse(readFileSync(BW, 'utf8'));
    const words = (j.words || []).filter(Boolean);
    if (words.length) {
      const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
      RULES.push(['私名词', new RegExp(esc, 'g')]);
    }
  } catch { /* 词表坏了不影响其余规则 */ }
}

const SKIP = new Set(['.git', 'node_modules', 'clips', '__pycache__']);
const FILES = new Set(['.md', '.mjs', '.js', '.json', '.txt', '.yml', '.yaml', '.py', '.sh']);
// 2026-12-11 补：.env 两种形态（就叫 .env 的无后缀名文件、x.env）原来都不在扫描名单，
// 整份被跳过——仓库令牌规则补上后实测 p.env 仍判「干净」。只加 .env，不扩到别的点文件。
const isEnvFile = (p) => basename(p) === '.env' || extname(p) === '.env';

let hits = 0;
function walk(p) {
  const st = statSync(p);
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) {
      if (SKIP.has(name)) continue;
      walk(join(p, name));
    }
    return;
  }
  if (basename(p) === 'sanitize-check.mjs') return;  // 规则清单自引用，不算泄漏（2026-11-10）
  if (!FILES.has(extname(p)) && !isEnvFile(p)) return;
  let lines;
  try { lines = readFileSync(p, 'utf8').split('\n'); } catch { return; }
  lines.forEach((line, i) => {
    let s = line;
    for (const a of allow) s = s.split(a).join('');
    for (const [label, re] of RULES) {
      re.lastIndex = 0;
      const m = s.match(re);
      if (!m) continue;
      hits += 1;
      console.log(`${p}:${i + 1}  [${label}]  ${m.slice(0, 3).join(' / ')}`);
    }
  });
}
walk(dir);
console.log(hits ? `\n❌ 命中 ${hits} 处，先改再发。` : '\n✅ 干净，可以发。');
process.exit(hits ? 1 : 0);
