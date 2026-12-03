#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""color_guard.py —— 配色的两把尺子，能量出来才算数（2026-12-03）

一、三色占比（60-30-10）
  把一帧量化到 12 色，按面积排序，报出「底/次/强调」实际占比。
  判据：底 55–70%、次 20–35%、强调 ≤12%。超出就报哪一档超了。

二、对比度（WCAG 2.x）
  相对亮度 L = 0.2126R + 0.7152G + 0.0722B（先做 sRGB 线性化）
  对比 = (L亮+0.05)/(L暗+0.05)
  判据：正文 ≥4.5:1，大字（≥24px 粗体或 ≥18.66px 粗体/24px 常规）≥3:1。

用法：
  python3 tools/color_guard.py frame.png                 # 只量占比
  python3 tools/color_guard.py frame.png --fg F2F6FF --bg 121A24
"""
import argparse
import sys

from PIL import Image

PALETTE_N = 12


def hex2rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def rgb2hex(rgb):
    return "#%02X%02X%02X" % rgb


def _lin(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def luminance(rgb):
    r, g, b = (_lin(x) for x in rgb[:3])
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def ratios(path):
    """按色性归类，而不是按量化色号：底 / 结构 / 强调。

    底   ：低饱和且暗（V<0.28）
    结构 ：其余低饱和（文字、卡片、灰阶）
    强调 ：饱和度 S≥0.35 且亮度 V≥0.35（真正带色相的东西）
    """
    im = Image.open(path).convert("RGB")
    small = im.resize((480, int(480 * im.height / im.width)))
    px = list(small.getdata())
    n = len(px)
    base = struct = accent = 0
    acc_rgb = {}
    for r, g, b in px:
        mx, mn = max(r, g, b), min(r, g, b)
        v = mx / 255.0
        s = 0 if mx == 0 else (mx - mn) / mx
        if s >= 0.35 and v >= 0.35:
            accent += 1
            acc_rgb[(r, g, b)] = acc_rgb.get((r, g, b), 0) + 1
        elif v < 0.28 and s < 0.5:
            base += 1
        else:
            struct += 1
    top_accent = sorted(acc_rgb.items(), key=lambda kv: -kv[1])[:3]
    return (base / n * 100, struct / n * 100, accent / n * 100,
            [(rgb2hex(c), k / max(1, accent) * 100) for c, k in top_accent])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("frame")
    ap.add_argument("--fg")
    ap.add_argument("--bg")
    a = ap.parse_args()

    base, second, accent, top_accent = ratios(a.frame)
    print(f"帧：{a.frame}")
    if top_accent:
        print("强调色：" + "、".join(f"{hx} {p:.0f}%" for hx, p in top_accent))
    else:
        print("强调色：无（一帧里没有饱和色）")
    print(f"\n三档：底 {base:.1f}%（55–70）· 次 {second:.1f}%（20–35）· 强调 {accent:.1f}%（≤12）")
    bad = []
    if not 55 <= base <= 70:
        bad.append(f"底占比 {base:.1f}%")
    if not 20 <= second <= 35:
        bad.append(f"次占比 {second:.1f}%")
    if accent > 12:
        bad.append(f"强调占比 {accent:.1f}%")
    print("判定：" + ("过" if not bad else "超线 → " + "，".join(bad)))

    if a.fg and a.bg:
        c = contrast(hex2rgb(a.fg), hex2rgb(a.bg))
        need = 4.5
        print(f"\n对比度 {a.fg}／{a.bg} = {c:.2f}:1（正文需 ≥4.5，大字需 ≥3.0）")
        print("判定：" + ("过" if c >= need else ("大字可过" if c >= 3.0 else "不过")))


if __name__ == "__main__":
    main()