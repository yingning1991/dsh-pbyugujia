#!/usr/bin/env node
/**
 * claim-audit.mjs —— 把「完成声称」和「证据」对上（2026-11-05 立，借天枢 Evidence 门 + 我们的「写上≠落地」）
 *
 * 动机：用户问过「写上＝落地？」。selfaudit 查系统状态，这个查**我嘴上说的完成**：
 * 一条消息说「已落地 / 已验证 / 跑通了」，看这一轮（上次用户发言之后）实际跑的是什么——
 * 跑过 bash/shell 才算验证；只有 edit/write 就是「只改字」；什么都没有是「空口」。
 *
 * 用法：
 *   node tools/claim-audit.mjs             # 今天
 *   node tools/claim-audit.mjs 7           # 最近 7 天
 *   node tools/claim-audit.mjs 1 --list    # 列出每一条
 *   node tools/claim-audit.mjs 1 --line    # 只打一行，给 22:00 复盘用
 *
 * 只读 chat.db，零模型调用。
 *
 * 判据：
 *   强声称（已落地/已验/跑通/全绿/修好了）→ 本轮必须有 run（bash/shell）或 act（排进定时等）；
 *   动作声称（已改/已写/已建/已装/已挂/已清）→ 至少要有写或动作，都没有才标「空口」。
 *   不算证据：同一条消息自己说「跑过了」；同一个命令重复两次也不当两条独立证据。
 *   不算声称：问句（「已落地？」）、代码块、引用行、讨论里的「想干净」这类顺口词。
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import os from 'node:os';

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DB = path.join(HOME, 'pbyugujia', 'chat', 'chat.db');
const days = Number(process.argv[2]) || 1;
const LIST = process.argv.includes('--list');
const LINE = process.argv.includes('--line');

// days<=1 就是「今天」，别把昨天的账混进来
const since = days <= 1
  ? new Date().toISOString().slice(0, 10)
  : new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);

const d = new DatabaseSync(DB, { readOnly: true });
const rows = d.prepare(
  "SELECT sid, seq, day, role, text FROM msgs WHERE day >= ? ORDER BY sid, seq"
).all(since);
d.close();

const RUN = new Set(['bash', 'shell']);
const WRITE = new Set(['edit', 'write']);
const ACT = new Set(['schedule_create', 'schedule_update', 'schedule_delete', 'fish_remember', 'memory_write',
  'memory_core', 'generate_image', 'generate_video', 'browser', 'ui', 'present', 'subagent', 'workflow']);

// 只留具体的完成声明；「干净」「通过」「好了」太泛，会把「想干净」「通过了路口」也算进来
const STRONG = /已(?:落地|上线|验证|验过|修复|修好|改好|测过)|验证过了|全部通过|全绿|实测过|已核(?:过|完|对)|(?<!审)核过(?!程)|已经?回(?:复|帖|过)|落地了|改好了|修好了|跑通了/;
const ACTION = /已(?:改|写|加|建|装|挂|清|删|移|补|接|存|更新|落库|进相册)/;
// 2026-11-17 加（用户问「你打算怎么做」）：状态/预测断言也算强声称——「有 N 条」「会跑」「还差 X」
// 必须同一轮先跑过命令。起因：今早我说「22:00 复盘会跑」，其实那条任务早跟旧窗没了。
const STATE = /(?:现在|目前|今天)?有 ?\d+ ?条|还剩 ?\d+|还差 ?\d+|会(?:准时)?跑|会触发|下次(?:跑|触发)/;
// 2026-11-07 加：说「记下了/记住了」不算落地，本轮必须有真写入记忆库才算有据
const MEM = /(?:已记[下入]|记下来了|记下了|记住了|记了|记进|记入|记在|写进去了|已保存|存好了)/;
const MEM_WRITE = new Set(['fish_remember', 'memory_write', 'memory_core']);

// 2026-12-07 加（用户问「空口怎么定位」＋gemini 回「文本措辞撑不起完成态」）：
// 光说「更新掉/记下了」核不出改了哪一样。先用 clean 后的正文找对象（路径会带反引号或全角引号，
// 在原始 text 里匹配会漏），找不到再退回原始 text；一个都找不到就记「未指明对象」——
// 这不是判有罪，是告诉复盘者这条声称没法回查。
const OBJ = /(?:~\/\.dsh\/[^\s，。、；）)」]+|(?:pbyugujia|notes|tools|tasks|skills|diary|growth|know|out|tests|repo|journal)\/[\w./-]+\.\w+|[\w-]+\.(?:mjs|py|md|json|jsonl|db|yml)|fy-\d{6}-[a-z0-9]+|jl-\d{8}-\d{3}|c-\d{8}-[a-z0-9-]+|`[a-z0-9]{3,12}`|提示词库|错误库|记忆库|CORE|MEMORY\.md)/;
function objectOf(raw, cleaned, at) {
  const win = (s) => String(s || '').slice(Math.max(0, at - 80), at + 120);
  const m = OBJ.exec(win(cleaned)) || OBJ.exec(win(raw));
  return m ? m[0] : '';
}

const clean = (t) => String(t || '')
  .replace(/```[\s\S]*?```/g, '')      // 代码块
  .replace(/^\s*>.*$/gm, '')           // 引用行
  .replace(/`[^`]*`/g, ' ')           // 行内代码（路径/命令，不是声称）
  .replace(/「[^」]{0,80}」/g, ' ');     // 引用的别人话/计划文案

function toolName(text) {
  const m = String(text || '').match(/^\[调用\]\s+([A-Za-z0-9_]+)/);
  return m ? m[1] : null;
}

let curSid = null;
let turn = [];   // 本轮（上次 user 发言之后）的工具调用
let strongOk = new Set();  // 本会话里已经被证实过的强声称词，重复提不算新声称
const hits = [];
let claimMsgs = 0;

for (const r of rows) {
  if (r.sid !== curSid) { curSid = r.sid; turn = []; strongOk = new Set(); }
  if (r.role === 'user') { turn = []; continue; }
  if (r.role === 'tool') {
    const n = toolName(r.text);
    if (n) turn.push(n);
    continue;
  }
  if (r.role !== 'assistant') continue;

  const text = clean(r.text);
  const strong = STRONG.exec(text) || STATE.exec(text);
  const action = ACTION.exec(text);
  if (!strong && !action) {
    // 只说了「记下/记住」，没别的完成声称
    const mem = MEM.exec(text);
    if (!mem) continue;
    const mTail = text.slice(mem.index, mem.index + 8);
    if (/[？?]/.test(mTail)) continue;                       // 问句
    const mBefore = text.slice(Math.max(0, mem.index - 20), mem.index);
    if (/(你|他|她|它|别人)(?:要|得|先|记得)?$/.test(mBefore)) continue;  // 让别人记，不是我的声称
    if (/当[^。]{0,6}记下/.test(text)) continue;  // 「拿写下来了当记下了」这类自省引用
    // 2026-11-07 用户定：闲聊接话不用「记下了」，所以出现即算声称，不再靠对象词过滤
    claimMsgs++;
    if (/记了[句个]|记了一句/.test(text)) continue;   // 「我记了句实话」是叙述，不是完成声称
    const uniqM = new Set(turn);
    const memWrote = [...uniqM].some((n) => MEM_WRITE.has(n));
    const around = text.slice(Math.max(0, mem.index - 20), mem.index + 40);
    const fileish = /(台账|账|日记|抽屉|diary|journal|笔记|清单|一行|文件|记录|\.md)/.test(around + " " + String(r.text));
    const fileWrote = [...uniqM].some((n) => WRITE.has(n) || RUN.has(n) || ACT.has(n));
    hits.push({
      sid: String(r.sid).slice(-8), seq: r.seq, day: r.day, kind: '记忆',
      verdict: (fileish ? fileWrote : memWrote) ? '有据' : '空口', run: 0, write: 0, act: 0,
      obj: objectOf(r.text, text, (() => { const m = MEM.exec(r.text); return m ? m.index : mem.index; })()),
      snippet: text.slice(Math.max(0, mem.index - 30), mem.index + 50).replace(/[ \t]+/g, ' ').trim(),
    });
    continue;
  }

  const at = (strong || action).index;
  const tail = text.slice(at, at + 12);
  if (/[？?]/.test(tail)) continue;            // 问句不是声称
  const before = text.slice(Math.max(0, at - 30), at);
  if (/(上游|服务端|官方|他们|对方|你那边|别人)/.test(before)) continue;  // 不是我的完成
  if (/^已(?:验证|修复|修好|改好|测过|验过)[^。！？\n]{0,6}的/.test(text.slice(at, at + 12))) continue;  // 「已验证可用的接口」是形容，不是声称
  if (/(上游|服务端|官方)/.test(text.slice(at, at + 30))) continue;  // 后面说的是上游，不是我的完成
  if (/(还没验|未验|没验过)/.test(text.slice(Math.max(0, at - 20), at + 30))) continue;  // 自己都说没验

  // 同一会话里「全绿/已落地」被证实过后，后面再提只是复述，不算新声称
  if (strong && strongOk.has(strong[0])) continue;
  claimMsgs++;
  // 同一工具重复只算一次（天枢的教训：同一验证命令绿两次不是两条独立证据）
  const uniq = new Set(turn);
  const run = [...uniq].filter((n) => RUN.has(n)).length;
  const write = [...uniq].filter((n) => WRITE.has(n)).length;
  const act = [...uniq].filter((n) => ACT.has(n)).length;
  const kind = strong ? '强' : '动作';
  let verdict = '有据';
  if (strong && run === 0 && act === 0) verdict = write ? '只改字' : '空口';
  else if (!strong && run + write + act === 0) verdict = '空口';

  if (strong && verdict === '有据') strongOk.add(strong[0]);
  hits.push({
    sid: String(r.sid).slice(-8), seq: r.seq, day: r.day, kind, verdict,
    run, write, act, obj: objectOf(r.text, text, at), snippet: text.slice(Math.max(0, at - 30), at + 60).replace(/[ \t]+/g, ' ').trim(),
  });
}

const bad = hits.filter((h) => h.verdict !== '有据');
if (LINE) {
  const tally = bad.reduce((a, h) => (a[h.verdict] = (a[h.verdict] || 0) + 1, a), {});
  console.log(`完成声称 ${claimMsgs} 条：有据 ${claimMsgs - bad.length}` +
    (bad.length ? `；待核 ${bad.length}（${Object.entries(tally).map(([k, v]) => k + v).join(' / ')}）` : ''));
} else {
  console.log(`完成声称审计（${days <= 1 ? '今天' : `最近 ${days} 天`}）`);
  console.log(`声称 ${claimMsgs} 条：有据 ${claimMsgs - bad.length}，只改字 ${hits.filter(h => h.verdict === '只改字').length}，空口 ${hits.filter(h => h.verdict === '空口').length}` +
    (bad.length ? `；其中未指明对象 ${bad.filter(h => !h.obj).length} 条` : ''));
  if (LIST) {
    for (const h of hits) {
      const mark = h.verdict === '有据' ? '✓' : h.verdict === '只改字' ? '△' : '✗';
      const obj = h.obj ? ` → ${h.obj}` : (h.verdict === '有据' ? '' : ' → 未指明对象');
      console.log(`${mark} ${h.day} ${h.sid}#${h.seq} [${h.kind}/${h.verdict}] run${h.run} write${h.write} act${h.act}${obj} | ${h.snippet}`);
    }
  }
}
