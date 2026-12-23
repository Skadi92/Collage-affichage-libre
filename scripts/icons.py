#!/usr/bin/env python3
"""Génère les icônes de l'application (PWA) dans site/icons/. Usage : python3 scripts/icons.py"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).resolve().parent.parent / "site" / "icons"
OUT.mkdir(parents=True, exist_ok=True)
S = 1024
BG, BOARD, POSTER, ACCENT, INK = "#1f2937", "#f9fafb", "#22c55e", "#f59e0b", "#111827"
FONT = next((p for p in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
                         "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"] if Path(p).exists()), None)


def draw(scale=1.0):
    """scale < 1 : motif réduit pour l'icône « maskable » (zone de sécurité Android)."""
    im = Image.new("RGB", (S, S), BG)
    d = ImageDraw.Draw(im)
    c = S / 2
    k = lambda v: c + (v - c) * scale            # mise à l'échelle autour du centre
    # pieds du panneau
    for x in (380, 644):
        d.rounded_rectangle([k(x - 22), k(560), k(x + 22), k(800)], radius=10 * scale, fill="#9ca3af")
    # panneau
    d.rounded_rectangle([k(190), k(150), k(834), k(590)], radius=40 * scale, fill=BOARD)
    # affiches collées
    d.rounded_rectangle([k(240), k(200), k(500), k(540)], radius=16 * scale, fill=POSTER)
    d.rounded_rectangle([k(530), k(200), k(784), k(380)], radius=16 * scale, fill=ACCENT)
    d.rounded_rectangle([k(530), k(405), k(784), k(540)], radius=16 * scale, fill="#60a5fa")
    for y in (280, 340, 400):                    # lignes de texte sur l'affiche verte
        d.rounded_rectangle([k(275), k(y), k(465), k(y + 26)], radius=13 * scale, fill="#dcfce7")
    # « 92 »
    if FONT:
        f = ImageFont.truetype(FONT, int(140 * scale))
        d.text((k(512), k(895)), "92", font=f, fill=BOARD, anchor="mm")
    return im


icons = {"icon-512.png": (draw(), 512), "icon-192.png": (draw(), 192),
         "apple-touch-icon.png": (draw(), 180), "maskable-512.png": (draw(0.78), 512),
         "favicon-32.png": (draw(), 32)}
for name, (im, size) in icons.items():
    im.resize((size, size), Image.LANCZOS).save(OUT / name, optimize=True)
    print(OUT / name)
