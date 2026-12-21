#!/usr/bin/env node
/** release-sort.mjs —— Release 列表按版本号倒序（2026-12-03 从 repo-check 抽出，便于留出题直测）
 *
 * 为什么要有：Gitee 的 releases 接口默认 per_page=20 且按创建时间「旧→新」返回。
 * 只取一页时，第 21 个及以后的最新版会落在第二页 → repo-check 误报「最高版没有对应 Release」。
 * 修法两半：请求带 per_page=100（取全量）＋ 本地按语义版本倒序（不依赖服务端顺序）。
 *
 * 用法：import { sortReleases } from './release-sort.mjs'
 */
export function vkey(tag) {
  return String(tag || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
}

export function sortReleases(rels) {
  if (!Array.isArray(rels)) return [];
  return [...rels].sort((a, b) => {
    const x = vkey(a?.tag_name), y = vkey(b?.tag_name);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (y[i] || 0) - (x[i] || 0);
      if (d) return d;
    }
    return 0;
  });
}
