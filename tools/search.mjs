#!/usr/bin/env node
/** search.mjs —— AnySearch搜索与网页正文抽取 */
/**
 * search.mjs — AnySearch 的本地壳（不装插件、不进 DSH 插件层）。
 *
 * 为什么写这个：内置 web_search 只给摘要，web_fetch 经常挂（GitHub raw 就挂过两次）。
 * AnySearch 一个接口同时给搜索结果和正文抽取，免费额度够我一天用。
 *
 * 用法：
 *   node tools/search.mjs "查询词" [--n 8] [--tag code.doc] [--zone cn|intl] [--md]
 *   node tools/search.mjs --extract <url>
 *   node tools/search.mjs --tags           # 提示常用 tag
 *
 * 钥匙在 $DSH_HOME/pbyugujia/secrets/anysearch.json，读不到就走匿名（有 IP 限额）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { keyPath } from './lib/cred.mjs';

const HOME = process.env.HOME || os.homedir();
const KEYFILE = keyPath('anysearch.json');
const BASE = 'https://api.anysearch.com/v1';

function key() {
  try { return JSON.parse(fs.readFileSync(KEYFILE, 'utf8')).key || ''; } catch { return ''; }
}

async function call(ep, body) {
  const k = key();
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'dsh-search' };
  if (k) headers.Authorization = `Bearer ${k}`;
  const r = await fetch(`${BASE}${ep}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`非 JSON 响应 HTTP ${r.status}: ${text.slice(0, 200)}`); }
  if (!r.ok || (j.code !== undefined && j.code !== 0)) {
    throw new Error(`HTTP ${r.status} code=${j.code} ${j.message || ''}`);
  }
  return j;
}

const argv = process.argv.slice(2);
const flags = {};
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--extract') { flags.extract = argv[++i]; }
  else if (a === '--n') { flags.n = Number(argv[++i]); }
  else if (a === '--tag') { flags.tag = argv[++i]; }
  else if (a === '--zone') { flags.zone = argv[++i]; }
  else if (a === '--md') { flags.md = true; }
  else if (a === '--tags') { flags.tags = true; }
  else rest.push(a);
}

try {
  if (flags.tags) {
    console.log(`常用 tag（{domain}.{sub_domain}）：
  code.doc    代码/文档
  code.repo   代码仓库
  web.page    普通网页
  其余见 https://www.anysearch.com/docs/api-endpoints/v1-search
不给 tag 就是让网关自己判断，一般更好。`);
    process.exit(0);
  }

  if (flags.extract) {
    const j = await call('/extract', { url: flags.extract });
    const d = j.data || {};
    console.log(`URL: ${flags.extract}`);
    if (d.title) console.log(`标题: ${d.title}`);
    const content = d.content || d.markdown || d.text || '';
    console.log(`正文 ${content.length} 字：\n`);
    console.log(content.slice(0, 4000));
    if (content.length > 4000) console.log(`\n…（截断，全文 ${content.length} 字）`);
    process.exit(0);
  }

  const q = rest.join(' ').trim();
  if (!q) { console.log('要一个查询词，或者 --extract <url>'); process.exit(1); }

  const body = { query: q, max_results: Math.min(10, flags.n || 8) };
  if (flags.tag) body.tag = flags.tag;
  if (flags.zone) body.zone = flags.zone;
  if (flags.md) body.format = 'markdown';

  const j = await call('/search', body);
  const results = (j.data && j.data.results) || [];
  console.log(`查询: ${q}   结果 ${results.length} 条   request_id=${j.request_id || '-'}\n`);
  results.forEach((r, i) => {
    console.log(`${i + 1}. ${r.title || '(无标题)'}`);
    console.log(`   ${r.url || ''}`);
    const snip = (r.snippet || r.content || '').replace(/\s+/g, ' ').trim();
    if (snip) console.log(`   ${snip.slice(0, 220)}${snip.length > 220 ? '…' : ''}`);
    console.log('');
  });
} catch (e) {
  console.error('失败:', e.message);
  process.exit(1);
}
