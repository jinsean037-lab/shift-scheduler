# -*- coding: utf-8 -*-
"""小程序 / 网页 logo：参照最终版手绘小猪（团子身体 + 尖耳 + 竖线眼 + 墨线描边 + 粉色）
运行：python generate_logo.py   —— 输出到本目录。"""
import os
import math
import random
from PIL import Image, ImageDraw

SS = 3
BASE = 1024
OUT = os.path.dirname(os.path.abspath(__file__))

INK = (46, 56, 44, 255)
PINK = (251, 208, 214, 255)
PINK_DEEP = (244, 183, 194, 255)
BLUSH = (248, 165, 182, 255)
RED = (139, 26, 26, 255)
RED_DEEP = (104, 18, 18, 255)
WHITE = (255, 255, 255, 255)


def S(v):
    return v * SS


def ink_path(d, pts, color=INK, width=3.0, closed=True, seed=0, jitter=0.25):
    rnd = random.Random(seed)
    seq = list(pts) + ([pts[0]] if closed else [])
    seq2 = [(x + rnd.uniform(-jitter, jitter), y + rnd.uniform(-jitter, jitter)) for x, y in seq]
    d.line([(S(x), S(y)) for x, y in seq2], fill=color, width=max(1, int(S(width))), joint='curve')
    r = width / 2.0
    for (px, py) in (seq2[0], seq2[-1]):
        d.ellipse([S(px - r), S(py - r), S(px + r), S(py + r)], fill=color)


def squircle(cx, cy, rx, ry, n=140, power=2.4, wobble=0.012, seed=0):
    rnd = random.Random(seed)
    pts = []
    for i in range(n):
        a = 2 * math.pi * i / n
        ca, sa = math.cos(a), math.sin(a)
        x = rx * math.copysign(abs(ca) ** (2.0 / power), ca)
        y = ry * math.copysign(abs(sa) ** (2.0 / power), sa)
        r = 1 + rnd.uniform(-wobble, wobble)
        pts.append((cx + x * r, cy + y * r))
    return pts


def ellipse_pts(cx, cy, rx, ry, n=80, wobble=0.012, seed=0):
    rnd = random.Random(seed)
    pts = []
    for i in range(n):
        a = 2 * math.pi * i / n
        r = 1 + rnd.uniform(-wobble, wobble)
        pts.append((cx + rx * r * math.cos(a), cy + ry * r * math.sin(a)))
    return pts


def fill_shape(d, pts, color):
    d.polygon([(S(x), S(y)) for x, y in pts], fill=color)


def stroke(d, pts, width=3.0, color=INK, seed=0):
    ink_path(d, pts, color, width, closed=False, seed=seed)


def draw_logo(bg_top=(163, 32, 32), bg_bottom=RED, with_ring=True):
    """圆形徽标：深红圆底 + 粉色小猪脸"""
    img = Image.new('RGBA', (S(BASE), S(BASE)), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # 圆底（竖向渐变）
    R = BASE / 2
    for i in range(int(R)):
        t = i / R
        col = tuple(int(bg_top[k] + (bg_bottom[k] - bg_top[k]) * t) for k in range(3))
        d.ellipse([S(R - i), S(R - i), S(R + i), S(R + i)], fill=col + (255,))

    if with_ring:
        d.ellipse([S(34), S(34), S(BASE - 34), S(BASE - 34)], outline=WHITE, width=int(S(20)))

    cx, cy = BASE / 2, BASE / 2 + 26
    rx, ry = 276, 250

    # 耳朵（先画，压在脸下面一点）
    for side in (-1, 1):
        ear = [
            (cx + side * 150, cy - ry + 34),
            (cx + side * 262, cy - ry - 78),
            (cx + side * 320, cy - ry + 46),
        ]
        fill_shape(d, ear, PINK_DEEP)
        ink_path(d, ear + [ear[0]], INK, 22, seed=11 + side)
        inner = [
            (cx + side * 196, cy - ry + 22),
            (cx + side * 254, cy - ry - 40),
            (cx + side * 276, cy - ry + 26),
        ]
        fill_shape(d, inner, (226, 148, 168, 255))

    # 脸
    face = squircle(cx, cy, rx, ry, power=3.0, seed=7)
    fill_shape(d, face, PINK)
    ink_path(d, face, INK, 26, seed=9)

    # 腮红
    for side in (-1, 1):
        bl = ellipse_pts(cx + side * 210, cy + 66, 62, 40, seed=21 + side, wobble=0.08)
        fill_shape(d, bl, BLUSH)

    # 竖线眼
    for side in (-1, 1):
        stroke(d, [(cx + side * 96, cy - 46), (cx + side * 104, cy + 54)], 26, INK, seed=31 + side)

    # 鼻子（墨色椭圆 + 粉色内芯）
    nose = ellipse_pts(cx, cy + 118, 92, 68, seed=41, wobble=0.03)
    fill_shape(d, nose, INK)
    inner = ellipse_pts(cx - 4, cy + 110, 70, 48, seed=43, wobble=0.05)
    fill_shape(d, inner, PINK_DEEP)
    for side in (-1, 1):
        n = ellipse_pts(cx + side * 30, cy + 112, 13, 19, seed=45 + side, wobble=0.06)
        fill_shape(d, n, INK)

    # 微笑（U 形弧线：两端高、中间低）
    mouth = []
    for i in range(13):
        t = i / 12.0
        a = math.pi * (0.14 + 0.72 * t)
        mouth.append((cx + 92 * math.cos(a), cy + 178 + 44 * math.sin(a)))
    ink_path(d, mouth, INK, 24, closed=False, seed=51)

    # 高光
    hl = ellipse_pts(cx - 150, cy - 150, 60, 34, seed=61, wobble=0.1)
    fill_shape(d, hl, (255, 255, 255, 170))

    return img


def save(img, name, size):
    out = img.resize((size, size), Image.LANCZOS)
    path = os.path.join(OUT, name)
    out.save(path, 'PNG')
    print('saved', path, os.path.getsize(path), 'bytes')


if __name__ == '__main__':
    logo = draw_logo()
    save(logo, 'logo-mp-240.png', 240)
    save(logo, 'logo-web-512.png', 512)
    save(logo, 'logo-web-192.png', 192)
    save(logo, 'favicon-64.png', 64)
    save(logo, 'favicon-32.png', 32)
    # 透明底版本（favicon 用）
    trans = draw_logo(bg_top=(255, 255, 255), bg_bottom=(255, 255, 255), with_ring=False)
    # 重新画成纯粉猪 + 透明底
    print('ALL LOGO DONE')
