#!/usr/bin/env python3
"""Draws the icons that apps have on an iPhone, from the Phosphor Icons (MIT) that they have on a computer too.

usage: scripts/build-app-icons.py <folder of @phosphor-icons/core>
needs: google-chrome and Pillow

Writes clients/ios/Assets.xcassets/ph-*.imageset, and shell-ios/src/app_icons.blood with their names. Which icon goes with which
name comes from SYMBOLS in shell/src/ui_tree.blood, and from ONLY_PHONE.
"""
import json, pathlib, re, subprocess, sys, tempfile
from PIL import Image

ONLY_PHONE = [("checkmark.circle.fill", "check-circle-fill"), ("exclamationmark.circle.fill", "warning-circle-fill"), ("paperclip", "paperclip"), ("arrow.up.right", "arrow-up-right")]
SIDE = 96
# iOS leaves 4% free on each side of an icon, so that much of the edge is cut off here.
CUT = 256 * 0.04
repo = pathlib.Path(__file__).resolve().parents[1]
art = pathlib.Path(sys.argv[1], "assets")
table = re.search(r"const SYMBOLS: .*?= \[(.*?)\n\]", (repo / "shell/src/ui_tree.blood").read_text(), re.S).group(1)
symbols = ONLY_PHONE + re.findall(r'\("([^"]+)", "([^"]+)"\)', table)
names = sorted({glyph for _, glyph in symbols})


def svg(name):
    text = (art / ("fill" if name.endswith("-fill") else "regular") / f"{name}.svg").read_text()
    inner = re.search(r"<svg[^>]*>(.*)</svg>", text, re.S).group(1)
    return f'<svg width="{SIDE}" height="{SIDE}" viewBox="{CUT} {CUT} {256 - 2 * CUT} {256 - 2 * CUT}" fill="#fff">{inner}</svg>'


with tempfile.TemporaryDirectory() as tmp:
    page, out = pathlib.Path(tmp, "page.html"), pathlib.Path(tmp, "out.png")
    page.write_text(f"<!doctype html><style>*{{margin:0}}body{{display:flex;width:{SIDE * len(names)}px}}svg{{flex:none}}</style>" + "".join(map(svg, names)))
    subprocess.run(["google-chrome", "--headless=new", "--disable-gpu", "--hide-scrollbars", f"--user-data-dir={tmp}/chrome", "--default-background-color=00000000", "--force-device-scale-factor=1", f"--window-size={SIDE * len(names)},{SIDE}", f"--screenshot={out}", page.as_uri()], check=True, capture_output=True)
    sheet = Image.open(out).convert("RGBA")
    for i, name in enumerate(names):
        folder = repo / f"clients/ios/Assets.xcassets/ph-{name}.imageset"
        folder.mkdir(exist_ok=True)
        sheet.crop((i * SIDE, 0, (i + 1) * SIDE, SIDE)).save(folder / f"{name}@3x.png", optimize=True)
        (folder / "Contents.json").write_text(json.dumps({"images": [{"filename": f"{name}@3x.png", "idiom": "universal", "scale": "3x"}], "info": {"author": "xcode", "version": 1}, "properties": {"template-rendering-intent": "template"}}, indent=2) + "\n")

pairs = "\n".join(f'    ("{symbol}", "ph-{glyph}")' for symbol, glyph in symbols)
(repo / "shell-ios/src/app_icons.blood").write_text(f"""/// The icons of apps by the names that apps use. Made by `scripts/build-app-icons.py`, which also draws them.
namespace one.shell_ios

pub const APP_ICONS: [(str, str); {len(symbols)}] = [
{pairs}
]
""")
