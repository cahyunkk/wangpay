#!/usr/bin/env python3
"""Generator STRUK PEMBAYARAN TOKO KAMU (1080x1920).

Desain disamakan dengan kartu testimoni: latar navy, logo W + TOKO KAMU,
judul dua baris oranye-putih, panel struk putih berisi rincian transaksi,
footer api.tokomu.example + WA order.

Contoh:
  python3 buat-struk-pembayaran.py --out struk.png \
    --order 7741 --tanggal "27 Nov 2026, 06.48 WITA" --pembeli nopal \
    --metode "QRIS — DANA" --nominal 50000 --kode-unik 123
"""
import argparse
from PIL import Image, ImageDraw, ImageFont

BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
BG = (10, 23, 48)
ORANGE = (245, 166, 35)
WHITE = (255, 255, 255)
SOFT = (168, 184, 208)
PAPER = (255, 255, 255)
INK = (10, 23, 48)
GRAY = (100, 116, 139)
GREEN = (22, 163, 74)
DARKORANGE = (217, 119, 6)
import os
LOGO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logo-w.png")


def font(path, size):
    return ImageFont.truetype(path, size)


def fit_font(draw, text, path, max_size, max_width):
    size = max_size
    while size > 20:
        f = font(path, size)
        if draw.textlength(text, font=f) <= max_width:
            return f
        size -= 2
    return font(path, 20)


def center_text(draw, text, y, f, color, W=1080):
    w = draw.textlength(text, font=f)
    draw.text(((W - w) / 2, y), text, font=f, fill=color)


def rp(n):
    return "Rp" + f"{n:,}".replace(",", ".")


def dashed_line(draw, x1, x2, y, color=(203, 213, 225), dash=14, gap=10, width=3):
    x = x1
    while x < x2:
        draw.line([x, y, min(x + dash, x2), y], fill=color, width=width)
        x += dash + gap


def row(draw, label, value, y, lf, vf, lc=GRAY, vc=INK):
    draw.text((50, y), label, font=lf, fill=lc)
    w = draw.textlength(value, font=vf)
    draw.text((850 - w, y), value, font=vf, fill=vc)
    return y + 58


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    md = ImageDraw.Draw(m)
    md.rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=255)
    return m


def main():
    ap = argparse.ArgumentParser(description="Struk pembayaran TOKO KAMU")
    ap.add_argument("--out", required=True)
    ap.add_argument("--order", default="7741")
    ap.add_argument("--tanggal", default="27 Nov 2026, 06.48 WITA")
    ap.add_argument("--pembeli", default="nopal")
    ap.add_argument("--item", default="Top Up Saldo API")
    ap.add_argument("--metode", default="QRIS — DANA")
    ap.add_argument("--nominal", type=int, default=50000)
    ap.add_argument("--kode-unik", type=int, default=123)
    ap.add_argument("--kurs", type=float, default=31.25, help="unit per Rp1")
    ap.add_argument("--kode-redeem", default="9f2ac41bd8074e5fa3c6d1b28e07f5aa")
    a = ap.parse_args()

    total = a.nominal + a.kode_unik
    unit = int(a.nominal * a.kurs)

    img = Image.new("RGB", (1080, 1920), BG)
    d = ImageDraw.Draw(img)

    # Header — sama persis kartu testimoni
    logo = Image.open(LOGO).convert("RGBA")
    logo.thumbnail((118, 118))
    img.paste(logo, (64, 62), logo)
    d.text((212, 74), "TOKO KAMU", font=font(BOLD, 62), fill=WHITE)
    d.text((214, 148), "Gateway AI Pay-As-You-Go", font=font(REG, 33), fill=SOFT)

    # Judul dua baris
    center_text(d, "STRUK", 252, fit_font(d, "STRUK", BOLD, 96, 1000), ORANGE)
    center_text(d, "PEMBAYARAN", 362, fit_font(d, "PEMBAYARAN", BOLD, 96, 1000), WHITE)

    # Panel struk putih
    px1, px2, py = 90, 990, 500
    lf = font(REG, 36)
    vf = font(BOLD, 36)

    # Gambar dulu ke panel sementara untuk hitung tinggi
    panel = Image.new("RGB", (px2 - px1, 1250), PAPER)
    pd = ImageDraw.Draw(panel)
    y = 44
    # Lencana LUNAS
    badge = "✓ LUNAS"
    bf = font(BOLD, 46)
    bw = pd.textlength(badge, font=bf)
    bx1 = (900 - (bw + 72)) / 2
    pd.rounded_rectangle([bx1, y, bx1 + bw + 72, y + 78], radius=39, fill=GREEN)
    pd.text((bx1 + 36, y + 13), badge, font=bf, fill=WHITE)
    y += 104
    center_text(pd, "CAHYO BAGASKORO, PULSA & INTERNET", y, font(REG, 27), GRAY, W=900)
    y += 52
    dashed_line(pd, 50, 850, y)
    y += 34
    y = row(pd, "No. Order", "#" + a.order, y, lf, vf)
    y = row(pd, "Tanggal", a.tanggal, y, lf, font(BOLD, 33))
    y = row(pd, "Pembeli", a.pembeli, y, lf, vf)
    y = row(pd, "Item", a.item, y, lf, vf)
    y = row(pd, "Metode", a.metode, y, lf, vf)
    y += 6
    dashed_line(pd, 50, 850, y)
    y += 34
    y = row(pd, "Nominal", rp(a.nominal), y, lf, vf)
    if a.kode_unik:
        y = row(pd, "Kode Unik", rp(a.kode_unik), y, lf, vf)
    y = row(pd, "TOTAL BAYAR", rp(total), y, font(BOLD, 40), font(BOLD, 42))
    y += 6
    dashed_line(pd, 50, 850, y)
    y += 34
    y = row(pd, "Saldo Diterima", f"{unit:,}".replace(",", ".") + " unit", y, lf, font(BOLD, 36), vc=DARKORANGE)
    y += 14
    # Kotak kode redeem
    pd.rounded_rectangle([50, y, 850, y + 118], radius=18, outline=ORANGE, width=3)
    center_text(pd, "KODE REDEEM", y + 14, font(BOLD, 24), GRAY, W=900)
    center_text(pd, a.kode_redeem, y + 52, fit_font(pd, a.kode_redeem, BOLD, 34, 780), INK, W=900)
    y += 142
    center_text(pd, "Simpan struk ini sebagai bukti pembayaran yang sah.", y, font(REG, 26), GRAY, W=900)
    y += 58

    panel = panel.crop((0, 0, 900, y))
    img.paste(panel, (px1, py), rounded_mask((900, y), 36))
    d.rounded_rectangle([px1 - 4, py - 4, px2 + 4, py + y + 4], radius=40, outline=ORANGE, width=4)

    # Footer — gaya kartu testimoni
    fy = py + y + 56
    center_text(d, "Pembayaran berhasil — saldo langsung aktif", fy, fit_font(d, "Pembayaran berhasil — saldo langsung aktif", BOLD, 42, 1020), WHITE)
    center_text(d, "api.tokomu.example", fy + 78, font(BOLD, 40), ORANGE)
    center_text(d, "Order: WA 08xx-xxxx-xxxx", fy + 142, font(REG, 36), SOFT)

    img.save(a.out)
    print("OK", a.out)


if __name__ == "__main__":
    main()
