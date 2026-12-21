#!/usr/bin/env node
/** handover-check.mjs —— 搬家核对，一条命令跑完；新窗口开局只跑它。
 *
 * 用法：
 *   node tools/handover-check.mjs --slim out/tmp/jobs-slim-20261108-1045.json
 *   node tools/handover-check.mjs --slim <清单> --no-repo   # 跳过联网仓库核对
 *   node tools/handover-check.mjs --slim <清单> --lite      # 轻核：只核三项（会话号/任务清单对账/别处 active）
 *
 * 2026-11-15 《人》定：搬家只走轻核；全量核移到每晚 22:10 复盘后，不再按搬家轮次；
 * 仓库和 selfaudit 那类不会隔两小时变的，晚上统一核一样能捞；轻核出 ❌ 当场补全量。
 *
 * 为什么有它：2026-11-08 搬家手工核了 11 项、跑了十来次调用。同样的活第二次
 * 要能原样跑、不返工（11-06 《人》定的验收口径），所以固化。
 *
 * 证据：arXiv 2608.29028《Facts Without Rules》——交接压缩优先保住「事实」，
 * 丢的是「边界/规矩」（25 词预算时边界存活率 0.80→0.57，事实仍近满）。
 * 所以输出分两栏：事实 / 规矩·边界。别只看第一栏全绿就放心。
 *
 * 退出码：0 全过（含「别处待归档」的 ⏳）；1 有真失败。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const DF = join(HOME, 'pbyugujia');
const SID = process.env.DSH_SESSION_ID || '';
const argv = process.argv.slice(2);
const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const has = (k) => argv.includes(k);
const slimPath = val('--slim');
const doRepo = !has('--no-repo');
const LITE = has('--lite');   // 按开工单：非全量轮只核三项

const rows = [];
const add = (group, mark, text) => rows.push({ group, mark, text });
let realBad = 0;   // ⏳ 不算失败

/* ---- 任务记录的归一（老格式 daily/cron/weekly/at ↔ 新格式 rrule） ---- */
const ZD = { SU: 7, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const hhmm = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000`;
function normRec(rec) {
  if (!rec.rrule) return rec;
  const rr = String(rec.rrule).split('\n').map((s) => s.trim()).find((l) => l.startsWith('RRULE:')) || '';
  const p = Object.fromEntries(rr.slice(6).split(';').filter(Boolean).map((kv) => kv.split('=')));
  /* 2026-11-11 补：RRULE 只写 FREQ 时，钟点藏在 DTSTART 里，别默认 00:00 */
  const dt = String(rec.rrule).split('\n').map((s) => s.trim()).find((l) => l.startsWith('DTSTART')) || '';
  const dm = dt.match(/T(\d{2})(\d{2})/);
  const hours = p.BYHOUR ? p.BYHOUR.split(',') : dm ? [dm[1]] : ['0'];
  const mins = p.BYMINUTE ? p.BYMINUTE.split(',') : dm ? [dm[2]] : ['0'];
  const at = hhmm(hours[0], mins[0]);
  if (p.FREQ === 'WEEKLY')
    return { ...rec, kind: 'weekly', time: at, weekdays: (p.BYDAY || '').split(',').filter(Boolean).map((d) => ZD[d] ?? Number(d)) };
  if (p.COUNT === '1') return { ...rec, kind: 'at' };
  if (hours.length > 1) return { ...rec, kind: 'cron', expression: `${mins.join(',')} ${hours.join(',')} * * *` };
  return { ...rec, kind: 'daily', time: at };
}
const expandField = (f) => {
  const out = [];
  for (const part of String(f).split(',')) {
    const m2 = part.match(/^(\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m2) continue;
    const a = +m2[1], b = m2[2] ? +m2[2] : a, step = m2[3] ? +m2[3] : 1;
    for (let v = a; v <= b; v += step) out.push(v);
  }
  return [...new Set(out)].sort((x, y) => x - y);
};
const canonCron = (expr) => {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length < 2) return String(expr || '');
  return `m:${expandField(f[0]).join(',')};h:${expandField(f[1]).join(',')}`;
};
const t15 = (t) => {
  const s = String(t || '').split(':');
  return s.length >= 2 ? hhmm(+(s[0] || 0), +(s[1] || 0)) : '';
};
const localStamp = (t, tz) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .format(new Date(t)).replace(',', '');
  } catch { return String(t); }
};
const sigOf = (o) => {
  /* 2026-11-19 补：清单可能直接带 rrule（move-prep 导出格式），先解析成同一口径再比，
     否则 weekly 与一次性两类恒假红（21:33 实测 6 处差异全来自这里）。 */
  if (o.rrule) {
    const lines = String(o.rrule).split('\n').map((s) => s.trim());
    const dt = lines.find((l) => l.startsWith('DTSTART')) || '';
    const dm = dt.match(/T(\d{2})(\d{2})/);
    const rrline = lines.find((l) => l.startsWith('RRULE:')) || '';
    const p = Object.fromEntries(rrline.slice(6).split(';').filter(Boolean).map((kv) => kv.split('=')));
    if (p.COUNT === '1') return `at:${localStamp(o.scheduledAt, o.timeZone)}`;
    const dow = p.FREQ === 'WEEKLY'
      ? (p.BYDAY || '').split(',').filter(Boolean).map((d) => ZD[d] ?? Number(d)).sort((a, b) => a - b).join(',')
      : '';
    return `h:${+(dm?.[1] || 0)};m:${+(dm?.[2] || 0)};dow:${dow}`;
  }
  if (o.kind === 'once') return `at:${localStamp(o.scheduledAt, o.timeZone)}`;   // 2026-12-02：清单 once 与库里 COUNT=1 对齐，否则一次性条每晚假红
  if (o.kind === 'at') return `at:${localStamp(o.at || o.scheduledAt, o.timeZone)}`;
  if (o.expression) {
    const f = String(o.expression).trim().split(/\s+/);
    return `h:${expandField(f[1]).join(',')};m:${expandField(f[0]).join(',')};dow:${expandField(f[4] ?? '').join(',')}`;
  }
  /* 2026-11-11 补：老清单 daily/weekly 的 time 是占位 00:00（导出未解 DTSTART 的遗留），
     真实钟点看 scheduledAt 在 timeZone 下的本地时刻。 */
  let tt = String(o.time || '');
  if ((!tt || tt === '00:00:00.000') && o.scheduledAt) {
    try {
      const f = new Intl.DateTimeFormat('en-GB', { timeZone: o.timeZone || 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
      tt = f.format(new Date(o.scheduledAt)).replace(':', ':') + ':00.000';
      if (!/^\d{2}:\d{2}/.test(tt)) tt = String(o.time || '');
    } catch { tt = String(o.time || ''); }
  }
  const s = tt.split(':');
  const dow = o.weekdays ? [...o.weekdays].map(Number).sort((a, b) => a - b).join(',') : '';
  return `h:${+(s[0] || 0)};m:${+(s[1] || 0)};dow:${dow}`;
};

/* ---- 1 会话号 ---- */
add('事实', SID ? '✅' : '❌', `会话号 ${SID || '（空）'}`);
if (!SID) realBad++;

/* ---- 2/3 任务：本会话条数 + prompt 对账 + 别处 active ---- */
let mine = [], others = {}, othersActive = 0;
try {
  const j = JSON.parse(readFileSync(join(HOME, 'storages', 'schedule.json'), 'utf8'));
  const all = Object.values(j.tables?.tasks || {});
  /* 2026-11-11 载体 0.2.2-rc.1 换了存储格式：kind=rrule、会话号挪进 target/involvedSessionIds，
     老记录仍是 kind=daily|cron|weekly|at + 顶层 sessionId。两种都认，老口径不动。 */
  const sidOf = (t) => t.sessionId || t.target?.sessionId ||
    (Array.isArray(t.involvedSessionIds) ? t.involvedSessionIds[0] : undefined) || '(unknown)';
  for (const t of all) {
    if (sidOf(t) === SID) mine.push({ rec: normRec(t.record || {}), active: t.status === 'active' || t.record?.state === 'scheduled' });
    else {
      const k = sidOf(t);
      others[k] ||= { total: 0, active: 0 };
      others[k].total++;
      if (t.status === 'active' || t.record?.state === 'scheduled') { others[k].active++; othersActive++; }
    }
  }
  const active = mine.filter((m) => m.active).length;
  add('事实', mine.length ? '✅' : '❌', `本会话任务 ${mine.length} 条（active ${active}）`);
  if (!mine.length) realBad++;

  if (slimPath) {
    const slim = JSON.parse(readFileSync(slimPath, 'utf8'));
    /* 2026-11-18 修：本会话里那条「搬家：在新窗口建 N 条并核」触发任务已 ended，
       但仍算在 mine 里，条数恒多 1 → 每次搬家对账都假红。只比 active；
       真被误停/漏建的任务条数照样对不上，不会被掩盖。 */
    const act = mine.filter((m) => m.active);
    let diff = 0;
    const diffTitles = [];
    for (const s of slim) {
      const m = act.find((x) => x.rec.title === s.title)?.rec;
      /* 2026-11-20 补：开工单「每条一行」会把多行 prompt 的换行压成空格，
         原样比对必假红一次（11-20 实测多花约 ¥0.05/7 轮）。只把空白归一，
         文字/标点任何改动仍算差异。 */
      const normP = (x) => String(x || "").replace(/\s+/g, " ").trim();
      if (!m || normP(m.prompt) !== normP(s.prompt) || sigOf(m) !== sigOf(s)) { diff++; diffTitles.push(s.title); }
    }
    add('事实', diff === 0 && slim.length === act.length ? '✅' : '❌',
      `清单对账 ${slim.length} 条 → 差异 ${diff} 处${diff ? '：' + diffTitles.slice(0, 6).join('、') : ''}`);
    if (diff || slim.length !== act.length) realBad++;

    /* 2026-11-15 补：下次触发对齐。slim 里还没到点的任务，新建后的 scheduledAt 必须一致——
       只比钟点会漏掉「今天 13:00 写成明天」这类错（第 22 次搬家真踩过）。 */
    let shifted = 0;
    const shiftTitles = [];
    const nowMs = Date.now();
    for (const s of slim) {
      if (!s.scheduledAt) continue;
      const slimMs = Date.parse(s.scheduledAt);
      if (!(slimMs > nowMs)) continue;   // 已经到点的，下一次本来就可能在明天，不比
      const m = act.find((x) => x.rec.title === s.title)?.rec;
      if (!m || !m.scheduledAt || Math.abs(Date.parse(m.scheduledAt) - slimMs) > 60000) { shifted++; shiftTitles.push(s.title); }
    }
    add('事实', shifted === 0 ? '✅' : '❌', `下次触发对齐：${shifted} 条日期/钟点对不上${shifted ? '：' + shiftTitles.slice(0, 6).join('、') : ''}`);
    if (shifted) realBad++;
  }

  if (othersActive === 0) add('事实', '✅', '别处 active 0 条');
  else {
    const brief = Object.entries(others).filter(([, v]) => v.active)
      .map(([k, v]) => `${k.slice(8, 16)}(${v.active})`).join(' ');
    add('事实', '⏳', `别处 active ${othersActive} 条：${brief} —— 《人》归档旧窗口后归零，不算失败`);
  }

} catch (e) {
  add('事实', '❌', `schedule.json 读不了：${e.message}`); realBad++;
}

if (!LITE) {
/* ---- 4/5 记忆库：表结构 + 场景条 ---- */
try {
  const db = new DatabaseSync(join(DF, 'memory.db'));
  const cols = db.prepare('PRAGMA table_info(notes)').all().map((c) => c.name);
  const need = ['kind', 'source_ids', 'start_time', 'end_time'];
  const miss = need.filter((k) => !cols.includes(k));
  add('事实', cols.length && !miss.length ? '✅' : '❌',
    `notes ${cols.length} 列${miss.length ? ' 缺 ' + miss.join(',') : '，四字段齐'}`);
  if (!cols.length || miss.length) realBad++;
  const sc = db.prepare("select id,title,source_ids from notes where kind='scene'").all();
  const withSrc = sc.filter((r) => String(r.source_ids || '').trim());
  add('事实', sc.length && withSrc.length === sc.length ? '✅' : (sc.length ? '❌' : '⏳'),
    `scene ${sc.length} 条；带 source_ids 的 ${withSrc.length} 条，共 ${withSrc.reduce((a, r) => a + String(r.source_ids).split(',').filter(Boolean).length, 0)} 个 id`);
  if (sc.length && withSrc.length !== sc.length) realBad++;
  db.close();
} catch (e) {
  add('事实', '❌', `memory.db 读不了：${e.message}`); realBad++;
}

/* ---- 6 pending ---- */
try {
  const list = JSON.parse(readFileSync(join(DF, 'out', 'pending.json'), 'utf8'));
  const noDate = list.filter((x) => !x.due);
  add('事实', noDate.length ? '❌' : '✅', `pending ${list.length} 条，没日期 ${noDate.length} 条`);
  if (noDate.length) realBad++;
} catch (e) {
  add('事实', '❌', `pending.json 读不了：${e.message}`); realBad++;
}

/* ---- 7 对话归档 ---- */
try {
  const db = new DatabaseSync(join(DF, 'chat', 'chat.db'), { readOnly: true });
  const n = db.prepare('select count(*) c from msgs').get().c;
  add('事实', n >= 34552 ? '✅' : '⚠️', `chat.db ${n} 条（基线 34552，只增）`);
  if (n < 34552) realBad++;
  db.close();
} catch (e) {
  add('事实', '❌', `chat.db 读不了：${e.message}`); realBad++;
}

/* ---- 8 备份：今天的 .bak ---- */
try {
  const d = new Date();
  const tag = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const dirs = [join(DF, 'tools'), join(HOME, 'node_modules', 'dsh-pbyugujia', 'lib')];
  let hits = [];
  for (const dir of dirs) if (existsSync(dir))
    for (const f of readdirSync(dir)) if (f.includes('.bak-') && f.includes(tag)) hits.push(f);
  add('事实', hits.length ? '✅' : '⚠️', `今天（${tag}）的 .bak ${hits.length} 个${hits.length ? '：' + hits.slice(0, 4).join(' ') : ''}`);
} catch (e) { add('事实', '⚠️', `备份扫描失败：${e.message}`); }

/* ---- 9 selfaudit（规矩/边界栏的核心） ---- */
try {
  const r = spawnSync(process.execPath, [join(DF, 'tools', 'selfaudit.mjs')], { encoding: 'utf8', timeout: 120000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/通过 (\d+)，已知 (\d+)，失败 (\d+)/);
  const fails = [...out.matchAll(/❌ ([A-Z][A-Z0-9]?) /g)].map((x) => x[1]);
  if (!m) { add('规矩', '❌', 'selfaudit 没给出结论'); realBad++; }
  else {
    const [, pass, known, fail] = m.map(Number);
    const onlyAF = fails.length > 0 && fails.every((f) => f === 'A' || f === 'F');
    if (fail === 0 && known === 0) add('规矩', '✅', `selfaudit ${pass} 通过 / 0 失败`);
    else if (onlyAF && othersActive > 0) add('规矩', '⏳', `selfaudit ${pass} 通过 / ${fail} 失败（${fails.join('')}：别处 active 造成，归档后自愈）`);
    else { add('规矩', '❌', `selfaudit ${pass} 通过 / ${known} 已知 / ${fail} 失败（${fails.join('') || '?'}）`); realBad++; }
  }
} catch (e) { add('规矩', '❌', `selfaudit 跑不了：${e.message}`); realBad++; }

/* ---- 10 CORE 体积（规矩层不许涨过头） ---- */
try {
  const s = readFileSync(join(DF, 'CORE.md'), 'utf8');
  const n = s.length;
  add('规矩', n <= 6000 ? '✅' : '❌', `CORE ${n}/6000 字符`);
  if (n > 6000) realBad++;
} catch (e) { add('规矩', '❌', `CORE.md 读不了：${e.message}`); realBad++; }

/* ---- 11 selfcheck ---- */
try {
  const r = spawnSync(process.execPath, [join(DF, 'tools', 'selfcheck.mjs')], { encoding: 'utf8', timeout: 120000 });
  const out = (r.stdout || '') + (r.stderr || '');
  const ok = /✅ 干净/.test(out);
  add('规矩', ok ? '✅' : '❌', `selfcheck ${ok ? '干净' : '不干净'}`);
  if (!ok) realBad++;
} catch (e) { add('规矩', '❌', `selfcheck 跑不了：${e.message}`); realBad++; }

/* ---- 12 仓库（可跳） ---- */
if (doRepo) {
  try {
    const r = spawnSync(process.execPath, [join(DF, 'tools', 'repo-check.mjs')], { encoding: 'utf8', timeout: 180000 });
    const out = (r.stdout || '') + (r.stderr || '');
    const ver = (out.match(/v0\.1\.\d+/g) || []).pop() || '?';
    const ok = /✅ 仓库齐了/.test(out);
    add('规矩', ok ? '✅' : '❌', `repo-check 三样${ok ? '绿' : '不绿'}（最高 ${ver}）`);
    if (!ok) realBad++;
  } catch (e) { add('规矩', '❌', `repo-check 跑不了：${e.message}`); realBad++; }
} else add('规矩', '⏭', 'repo-check 跳过（--no-repo）');

}

/* ---- 打印 ---- */
const w = Math.max(...rows.map((r) => r.text.length));
let last = '';
for (const r of rows) {
  if (r.group !== last) { console.log(`\n[${r.group}]`); last = r.group; }
  console.log(`  ${r.mark} ${r.text}`);
}
console.log(`\n${realBad === 0 ? '✅ 可以报「可以归了」' + (LITE ? '（轻核：仓库/selfaudit 下次搬家再核）' : '') : `❌ ${realBad} 项真失败，先查因`}`);
/* 2026-11-14：搬家开工前漏了「核近 7 天原话」（CORE 记忆判断①），规矩在 CORE、开工单里没有。
   把提醒钉在核对出口，跟着每次搬家自己冒出来。回滚：删这三行。 */
if (slimPath) console.log('\n📌 开工前最后一步（CORE 记忆判断①）：fish_thread 按关键词核近 7 天原话。**核的对象别只挑在追的活**——他的身体线（功/饭/睡/咳）+ 最近答应过的事，一起核；别拿摘要当事实。');
/* 2026-11-19：《人》点题「你今天拥有能力，换窗口就不知道了」——把能力自检钉在核对出口。
   换窗口第一件事跑它，只出「本周新增」一段；依据 arXiv:2609.11957（行动前先做便宜的确定性检查）。回滚：删这行。 */
if (slimPath) console.log('📌 能力自检（换窗口必跑）：node tools/capability.mjs --week —— 只报「这七天我多了什么」，全表在 notes/能力清单.md。');
process.exit(realBad === 0 ? 0 : 1);
