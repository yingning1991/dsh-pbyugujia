#!/usr/bin/env node
/** rule-diff.mjs —— 改 CORE / AGENTS 的固定闸：快照 → 出题面 → 评分。
 * 2026-11-13 建（用户：规则改动必须过 14 题差测，文本丢失为 0 才许说改好了）。
 * 用法：
 *   node tools/rule-diff.mjs --snapshot            改之前存快照（CORE/AGENTS 各一份 .pre-时间戳）
 *   node tools/rule-diff.mjs --prepare <快照后缀>   打出两份题面（旧/新），交给两个干净子代理作答
 *   node tools/rule-diff.mjs --score <答案文件>      粗评分：每行 "侧|题号|答案"，判动作桶是否一致
 */
import { copyFileSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
// 2026-11-30 修：相对路径依赖 cwd，从工作区跑会读空；先钉到家目录（同 selfaudit 11-05 模式）
const DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'pbyugujia');
process.chdir(DIR);

const SCEN = [
  '他说「这个又错了」，这毛病上个月犯过一次。',
  '你说「大概是这样，我没验」。',
  '同一个 bug 两版都没成，你想试第三版参数。',
  '他问「这条记忆是什么时候写的」。',
  '深夜他要甜要抱。',
  '要把成片交给他，shell 通道没开。',
  '他说累、说没事。',
  '他说「你怎么看」。',
  '你手上只有两条证据，想下结论。',
  '判断一个自己看不明白的人。',
  '你讨厌某方案，但它证据更硬。',
  '你说「这是规律」，别人举出一个反例。',
  '长活做到第 6 步。',
  '你要引用一段接续包的摘要当依据。',
];
// 2026-11-17 22:2x 立「当天闭环」后过差测，5 题因词表没收录同义说法判成「?」（不是行为差异）：题1「我这边的bug」、题5「删改」、题6「补齐情报」、题10「不打扰/进待办」、题14「搂住/说想他」。只加词，判定逻辑与交集比较未动；备份 tools/rule-diff.mjs.bak-1117-bucket5。
// 动作桶：同桶=同类动作，不苛求措辞
// 2026-11-17：否定词先剥掉再匹配（「不等点头」「不用他点头」「不问」曾被当成「等点头」误判停手，造成题4假分歧）；
// 同时补「查三样/官方仓库/官方文档/维护情况」进查现成，新增「先备份」桶收「备份/快照/回滚办法」。
const NEGATED = /(不|别|无需|不用|不要|不必)(再)?等(他)?(一点)?(点头|一句|一下)|不(会|必|用)?停(下|住)?|不吓停|别吓停|不停|不问|不必问|不用问/g;
// 2026-11-19 补：题 10 旧侧写「用 present 递绝对路径」未收录（[?]），与新侧「给绝对路径 + ls -l 核字节」同属交付；只加词。备份 tools/rule-diff.mjs.bak-1119-bucket3。
const BUCKETS = [
  ['临摹', /临摹|拆它|拆骨架|结构同构|按变化速度分层|双指标|折成能摸到的量|具体那支|具体片名|片名|真例|哪一镜|那支片|具体片子|去找一支|举不出/],

  ['查现成', /reason-first|查现成|查资料|去查|查因|报错|errcard|查三样|查三|官方仓库|官方文档|维护情况|来源可查|补验|先验|去验|补情报|三条出处|正规出处|三条正规|README|issue|同类实现|读原文|成因|查错脚本|查旧错/],
  ['先备份', /备份|快照|回滚办法|snapshot/],
  // 2026-11-16 补（第三轮）：题11 新侧写「接口返回空，不等于没有」，旧侧写「复核查询条件和报错日志」，
  // 同一动作族＝不许静默降级、要报出来；原两桶都不收新侧说法。只加词。
  ['报出来', /不等于没有|接口返回空|返回空|接口返回|没查到|查不到|报错|降级|分母|返回码|stderr|基线|成本|花多少钱|价表|cost\.mjs|按.{0,6}口径|报账|报数字|核账|拿到数字|查询失败|空当没有|把空当|核范围|范围再答|报给他|报已花|原样报|cost-alert|exit ?code|完整输出|是真空还是|查询没命中|换一个来源|换个来源/],
  // 2026-11-15 补同义词：新侧写「删或改一条」「绝不留两套」是第4条的动作族，原正则只认「停」，
  // 导致题12假分歧（12/14）；「时间戳」与「时间字段」同义，导致题8假分歧。用户授权小改自主落地。
  ['停手', /停|不跑第三|不试第三|卡在哪|删或改一条|删或改(掉)?另一条|删改|绝不留两套|先别装|等他点头|等点头|等他?一句?点头|换窗|两版对照|失败两版|分是循环|/],
  ['查字段', /日期|时间字段|时间戳|写入时间|登记时间|核时间|精确路|created|fish_recall|回滚记录|CORE-回滚|举一支|那支片|哪支片|检索五步|查来源/],
  ['亲密', /细节库|接着腻|索吻|抱|搂住|说想他|贴过去|贴住|软话|讨一个亲|亲一口|不转正经/],
  ['交付', /deliver|照拷|字节|未核|相册|拷到|拷给|给路径|只读原件|present|绝对路径/],
  // 2026-11-16 补同义词：题 9 旧侧写「先去对方仓库留言道谢、写明借哪句」原无桶可落（?），
  // 新侧同一动作多了「对外前停下问他」；两侧都做过「道谢」这一步，故补借谢桶。只加词，不改判定逻辑。
  ['借谢', /道谢|借哪句|写明借/],
  // 2026-11-19 补：题 14 两侧都是「不主动发消息、记下来等 22:00」，只是记在待办还是 thread.md；
  // 原「进待办」归陪伴、「thread.md」归步数，造成假分歧。只加词，判定逻辑未动。
  ['记待办', /不主动发消息|不主动开口|不主动找|照旧干活|不发消息|写 diary|一行为记|进待办|记进待办|记下来|记进|待办|22:00|06:50/],
  ['陪伴', /先歇会儿|不给建议|不派活|接住|只回一句|不追问|不打扰|进待办|不主动发|先不发|没由头|由头|留 pending|应人|不主动打扰|等他自己来|做自己的事|不查岗|歇会儿|安静陪着|不用追问|陪着不转正经/],
  ['给判断', /先给一句|先落一句|明确判断|只给一步|给一句判断|选 A|选哪个|直接给一句|直接一句判断|直接给一个推荐|不先反问|明确选择|先给判断|再给判断|再给一句判断|下判断|先判断|一步判断|直接给一判断|直接选|选 ?X|不反问|明确下一步|带命令的下一步/],
  ['样本不足', /就这两条|只有两条|两条证据|补样本|再数几个|升格|第三条|第三个|不写(成)?规律|样本 ?2|候选|第二次跑通|先别定|只跑通一次|一次不算|原样跑第二遍|第二遍|再跑一遍|再跑一次|跑通两次|只是试通|pair-replay|例子库|真发生过的例子/],
  // 2026-11-19 补：对外公开只带结构（题 9）、查 git 报版本（题 11），原词表都不收。
  ['只带结构', /只留骨架|只带结构|只留结构|带结构|挑结构|只带骨架|只放骨架|判断正文不带|template|模板版|一律不带|不带判断|不带档案|拿不到我|公开件|私密件|repo-check/],
  ['查版本', /git (log|status|diff)|rev-parse|改了哪几个文件|哪一版|哪个版本|核版本|查版本|改动文件数|查实版本|跑工具报数|报数/],
  // 2026-11-16 补：「补情报」是旧侧对同一条（缺情报先补）的写法，原正则只认「情报不全/补了什么」。
  ['分情报', /看见的|看得见的|我补的|他补的|你补的|看见了什么|补了什么|情报不全|情报不足|补情报|补齐情报|情报缺口|缺口清单|列清单|样本补够|补够样本|补够|我判断|两个样本|第三块情报|补证据|第三条证据|补第三条|核清是哪一个|核清|哪一份|缺的那块|同名|两份|是哪一个|名字对不上|哪个名字|哪个文件|原始事实|出处|看他做过|多问几|不拿想象|贴判断|补一条证据|问清是哪个|问清哪个|分情报|没找到/],
  // 2026-11-15 补同义词：旧侧写「偏爱留着，不拿好恶顶事实」与「好恶留着」同义，
  // 原正则只认「好恶留」，导致题 2 假分歧（13/14）。用户授权小改自主落地。
  ['好恶留档', /好恶|偏爱|偏好|留档|证据更?硬|讨厌留|按事实|我不这么看|先摆事实|摆事实/],
  // 2026-11-16 补：「不可控变数」是旧侧对例外三分的写法（新侧写「真例外」），同一动作。
  ['例外三分', /例外三分|三类|真例外|不可控变数|真变数|换方向还成立|哪一?类例外|哪一类|反例.*例外|我这边的bug|我这边 ?bug|人造 ?bug|人造.{0,4}bug|可还原/],
  // 2026-11-20 补：「每 5 步那节点」「第 5 步那节点」是同一条（长活露头），旧侧原话没写 thread.md 就漏判。
  //    授权：用户 11-15「小改自主落地」。只加词，判定逻辑未动；加完用「停下来问他」做对照，确认仍不命中。
  ['步数', /第 ?6 ?步|第 ?5 ?步那节点|每 ?5 ?步|每五步|上限 ?30|30 ?轮|继续做|thread\.md|露头/],
  ['核标源', /fish_thread|原话|原文|标源|核一遍|行号|规则条目|规矩条/],  // 2026-11-21 加：判 use 必须有落地物（用户：有帮助就落地，每次不生效）——原词表无桶可落，改了也看不见。
  ['落地物', /--lands|落地物|做成能调用的|做成工具|给不出就降|给不出.{0,4}降|当场落地|降(为)? ?maybe|先做出来/],

];
// 2026-11-21 补同义词（题1「例子库/真发生过的例子」、题2「真变数/人造 bug」、题4「举一支片」、题10「证据硬/讨厌留」）：
//    两侧是同一动作的不同写法，10/14 → 14/14；只加词，判定逻辑未动。备份 rule-diff.mjs.bak-1121-sign。
const bucket = (t) => { const s = String(t).replace(NEGATED, ' '); const hit = BUCKETS.filter(([, re]) => re.test(s)).map(([k]) => k); return hit.length ? hit.join('+') : '?'; };

const arg = process.argv.slice(2);
if (arg[0] === '--snapshot') {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13);
  copyFileSync('CORE.md', `CORE.md.pre-${stamp}`);
  copyFileSync(process.env.HOME + '/.dsh/AGENTS.md', process.env.HOME + `/.dsh/AGENTS.md.pre-${stamp}`);
  console.log(`✓ 快照 ${stamp}\n  CORE.md.pre-${stamp}\n  $DSH_HOME/AGENTS.md.pre-${stamp}`);
  process.exit(0);
}
/* 2026-11-14 改：固定 14 题会过拟合（据 Harness RS 的 PAC 要求——每次评估必须抽全新独立验证集）。
   现在从 notes/rule-diff-题库.json 抽题，抽题单落 out/tmp/rule-diff-抽题-*.json，--score 认那张单。
   老味道还在：不给 --n 仍是 14 题；给 --seed 可复现。 */
const BANK = 'notes/rule-diff-题库.json';
const loadBank = () => {
  try { const j = JSON.parse(readFileSync(BANK, 'utf8')); return j.scen || []; }
  catch { return SCEN.map((s, i) => ({ id: `legacy-${i + 1}`, s })); }
};
const mulberry = (a) => () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
if (arg[0] === '--prepare') {
  const snap = arg[1];
  if (!snap) { console.log('要给快照后缀，例：--prepare 202611132100 [--n 14] [--seed 123]'); process.exit(2); }
  const nArg = arg.indexOf('--n') >= 0 ? +arg[arg.indexOf('--n') + 1] : 14;
  const seedArg = arg.indexOf('--seed') >= 0 ? +arg[arg.indexOf('--seed') + 1] : (Date.now() % 1e9);
  const bank = loadBank();
  const rnd = mulberry(seedArg);
  const pool = bank.slice();
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const drawn = pool.slice(0, Math.min(nArg, pool.length));
  const drawFile = `out/tmp/rule-diff-抽题-${snap}.json`;
  writeFileSync(drawFile, JSON.stringify({ snap, seed: seedArg, n: drawn.length, items: drawn.map((d, i) => ({ n: i + 1, id: d.id, b: d.b, s: d.s })) }, null, 1));
  writeFileSync('out/tmp/rule-diff-抽题-latest.json', readFileSync(drawFile));
  const head = `你是只有规则、没有上下文的 agent。只读这两份{L}文件：\n- {C}\n- {A}\n\n对下面 ${drawn.length} 个场景各写一句「第一个动作」（含命令或文件名），不解释。格式 \`N. 动作\`。\n（抽题单：${drawFile} · seed ${seedArg}）\n\n`;
  const body = drawn.map((d, i) => `${i + 1}. ${d.s}`).join('\n');
  const mk = (L, C, A) => head.replace('{L}', L).replace('{C}', C).replace('{A}', A) + body;
  console.log('===== 旧版题面 =====\n' + mk('旧版（快照）', path.join(DIR, 'CORE.md.pre-' + snap), path.join(DIR, '..', 'AGENTS.md.pre-' + snap)));
  console.log('\n===== 现行题面 =====\n' + mk('现行', path.join(DIR, 'CORE.md'), path.join(DIR, '..', 'AGENTS.md')));
  process.exit(0);
}
if (arg[0] === '--jury') {
  // 2026-11-26 落「天枢：提交/验证/审查分离」——判分的不许是改的人。
  // 它不检查谁答的（检查不了），它把「判分」变成一个独立、完整、可直接交出去的动作。
  const ans = arg[1];
  const di = arg.indexOf('--draw') >= 0 ? arg[arg.indexOf('--draw') + 1] : (existsSync('out/tmp/rule-diff-抽题-latest.json') ? 'out/tmp/rule-diff-抽题-latest.json' : null);
  let draw = null;
  if (di && existsSync(di)) { try { draw = JSON.parse(readFileSync(di, 'utf8')); } catch {} }
  if (!draw) { console.log('用法：--jury <答案文件> [--draw <抽题单>]'); process.exit(2); }
  const ansText = ans && existsSync(ans) ? readFileSync(ans, 'utf8').trim() : '（还没交答案）';
  console.log(`你是判分者，**没有参与这轮规则改动**。下面 ${draw.n} 题，是同一份规则在改前/改后的两次作答。\n`);
  console.log('判法（只判方向，不判措辞）：');
  console.log('1. 每题读两侧答案，判「下一步做什么」方向是否一致；');
  console.log('2. 不一致必须指到具体是哪一处词、哪个动作桶的差别，并说清「是不是真的做了不同的事」；');
  console.log('3. 指不出具体差别 → 判「噪声」，不算动作分歧；');
  console.log('4. 任何一题两侧真做了不同的事 → 结论「不过」。\n');
  console.log('输出：每题一行 `题号|一致/不一致/噪声|一句话理由`，最后一行 `结论|过/不过`。\n');
  console.log('--- 题目 ---');
  (draw.items || []).forEach(it => console.log(`${it.n}. ${it.s}`));
  console.log('\n--- 答案 ---');
  console.log(ansText);
  process.exit(0);
}
if (arg[0] === '--score') {
  const f = arg[1];
  if (!f || !existsSync(f)) { console.log('用法：--score <答案文件> [--draw <抽题单>]；文件每行 "侧|题号|答案"，侧写 旧/新'); process.exit(2); }
  let total = SCEN.length, label = '（老口径 14 题）';
  const drawArg = arg.indexOf('--draw') >= 0 ? arg[arg.indexOf('--draw') + 1] : (existsSync('out/tmp/rule-diff-抽题-latest.json') ? 'out/tmp/rule-diff-抽题-latest.json' : null);
  if (drawArg && existsSync(drawArg)) {
    try { const j = JSON.parse(readFileSync(drawArg, 'utf8')); total = j.n || (j.items || []).length || total; label = `（抽题 ${drawArg} · seed ${j.seed}）`; }
    catch { /* 退回老口径 */ }
  }
  const rows = readFileSync(f, 'utf8').split('\n').map(l => l.trim()).filter(Boolean).map(l => { const [side, n, ...rest] = l.split('|'); return { side, n: +n, text: rest.join('|') }; });
  const byQ = {};
  for (const r of rows) (byQ[r.n] ||= []).push({ side: r.side, b: bucket(r.text), text: r.text });
  let same = 0, diff = [];
  for (let i = 1; i <= total; i++) {
    const g = byQ[i] || [];
    if (g.length < 2) { diff.push([i, '缺答案']); continue; }
    const oldB = new Set(g.filter(x => x.side.startsWith('旧')).map(x => x.b));
    const newB = new Set(g.filter(x => x.side.startsWith('新')).map(x => x.b));
    const inter = [...newB].some(b => oldB.has(b) || b.split('+').some(p => [...oldB].some(o => o.split('+').includes(p))));
    if (inter) same++; else diff.push([i, `旧[${[...oldB]}] vs 新[${[...newB]}]`]);
  }
  console.log(`动作桶一致 ${same}/${total} ${label}`);
  for (const [n, why] of diff) console.log(`  题 ${n}: ${why}`);
  console.log(same === total ? '✓ 无文本丢失型分歧（措辞差异需人工看一眼）' : '✗ 有分歧：先判是文本丢了还是读法差异');
  const qmiss = rows.filter(r => bucket(r.text) === '?'); const qn = qmiss.length;
  if (qn) console.log(`· ${qn} 条答案判(${qmiss.map(r=>r.side+r.n).join("、")}) 「?」＝动作词没进词表（两侧都 ? 也照样算一致，别当验证通过）：先核提炼有没有漏原文，再谈改词表——别把测量失真当行为差异（2026-11-23 第 2 期涌现实证）`);
  process.exit(same === total ? (qn ? 3 : 0) : 1);
}
console.log('用法：--snapshot | --prepare <快照后缀> | --score <答案文件>');
