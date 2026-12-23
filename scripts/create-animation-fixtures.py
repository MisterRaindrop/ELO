"""Generate original, deterministic test media. Requires Pillow; no downloads.

Run with the bundled workspace Python. The small fixtures exercise alpha,
disposal, and different frame delays. The larger scene is a user-facing demo
loaded only by the isolated development preview, never bundled in the app.
"""
from pathlib import Path
from PIL import Image, ImageDraw
import math

root = Path(__file__).resolve().parent.parent
fixtures = root / "src/shared/__fixtures__/animation"
fixtures.mkdir(parents=True, exist_ok=True)
frames = []
for index, color in enumerate(["#fa709a", "#90ead2", "#aaa0ff"]):
    frame = Image.new("RGBA", (8, 6), (0, 0, 0, 0))
    ImageDraw.Draw(frame).rectangle((index, 1, index + 4, 4), fill=color)
    frames.append(frame)
frames[0].save(fixtures / "sample.gif", save_all=True, append_images=frames[1:], duration=[100, 200, 100], loop=0, disposal=2)
frames[0].save(fixtures / "sample.webp", save_all=True, append_images=frames[1:], duration=[100, 200, 100], loop=0, lossless=True)
frames[0].save(fixtures / "sample.apng", save_all=True, append_images=frames[1:], duration=[100, 200, 100], loop=0, disposal=0, blend=0)
# A PNG with a non-animation default image must select the animated track.
poster = Image.new("RGBA", (8, 6), "#332255")
poster.save(fixtures / "default-image.png", save_all=True, append_images=frames, default_image=True, duration=[100, 200, 100], loop=0)

scene = root / "src/renderer/src/skins/demo-assets"
scene.mkdir(parents=True, exist_ok=True)
width, height = 640, 360
sky = Image.new("RGB", (width, height))
draw = ImageDraw.Draw(sky)
for y in range(height):
    t = y / height
    draw.line((0, y, width, y), fill=(int(15 + 34 * t), int(20 + 33 * t), int(49 + 27 * t)))
frames = []
for index in range(48):
    t = index / 48 * math.tau
    frame = sky.copy()
    glow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    pen = ImageDraw.Draw(glow)
    for band in range(20):
        points = [(x, 120 + band * 2 + 28 * math.sin(x / 140 + t) + 12 * math.cos(x / 63 - t)) for x in range(-20, width + 20, 4)]
        pen.line(points, fill=(112, 223, 211, max(0, 24 - abs(band - 9) * 2)), width=7)
    frame = Image.alpha_composite(frame.convert("RGBA"), glow)
    pen = ImageDraw.Draw(frame)
    for star in range(48):
        x, y = (star * 157 + 23) % width, (star * 37 + 18) % 220
        a = int(145 + 75 * math.sin(t + star))
        pen.ellipse((x, y, x + 1, y + 1), fill=(a, a, min(255, a + 25)))
    pen.ellipse((448, 52, 493, 97), fill="#e6e3d5")
    pen.ellipse((461, 47, 503, 89), fill="#152139")
    pen.polygon([(0, 280), (110, 215), (218, 294), (369, 249), (479, 282), (640, 220), (640, 360), (0, 360)], fill="#172b40")
    pen.polygon([(0, 309), (118, 266), (268, 319), (397, 287), (520, 312), (640, 285), (640, 360), (0, 360)], fill="#111f33")
    for ripple in range(15):
        y = 309 + ripple * 3
        x = 320 + 11 * math.sin(t + ripple * .7)
        half = 18 + ripple * 4
        pen.line((x - half, y, x + half, y), fill=(48 + ripple, 87 + ripple, 100 + ripple))
    frames.append(frame.convert("RGB"))
frames[0].save(scene / "moonlit-lake.webp", save_all=True, append_images=frames[1:], duration=100, loop=0, quality=78, method=4)
print("Generated 4 tiny codec fixtures and moonlit-lake.webp (original demo).")
