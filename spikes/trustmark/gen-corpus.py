#!/usr/bin/env python3
"""TM2 corpus generator: ~100 clean probes + watermarked positives.

Clean probes must carry NO watermark — they measure false-positive rate.
Positives are generated at corpus runtime by the spike itself (it has the
encoder), so this script only produces the clean base corpus.
"""
import subprocess, os, random, math, struct, zlib

random.seed(20261217)
OUT = "corpus"
os.makedirs(OUT, exist_ok=True)

src = ["../../fixtures/DSCF9243.jpg", "../../fixtures/A.jpg",
       "../../fixtures/gps.jpg", "../../fixtures/cloud.jpg",
       "../../fixtures/C.jpg", "../../fixtures/chain.jpg",
       "../../fixtures/modern-ai.jpg", "../../fixtures/softbinding.jpg"]

# 1. fixture variants: resize/crop/recompress/color — 48 probes
n = 0
for f in src:
    base = os.path.basename(f).replace(".jpg", "")
    for i, op in enumerate(["-z 900 1200", "-z 600 800", "-z 400 500"]):
        out = f"{OUT}/{base}-r{i}.jpg"
        subprocess.run(["sips", "-z", op.split()[1], op.split()[2], f, "--out", out],
                       capture_output=True, check=True)
        n += 1
    # crops via sips cropToHeightWidth
    for i, (h, w) in enumerate([(800, 1000), (500, 700)]):
        out = f"{OUT}/{base}-c{i}.jpg"
        subprocess.run(["sips", "-c", str(h), str(w), f, "--out", out], capture_output=True, check=True)
        n += 1
    # recompressed
    out = f"{OUT}/{base}-q30.jpg"
    subprocess.run(["sips", "-s", "format", "jpeg", "-s", "formatOptions", "30", f, "--out", out],
                   capture_output=True, check=True)
    n += 1

# 2. synthetic photo-like content: gradients, noise, texture mixes — 40 probes
def write_png(path, w, h, pixel_fn):
    # Mutable buffer: bytes += copies the accumulator per pixel, making the
    # loop quadratic in image area — noticeable even at corpus sizes.
    buf = bytearray()
    for y in range(h):
        buf.append(0)
        for x in range(w):
            buf.extend(pixel_fn(x, y))
    raw = bytes(buf)
    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xffffffff)
    hdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", hdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    open(path, "wb").write(png)

W, H = 640, 480
def smooth_noise(seed, scale):
    grid = [[random.random() for _ in range(W // scale + 2)] for _ in range(H // scale + 2)]
    def fn(x, y):
        gx, gy = x / scale, y / scale
        x0, y0 = int(gx), int(gy)
        fx, fy = gx - x0, gy - y0
        fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy)
        v = (grid[y0][x0] * (1 - fx) * (1 - fy) + grid[y0][x0 + 1] * fx * (1 - fy)
             + grid[y0 + 1][x0] * (1 - fx) * fy + grid[y0 + 1][x0 + 1] * fx * fy)
        return v
    return fn

for i in range(10):
    # sky-like gradients with noise — the hardest FP case is structured content
    noise = smooth_noise(i * 7 + 1, 24 + i * 4)
    hue = random.random()
    def make(x, y, noise=noise, hue=hue):
        t = y / H
        v = noise(x, y) * 0.35
        r = int(255 * min(1, max(0, (1 - t) * (0.4 + hue * 0.4) + v)))
        g = int(255 * min(1, max(0, (1 - t * 0.6) * 0.55 + v * 0.8)))
        b = int(255 * min(1, max(0, 0.75 - t * 0.3 + v)))
        return (r, g, b)
    write_png(f"{OUT}/syn-grad{i}.png", W, H, make)

for i in range(10):
    # fine noise / grain — another FP stressor
    base = smooth_noise(i * 13 + 3, 4 + (i % 3) * 2)
    def make(x, y, base=base):
        v = base(x, y)
        g = int(255 * v)
        return (g, int(g * 0.95), int(g * 1.02) & 0xff)
    write_png(f"{OUT}/syn-noise{i}.png", W, H, make)

for i in range(10):
    # geometric patterns — stripes/checkerboards at watermark-relevant frequencies
    freq = 2 ** (i % 5 + 1)
    phase = i * 0.7
    def make(x, y, freq=freq, phase=phase):
        s = math.sin((x / freq + phase)) * math.sin((y / freq) + phase * 0.5)
        v = int(128 + 100 * s)
        return (v, (v + 30) % 256, (v + 90) % 256)
    write_png(f"{OUT}/syn-pat{i}.png", W, H, make)

for i in range(10):
    # dark images — low-signal content
    noise = smooth_noise(i * 3 + 5, 16)
    def make(x, y, noise=noise):
        v = int(40 + 50 * noise(x, y))
        return (v, v - 5 if v > 5 else 0, v + 5 if v < 250 else 255)
    write_png(f"{OUT}/syn-dark{i}.png", W, H, make)

print(f"corpus: {len(os.listdir(OUT))} probes")
