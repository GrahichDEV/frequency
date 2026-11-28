"""Generates the Frequency app icon (a single 1024x1024 PNG).

Run with Pillow available, then hand the PNG to `npx tauri icon`:

    python scripts/make_icon.py src-tauri/icon-source.png
    npx tauri icon src-tauri/icon-source.png
"""

from __future__ import annotations

import sys

import numpy as np
from PIL import Image, ImageDraw

S = 4096          # supersampled canvas, downscaled at the end
OUT = 1024        # final size
RADIUS = int(S * 0.225)

TOP = (124, 92, 255)      # violet
BOTTOM = (34, 211, 190)   # teal


def gradient(size: int) -> Image.Image:
    y, x = np.mgrid[0:size, 0:size]
    t = ((x / size) * 0.45 + (y / size) * 0.55).astype(np.float32)
    t = np.clip(t, 0.0, 1.0)[..., None]
    top = np.array(TOP, dtype=np.float32)
    bottom = np.array(BOTTOM, dtype=np.float32)
    rgb = top * (1.0 - t) + bottom * t
    return Image.fromarray(rgb.astype(np.uint8), mode="RGB")


def main(destination: str) -> None:
    base = gradient(S).convert("RGBA")

    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=RADIUS, fill=255)

    # A soft inner highlight so the tile does not look flat.
    highlight = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    hd = ImageDraw.Draw(highlight)
    hd.ellipse([-S * 0.35, -S * 0.65, S * 1.35, S * 0.55], fill=(255, 255, 255, 40))

    tile = Image.composite(base, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask)
    tile = Image.alpha_composite(tile, Image.composite(highlight, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))

    art = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(art)

    # Shadow pass for the arrow + tray.
    shadow = (0, 0, 0, 60)
    off = int(S * 0.012)
    d.rounded_rectangle(
        [int(S * 0.451) + off, int(S * 0.19) + off, int(S * 0.549) + off, int(S * 0.42) + off],
        radius=int(S * 0.03), fill=shadow,
    )
    d.line(
        [(int(S * 0.317) + off, int(S * 0.635) + off), (int(S * 0.317) + off, int(S * 0.767) + off),
         (int(S * 0.683) + off, int(S * 0.767) + off), (int(S * 0.683) + off, int(S * 0.635) + off)],
        fill=shadow, width=int(S * 0.04), joint="curve",
    )

    ink = (255, 255, 255, 255)

    # Arrow shaft.
    d.rounded_rectangle(
        [int(S * 0.451), int(S * 0.19), int(S * 0.549), int(S * 0.40)],
        radius=int(S * 0.03), fill=ink,
    )
    # Arrow head.
    d.polygon(
        [(int(S * 0.371), int(S * 0.390)), (int(S * 0.629), int(S * 0.390)), (int(S * 0.5), int(S * 0.578))],
        fill=ink,
    )
    # Tray.
    d.line(
        [(int(S * 0.317), int(S * 0.635)), (int(S * 0.317), int(S * 0.767)),
         (int(S * 0.683), int(S * 0.767)), (int(S * 0.683), int(S * 0.635))],
        fill=ink, width=int(S * 0.04), joint="curve",
    )

    tile = Image.alpha_composite(tile, Image.composite(art, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))
    tile = tile.resize((OUT, OUT), Image.LANCZOS)
    tile.save(destination, "PNG")
    print(f"wrote {destination} ({OUT}x{OUT})")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "icon-source.png")
