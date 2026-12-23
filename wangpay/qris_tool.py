#!/usr/bin/env python3
"""QRIS tool TOKO KAMU: decode QRIS statis -> buat QRIS dinamis (nominal tertanam).

Payload QRIS = EMVCo TLV. Untuk dinamis:
- tag 01 (point of initiation): "11" (statis) -> "12" (dinamis)
- tag 54: nominal transaksi (IDR, tanpa desimal)
- tag 63: CRC16-CCITT (poly 0x1021, init 0xFFFF) dihitung ulang.
"""
import json
import sys

import segno
import zxingcpp
from PIL import Image


def crc16(data: str) -> str:
    crc = 0xFFFF
    for ch in data:
        crc ^= ord(ch) << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return format(crc, "04X")


def parse(payload: str):
    """Parse TLV level atas -> list of (tag, value)."""
    out, i = [], 0
    while i + 4 <= len(payload):
        tag = payload[i:i + 2]
        ln = int(payload[i + 2:i + 4])
        out.append((tag, payload[i + 4:i + 4 + ln]))
        i += 4 + ln
    return out


def decode_image(path: str) -> str:
    img = Image.open(path)
    results = zxingcpp.read_barcodes(img)
    if not results:
        raise SystemExit(f"Tidak ada QR terbaca di {path}")
    return results[0].text


def make_dynamic(payload: str, amount: int) -> str:
    fields = parse(payload)
    body = {}
    order = []
    for tag, val in fields:
        if tag == "63":
            continue
        if tag == "01":
            val = "12"
        body[tag] = val
        order.append(tag)
    body["54"] = str(int(amount))
    if "54" not in order:
        # EMV: urutan tag menaik; 54 setelah 53, sebelum 55/58.
        order.append("54")
        order.sort()
    raw = "".join(f"{t}{len(body[t]):02d}{body[t]}" for t in order)
    raw += "6304"
    return raw + crc16(raw)


def validate(payload: str) -> bool:
    fields = dict(parse(payload))
    if "63" not in fields:
        return False
    idx = payload.rfind("6304")
    return crc16(payload[:idx + 4]) == fields["63"]


def describe(payload: str) -> dict:
    f = dict(parse(payload))
    merchant = {}
    for root_tag in ("26", "27", "28", "29", "30", "31"):
        if root_tag in f:
            merchant = dict(parse(f[root_tag]))
            break
    return {
        "inisiasi": f.get("01"),
        "acquirer_gui": merchant.get("00"),
        "mpan": merchant.get("02") or merchant.get("01"),
        "mcc": f.get("52"),
        "currency": f.get("53"),
        "amount": f.get("54"),
        "negara": f.get("58"),
        "nama": f.get("59"),
        "kota": f.get("60"),
        "adddata": f.get("62"),
        "crc_valid": validate(payload),
    }


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "decode":
        p = decode_image(sys.argv[2])
        print(p)
    elif cmd == "info":
        p = decode_image(sys.argv[2]) if sys.argv[2].endswith((".jpg", ".png", ".jpeg")) else sys.argv[2]
        print(json.dumps(describe(p), indent=1, ensure_ascii=False))
    elif cmd == "make":
        src, amount, out_png = sys.argv[2], int(sys.argv[3]), sys.argv[4]
        base = decode_image(src) if src.endswith((".jpg", ".png", ".jpeg")) else src
        dyn = make_dynamic(base, amount)
        assert validate(dyn), "CRC hasil tidak valid"
        qr = segno.make(dyn, error="m")
        qr.save(out_png, scale=12, border=2)
        print(dyn)
    elif cmd == "verify":
        p = decode_image(sys.argv[2])
        print(json.dumps(describe(p), indent=1, ensure_ascii=False))
