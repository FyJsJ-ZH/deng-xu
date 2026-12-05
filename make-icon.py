"""
生成灯叙的 PWA 图标：暗处一盏灯。

为什么手写像素而不是用绘图形状叠加：三层同心圆会在边界留下**硬边**，
缩小到手机桌面尺寸时看得一清二楚（第一版就是这个毛病）。逐像素算
高斯衰减，边界自然是连续的。

用法：python make-icon.py
产出：public/icon-192.png、public/icon-512.png、public/icon-maskable-512.png
"""
import math
import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "public")


def lantern(size: int, *, maskable: bool = False) -> Image.Image:
    # maskable 图标要求内容落在中间 80% 的安全区内，否则被系统裁掉
    scale = 0.78 if maskable else 1.0
    img = Image.new("RGB", (size, size), (20, 20, 22))
    px = img.load()
    c = (size - 1) / 2.0

    for y in range(size):
        for x in range(size):
            dx = (x - c) / scale
            dy = (y - c) / scale
            d = math.hypot(dx, dy) / c          # 0 = 中心

            r, g, b = 20.0, 20.0, 22.0

            glow = math.exp(-d * d * 5.2)       # 主光晕
            r += 62 * glow
            g += 44 * glow
            b += 23 * glow

            warm = math.exp(-d * d * 15.0)      # 近处的暖调
            r += 112 * warm
            g += 80 * warm
            b += 30 * warm

            core = math.exp(-d * d * 130.0)     # 灯芯
            r += 88 * core
            g += 104 * core
            b += 118 * core

            ring = math.exp(-((d - 0.80) * 26.0) ** 2)   # 外圈一道细线
            r += 34 * ring
            g += 26 * ring
            b += 15 * ring

            px[x, y] = (
                max(0, min(255, round(r))),
                max(0, min(255, round(g))),
                max(0, min(255, round(b))),
            )
    return img


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for s in (192, 512):
        lantern(s).save(os.path.join(OUT, f"icon-{s}.png"), optimize=True)
        print(f"icon-{s}.png")
    lantern(512, maskable=True).save(os.path.join(OUT, "icon-maskable-512.png"), optimize=True)
    print("icon-maskable-512.png")
