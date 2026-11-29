# Generates build/icon.png (1024x1024) — electron-builder converts it to .icns.
from PIL import Image, ImageDraw, ImageFilter
import math

S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# macOS-style rounded square (with margin, as Apple's template expects)
m = int(S * 0.09)
r = int(S * 0.22)
box = [m, m, S - m, S - m]

# vertical gradient background
grad = Image.new("RGBA", (S, S))
gd = ImageDraw.Draw(grad)
top, bot = (124, 92, 255), (46, 30, 140)
for y in range(S):
    t = y / S
    c = tuple(int(top[i] * (1 - t) + bot[i] * t) for i in range(3)) + (255,)
    gd.line([(0, y), (S, y)], fill=c)
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle(box, radius=r, fill=255)
img.paste(grad, (0, 0), mask)

# soft inner glow
glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
gd2 = ImageDraw.Draw(glow)
gd2.ellipse([S * 0.15, S * 0.05, S * 0.85, S * 0.55], fill=(255, 255, 255, 40))
glow = glow.filter(ImageFilter.GaussianBlur(90))
img.alpha_composite(Image.composite(glow, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))

# wavy "trippy" line + ETH diamond
d = ImageDraw.Draw(img)
pts = []
for i in range(0, 601):
    x = S * 0.2 + (S * 0.6) * i / 600
    y = S * 0.80 + math.sin(i / 600 * math.pi * 3) * S * 0.035
    pts.append((x, y))
d.line(pts, fill=(255, 255, 255, 110), width=int(S * 0.035), joint="curve")

cx, cy, w, h = S * 0.5, S * 0.40, S * 0.19, S * 0.30
white = (255, 255, 255, 255)
light = (232, 226, 255, 255)
# upper half
d.polygon([(cx, cy - h), (cx + w, cy + h * 0.05), (cx, cy + h * 0.28)], fill=white)
d.polygon([(cx, cy - h), (cx - w, cy + h * 0.05), (cx, cy + h * 0.28)], fill=light)
# lower half
d.polygon([(cx, cy + h * 0.42), (cx + w, cy + h * 0.17), (cx, cy + h)], fill=white)
d.polygon([(cx, cy + h * 0.42), (cx - w, cy + h * 0.17), (cx, cy + h)], fill=light)

img.save("build/icon.png")
print("wrote build/icon.png")
