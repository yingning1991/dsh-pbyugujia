#!/usr/bin/env node
/**
 * capability.mjs —— 一条命令列出「我现在有什么能力」：工具 / 插件 / 任务 / 检索三路。
 *
 * 2026-11-09 用户定：「你要做个记忆判断。就是你现在拥有什么能力你记得……避免过段时间你忘记自己能力。」
 * 为什么是生成而不是手写：手抄清单必然和 tools/ 漂移（101 个文件，天天在加），
 * 而每个工具的头注释里本来就写着「xxx.mjs —— 用途」，那就是唯一真源。
 * 所以这里只做一件事：把头注释扫出来，对齐成一张表；缺头注释的单独列，当作待补。
 *
 * 用法：
 *   node tools/capability.mjs            # 生成 notes/能力清单.md 并打印摘要
 *   node tools/capability.mjs --print    # 只打印，不写文件
 *   node tools/capability.mjs --grep 视频  # 按关键词查「我有什么能干这个的」
 *   node tools/capability.mjs --week     # 只出「本周新增与改动」一段（换窗口第一件事）
 *
 * 什么时候用它：接到一个活、不确定有没有现成工具时；他问「你能做什么」时；隔了一阵没碰某条链路时。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const HOME = os.homedir();
const argv = process.argv.slice(2);
const PRINT_ONLY = argv.includes('--print');
const WEEK_ONLY = argv.includes('--week');   // 只出「本周新增与改动」这一段（2026-11-20 修：参数原先没接上，只写文件不打印）
const gIdx = argv.indexOf('--grep');
const GREP = gIdx >= 0 ? (argv[gIdx + 1] || '') : '';

function readHeader(file) {
  let s = '';
  try { s = fs.readFileSync(file, 'utf8').slice(0, 2400); } catch { return null; }
  const lines = s.split('\n').slice(0, 24);
  // 三种写法都认：`/** a.mjs —— 用途`、`// a.mjs —— 用途`、`/**` 换行后 ` * a.mjs —— 用途`
  // 2026-11-10 扩到 .py：PIL/ffmpeg 这类脚本也是能力，只扫 .mjs 会漏（card.py 就被漏过）
    const RE = /^\s*(?:(?:\/\*\*?|\/\/|\*|\"\"\"|#)\s*)?([\w.-]+\.(?:mjs|py))\s*—+\s*(.+?)\s*(?:\*\/|\"\"\")?\s*$/;
  for (const ln of lines) {
    const m = ln.match(RE);
    if (m) return { name: m[1], what: m[2] };
  }
  return null;
}

function firstMeaningful(file) {
  // 头注释没写「——」的，退一步取第一行不以 shebang/import/空 开头的注释
  let s = '';
  try { s = fs.readFileSync(file, 'utf8').slice(0, 1200); } catch { return ''; }
  for (const ln of s.split('\n').slice(0, 20)) {
    const m = ln.match(/^\s*\*\s*(.+?)\s*$/);
    if (m && m[1] && !m[1].startsWith('/')) return m[1];
  }
  return '';
}

// —— 工具 ——
const toolsDir = path.join(ROOT, 'tools');
const tools = [];
const noHeader = [];
const misnamed = [];
for (const f of fs.readdirSync(toolsDir).sort()) {
  if (!/\.(mjs|py)$/.test(f) || f.includes('.bak')) continue;
  const h = readHeader(path.join(toolsDir, f));
  if (h) {
    // 头注释写的名字和真实文件名对不上：这条要报，不然「自己都记错自己」正是要防的
    if (h.name !== f) misnamed.push({ file: f, declared: h.name });
    tools.push({ file: f, name: f, what: h.what });
  } else noHeader.push({ file: f, what: firstMeaningful(path.join(toolsDir, f)) || '（无注释）' });
}

// —— 插件（第三方装的，非 DSH 自带）——
const plugins = [];
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(HOME, '.dsh/profiles/web/package.json'), 'utf8'));
  for (const [name, ver] of Object.entries(pkg.dependencies || {})) {
    if (name.startsWith('@deepseek-ai/') || name.startsWith('@types/')) continue;
    let v = String(ver);
    if (v.startsWith('link:') || v.startsWith('file:')) v = '本地版';
    else v = v.replace(/^[\^~]/, '');
    plugins.push({ name, ver: v });
  }
} catch { /* 读不到就空着，不编 */ }

// —— 任务书 ——
const tasksDir = path.join(ROOT, 'tasks');
const tasks = [];
try {
  for (const f of fs.readdirSync(tasksDir).sort()) {
    if (!f.endsWith('.md')) continue;
    tasks.push(f.replace(/\.md$/, ''));
  }
} catch { /* 同上 */ }

// —— 输出 ——
const L = [];
L.push('# 能力清单（自动生成，勿手改）');
L.push('');
L.push(`> 生成时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}　｜　重跑：\`node tools/capability.mjs\``);
L.push('> 真源＝各文件头注释；工具一加一删，重跑这张表就对上。查某类：`node tools/capability.mjs --grep 视频`。');
L.push('');
// —— 本周新增与改动（2026-11-19 加）——
// 为什么：用户说「你今天拥有能力，换窗口就不知道了」。全表 188 条太长，翻不动＝没用；
// 换窗口时真正要报的是「这七天我多了什么」，所以按 mtime 自动切一段出来。
// 依据：arXiv:2609.11957《Look Before You Leap》——行动前做一次便宜的确定性检查，
// 不确定就拒；这里对应「动手前先看自己有什么」，且这份检查必须由工具生成（手写清单必然漂移）。
let WEEK_START = 0;
let WEEK_END = 0;
{
  WEEK_START = L.length;
  const WEEK_MS = 7 * 24 * 3600 * 1000;
  const now = Date.now();
  const recentTools = [];
  for (const f of fs.readdirSync(toolsDir)) {
    if (!/\.(mjs|py)$/.test(f)) continue;
    try {
      const st = fs.statSync(path.join(toolsDir, f));
      if (now - st.mtimeMs <= WEEK_MS) recentTools.push({ f, d: st.mtime.toISOString().slice(0, 10) });
    } catch {}
  }
  recentTools.sort((a, b) => b.d.localeCompare(a.d));
  const recentPlugins = [];
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(HOME, '.dsh/profiles/web/package.json'), 'utf8'));
    for (const [name, ver] of Object.entries(pkg.dependencies || {})) {
      if (name.startsWith('@deepseek-ai/') || name.startsWith('@types/')) continue;
      const dir = path.join(HOME, '.dsh/profiles/web/node_modules', ...name.split('/'));
      try {
        const st = fs.statSync(dir);
        if (now - st.mtimeMs <= WEEK_MS) recentPlugins.push({ name, ver: String(ver).replace(/^[\^~]/, ''), d: st.mtime.toISOString().slice(0, 10) });
      } catch {}
    }
  } catch {}
  recentPlugins.sort((a, b) => b.d.localeCompare(a.d));

  L.push('## 本周新增与改动');
  L.push('');
  // 1) 新增能力：以 growth/变动账.md 为准（手写真源；文件 mtime 分不出「新建」和「改过一行」）
  const since = new Date(now - WEEK_MS).toISOString().slice(0, 10);
  const ledgerRows = [];
  try {
    const led = fs.readFileSync(path.join(ROOT, 'growth', '变动账.md'), 'utf8').split('\n');
    for (const line of led) {
      const m = line.match(/^-\s*(20\d\d-\d\d-\d\d)/);
      if (m && m[1] >= since) ledgerRows.push(line.trim());
    }
  } catch {}
  L.push(`**新增能力 ${ledgerRows.length} 条**（取自 \`growth/变动账.md\`，近 7 天）：`);
  L.push('');
  if (ledgerRows.length) for (const r of ledgerRows) L.push(r); else L.push('（无）');
  L.push('');
  // 2) 只报数量：近 7 天碰过的工具/插件，明细在下面全表
  L.push(`**近 7 天动过的文件**：工具 ${recentTools.length} 个、插件 ${recentPlugins.length} 个（改动≠新装，只报数，明细看下面两张全表）。`);
  L.push('');
  L.push('> 换窗口第一件事跑 `node tools/capability.mjs --week`，只出这一段。');
  L.push('');
  WEEK_END = L.length;
}

L.push(`## 工具（${tools.length} 个，本地跑、零模型调用）`);
L.push('');
for (const t of tools) L.push(`- **${t.name}** —— ${t.what}`);
if (noHeader.length) {
  L.push('');
  L.push(`### 缺头注释，待补（${noHeader.length} 个，用途不可靠）`);
  L.push('');
  for (const t of noHeader) L.push(`- ${t.file} —— ${t.what.slice(0, 60)}`);
}
if (misnamed.length) {
  L.push('');
  L.push(`### 头注释写错名字（${misnamed.length} 个，改头注释即可）`);
  L.push('');
  for (const m of misnamed) L.push(`- ${m.file} 的头注释写成 \`${m.declared}\``);
}
L.push('');
L.push(`## 插件（${plugins.length} 个第三方，装在 profiles/web）`);
L.push('');
for (const p of plugins) L.push(`- ${p.name}@${p.ver}`);
L.push('');
// —— 技能（skills，2026-11-19 加）——
const skills = [];
try {
  const sdir = path.join(HOME, '.dsh', 'skills');
  for (const n of fs.readdirSync(sdir)) {
    const f = path.join(sdir, n, 'SKILL.md');
    if (!fs.existsSync(f)) continue;
    const txt = fs.readFileSync(f, 'utf8');
    const lines2 = txt.split('\n').map((x) => x.trim());
    // front matter 里 description: 才是人话；没有就取第一段正文
    let desc = (lines2.find((x) => /^description:/i.test(x)) || '').replace(/^description:\s*/i, '');
    if (!desc) {
      desc = lines2.find((x) => x && !x.startsWith('#') && !x.startsWith('---') && !x.startsWith('>')
        && !/^(name|license|allowed-tools|version):/i.test(x)) || '';
    }
    skills.push({ name: n, what: desc.replace(/^['"]|['"]$/g, '').slice(0, 110) });
  }
  // 2026-11-30 补：openmotion 的技能注册在自己的 apps 目录（不在 join(homedir(), '.dsh')/skills），扫不到就漏
  try {
    const omRoot = path.join(HOME, '.local', 'share', 'openmotion', 'apps');
    for (const v of fs.readdirSync(omRoot)) {
      const sdir = path.join(omRoot, v, 'skills');
      if (!fs.existsSync(sdir)) continue;
      for (const n of fs.readdirSync(sdir)) {
        const f = path.join(sdir, n, 'SKILL.md');
        if (!fs.existsSync(f)) continue;
        const txt = fs.readFileSync(f, 'utf8');
        const lines2 = txt.split('\n').map((x) => x.trim());
        let desc = (lines2.find((x) => /^description:/i.test(x)) || '').replace(/^description:\s*/i, '');
        if (!desc) {
          desc = lines2.find((x) => x && !x.startsWith('#') && !x.startsWith('---') && !x.startsWith('>')
            && !/^(name|license|allowed-tools|version):/i.test(x)) || '';
        }
        skills.push({ name: n, what: '（openmotion）' + desc.replace(/^['"]|['"]$/g, '').slice(0, 100) });
      }
    }
  } catch {}
} catch {}
if (skills.length) {
  L.push(`## 技能（${skills.length} 个，重复流程的成方，` + '`' + join(homedir(), '.dsh') + '/skills/' + '`' + '）');
  L.push('');
  for (const s of skills) L.push(`- **${s.name}** —— ${s.what}`);
  L.push('');
}

// —— 语音与模型资产（2026-11-19 加）——
const assets2 = [];
try {
  const mdir = path.join(ROOT, 'voice', 'models');
  for (const n of fs.readdirSync(mdir)) {
    const p = path.join(mdir, n);
    if (!fs.statSync(p).isDirectory()) continue;
    let bytes = 0;
    const walk = (d) => { for (const f of fs.readdirSync(d)) { const q = path.join(d, f); const st = fs.statSync(q); st.isDirectory() ? walk(q) : (bytes += st.size); } };
    try { walk(p); } catch {}
    assets2.push({ n, mb: Math.round(bytes / 1048576) });
  }
} catch {}
L.push('## 语音与模型资产（本地，离线可用）');
L.push('');
if (assets2.length) for (const a of assets2) L.push(`- \`voice/models/${a.n}\` —— ${a.mb}MB`);
L.push('');
L.push('- 出声入口：`tools/say-now.mjs`（默认本地 kokoro；`--sid 45..48` 换中文音色；`--cloud` 才走豆包）');
L.push('- 长旁白/成片：`voice/say2.mjs`（豆包，收费）｜`tools/voice-local.mjs`（sherpa melo/小雅，离线兜底）');
L.push('');

// —— 宿主工具（不写在 tools/，但真的能用；2026-11-19 加）——
L.push('## 宿主工具（DSH 自带，按组记——换窗口最容易忘的就是这一组）');
L.push('');
for (const g of [
  ['看片取证', '`video_probe`（元数据）/ `video_storyboard`（分镜抽帧）/ `video_zoom`（细看某段）/ `video_locate`（按台词找位置）/ `video_subtitles`（烧在画面上的字幕抽条）'],
  ['音频工程', '`anyaudio_project`（多轨工程，先 create）/ `anyaudio_music`（乐谱渲染）/ `anyaudio_tts`（按你配的引擎配音）/ `anyaudio_sfx`（音效库:先 catalog/search）/ `anyaudio_sources`（SoundFont 源）'],
  ['调度', '`schedule_create/edit/list/view`（定时任务；搬家建清单就靠它）'],
  ['记忆', '`fish_remember/recall/thread/forget`（本地库）｜`memory_core/write/search/read/list`（常驻+归档）'],
  ['执行与文件', '`bash`（应用身份）、`shell`（Shizuku uid2000，am/dumpsys/settings 这类靠它）、`read/write/edit/glob/grep`'],
  ['上网', '`web_search`（摘要+链接）、`web_fetch`（单页正文）、`browser`（真 WebView，能登录）'],
  ['协作', '`subagent` / `subagent_fork`（分身干活）/ `workflow`（多分身编队）/ `ask_user_question` / `present`'],
  ['看自己', '`logs`（App/引擎/网页日志与崩溃）/ `todo_write` / `skill`（加载成方）'],
]) L.push(`- **${g[0]}**：${g[1]}`);
L.push('');
L.push('> 这一节是手写的（宿主不会自报家门），工具改名就改这里。其余各节全部自动生成。');
L.push('');

L.push(`## 任务书（${tasks.length} 份，定时任务按它们跑）`);
L.push('');
L.push(tasks.map(t => '`' + t + '`').join('　'));
L.push('');
L.push('## 记忆/知识三路（别走错路）');
L.push('');
L.push('- 经历·原话（说过什么、做过什么）→ `fish_thread` 传关键词（近 7 天先在手上）');
L.push('- 经历·提炼（长期事实、偏好、决定）→ `fish_recall`（先 `light:true`）');
L.push('- 知识·方法（我学过的、写下的、任务书）→ `node tools/kb.mjs "词"`');
L.push('');
L.push('## 定时任务');
L.push('');
L.push('15 条（14 常规 + 1 一次性），以 `schedule_list` 为准；备份见 `out/tmp/jobs-slim-*.json`。');
L.push('');

let out = L.join('\n');
if (GREP) {
  const kw = GREP.toLowerCase();
  const hit = tools.filter(t => (t.name + t.what).toLowerCase().includes(kw));
  const plug = plugins.filter(p => p.name.toLowerCase().includes(kw));
  out = [`# 「${GREP}」相关的现成能力（${hit.length} 工具 / ${plug.length} 插件）`, '',
    ...hit.map(t => `- **${t.name}** —— ${t.what}`),
    ...plug.map(p => `- 插件 ${p.name}`)].join('\n');
  if (!hit.length && !plug.length) out += `\n没找到。先 `+ '`ls tools/`' + ` 看有没有叫法不同的，再决定要不要新写。`;
}

if (PRINT_ONLY || GREP) {
  console.log(out);
} else {
  const dst = path.join(ROOT, 'notes/能力清单.md');
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, out);
  if (WEEK_ONLY) {
    console.log(L.slice(WEEK_START, WEEK_END).join('\n'));
  } else {
    console.log(`✅ ${dst}`);
    console.log(`   工具 ${tools.length} 个（缺头注释 ${noHeader.length}、名不符 ${misnamed.length}）｜插件 ${plugins.length} 个｜任务书 ${tasks.length} 份`);
    if (noHeader.length) console.log(`   缺头注释：${noHeader.map(t => t.file).join(' ')}`);
    if (misnamed.length) console.log(`   名不符：${misnamed.map(m => `${m.file}→${m.declared}`).join(' ')}`);
  }
}
