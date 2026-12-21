// cred.mjs —— 凭据统一入口（2026-12-08 立）
// 位置：$DSH_HOME/.secrets/（700 目录 / 600 文件），不在工作树里。
// 解析顺序：环境变量 > $DSH_HOME/.secrets/<name> > 旧路径 $DSH_HOME/pbyugujia/<name>（兼容期，会告警）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
export const SECRETS = process.env.DSH_SECRETS_DIR || path.join(DSH_HOME, '.secrets');
const LEGACY = path.join(DSH_HOME, 'pbyugujia');
let warned = false;

export function credPath(name) {
  const p = path.join(SECRETS, name);
  if (fs.existsSync(p)) return p;
  const old = path.join(LEGACY, name);
  if (fs.existsSync(old)) {
    if (!warned) { console.error('[cred] 仍在用旧路径：' + old); warned = true; }
    return old;
  }
  return p;
}

export function credText(name, envName) {
  if (envName && process.env[envName]) return process.env[envName].trim();
  return fs.readFileSync(credPath(name), 'utf8').trim();
}

export function credJson(name) {
  return JSON.parse(fs.readFileSync(credPath(name), 'utf8'));
}

/** 目录型凭据：secrets/ 下的单文件 key */
export const KEY_DIR = path.join(SECRETS, 'keys');
export function keyPath(file) {
  const p = path.join(KEY_DIR, file);
  const old = path.join(LEGACY, 'secrets', file);
  return fs.existsSync(p) ? p : old;
}
export function keyText(file) {
  return fs.readFileSync(keyPath(file), 'utf8').trim();
}
