#!/usr/bin/env python3
"""Draws the glyphs of apps into shell/src/app_glyphs.blood, as one picture with a square for each.

usage: shell/glyphs/build.py
needs: google-chrome and Pillow

Each is SVG, 100 across like the tile it goes on. W is the glyph, and K is where the tile shows through it.
"""
import base64, io, pathlib, subprocess, tempfile
from PIL import Image

CELL, COLS = 112, 7
GLYPHS = {
    'receipt': '<path d="M29 23a4 4 0 0 1 4-4H67a4 4 0 0 1 4 4V81L62.5 75 56 81 50 75 44 81 37.5 75 29 81Z" fill="W"/><path d="M39 35H61M39 47H61M39 59H52" stroke="K" stroke-width="5.5" stroke-linecap="round" fill="none"/>',
    'list': '<circle cx="28" cy="30" r="6.5" fill="W"/><circle cx="28" cy="50" r="6.5" fill="W"/><circle cx="28" cy="70" r="6.5" fill="W"/><path d="M45 30H75M45 50H75M45 70H66" stroke="W" stroke-width="8.5" stroke-linecap="round" fill="none"/>',
    'check': '<rect x="21" y="21" width="58" height="58" rx="14" fill="W"/><path d="M35 51 46 62 66 39" stroke="K" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    'mail': '<rect x="18" y="27" width="64" height="47" rx="9" fill="W"/><path d="M26 37 46 53.5a6.5 6.5 0 0 0 8 0L74 37" stroke="K" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    'calendar': '<path d="M36 17V27M64 17V27" stroke="W" stroke-width="7" stroke-linecap="round"/><rect x="21" y="23" width="58" height="57" rx="11" fill="W"/><path d="M21 41H79" stroke="K" stroke-width="4.5"/><g fill="K"><circle cx="36" cy="54" r="4.2"/><circle cx="50" cy="54" r="4.2"/><circle cx="64" cy="54" r="4.2"/><circle cx="36" cy="67" r="4.2"/><circle cx="50" cy="67" r="4.2"/></g>',
    'bolt': '<path d="M57 16 28 55H47L42 84 73 44H53Z" fill="W" stroke="W" stroke-width="5" stroke-linejoin="round"/>',
    'note': '<path d="M24 29a9 9 0 0 1 9-9H67a9 9 0 0 1 9 9V60L57 80H33a9 9 0 0 1-9-9Z" fill="W"/><path d="M37 36H63M37 48H63M37 60H48" stroke="K" stroke-width="5" stroke-linecap="round" fill="none"/><path d="M57 80V67a7 7 0 0 1 7-7H76Z" fill="K" fill-opacity=".45"/>',
    'house': '<path d="M50 23 22 48H29V73A5 5 0 0 0 34 78H66A5 5 0 0 0 71 73V48H78Z" fill="W" stroke="W" stroke-width="5" stroke-linejoin="round"/><path d="M42 80V63A8 8 0 0 1 58 63V80Z" fill="K"/>',
    'cloud': '<path d="M34 71a16.5 16.5 0 0 1-2-32.9 21 21 0 0 1 40-3A18 18 0 0 1 70 71Z" fill="W"/>',
    'laptop': '<rect x="25" y="27" width="50" height="35" rx="6" fill="W"/><rect x="31" y="33" width="38" height="23" rx="2" fill="K"/><rect x="17" y="66" width="66" height="8" rx="4" fill="W"/>',
    'board': '<rect x="20" y="21" width="27" height="25" rx="7" fill="W"/><rect x="20" y="52" width="27" height="27" rx="7" fill="W" fill-opacity=".78"/><rect x="53" y="21" width="27" height="34" rx="7" fill="W"/><rect x="53" y="61" width="27" height="18" rx="7" fill="W" fill-opacity=".78"/><path d="M28 31H39M61 31H72M61 41H68" stroke="K" stroke-width="4" stroke-linecap="round"/>',
    'people': '<g fill="W" fill-opacity=".7"><circle cx="67" cy="38" r="10.5"/><path d="M72 76H86C84.5 62 77 55 67 55C64.5 55 62 55.4 60 56.2 67 60.5 71 67 72 76Z"/></g><circle cx="41" cy="36" r="14" fill="W"/><path d="M15 78C17 62 28 55 41 55S65 62 67 78Z" fill="W" stroke="W" stroke-width="2" stroke-linejoin="round"/>',
    'person': '<circle cx="50" cy="37" r="14.5" fill="W"/><path d="M23 78C25.5 62 37 55.5 50 55.5S74.5 62 77 78Z" fill="W" stroke="W" stroke-width="2" stroke-linejoin="round"/>',
    'bars': '<g fill="W"><rect x="22" y="54" width="15" height="25" rx="4.5"/><rect x="42.5" y="39" width="15" height="40" rx="4.5"/><rect x="63" y="22" width="15" height="57" rx="4.5"/></g>',
    'pie': '<path d="M46 27A26 26 0 1 0 73 54H46Z" fill="W"/><path d="M54 19A27 27 0 0 1 81 46H54Z" fill="W"/>',
    'message': '<path d="M50 22C32 22 18 33 18 47.5 18 56 22.5 63 30 67.5L27 80 42 72C44.6 72.5 47.3 72.7 50 72.7 68 72.7 82 62 82 47.5S68 22 50 22Z" fill="W"/>',
    'folder': '<path d="M19 34A7 7 0 0 1 26 27H40L48 35H74A7 7 0 0 1 81 42V67A7 7 0 0 1 74 74H26A7 7 0 0 1 19 67Z" fill="W"/><path d="M19 46H81" stroke="K" stroke-width="4" stroke-opacity=".6"/>',
    'globe': '<circle cx="50" cy="50" r="31" fill="W"/><g stroke="K" stroke-width="4.5" fill="none"><ellipse cx="50" cy="50" rx="13.5" ry="31"/><path d="M19 50H81"/></g>',
    'prompt': '<path d="M27 34 43 50 27 66M50 68H73" stroke="W" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
    'key': '<path d="M50 50 77 77M64 64 73 55" stroke="W" stroke-width="9.5" stroke-linecap="round" fill="none"/><circle cx="39" cy="39" r="19" fill="W"/><circle cx="35" cy="35" r="6.5" fill="K"/>',
    'book': '<path d="M50 31C42 25.5 32 23 19 23V69C32 69 42 71.5 50 77 58 71.5 68 69 81 69V23C68 23 58 25.5 50 31Z" fill="W"/><path d="M50 33V75" stroke="K" stroke-width="4.5"/>',
    'heart': '<path d="M50 80C24 63 17 50 17 39.5A17 17 0 0 1 50 33.5 17 17 0 0 1 83 39.5C83 50 76 63 50 80Z" fill="W"/>',
    'bell': '<path d="M50 20A21 21 0 0 0 29 41C29 58 21 61 21 68H79C79 61 71 58 71 41A21 21 0 0 0 50 20Z" fill="W" stroke="W" stroke-width="3" stroke-linejoin="round"/><path d="M41 75A9.5 9.5 0 0 0 59 75Z" fill="W"/>',
    'grid': '<g fill="W"><rect x="21" y="21" width="26" height="26" rx="7"/><rect x="53" y="21" width="26" height="26" rx="7"/><rect x="21" y="53" width="26" height="26" rx="7"/><rect x="53" y="53" width="26" height="26" rx="7"/></g>',
    'agent': '<g transform="translate(17 18) scale(2.75)" stroke="W" stroke-width="2.2" stroke-linecap="round" fill="none"><path d="M12 3.2V6.5"/><circle cx="12" cy="2.6" r="1.2" fill="W" stroke="none"/><rect x="4" y="6.5" width="16" height="12.5" rx="4"/><path d="M1.6 11.5V14.5M22.4 11.5V14.5"/><path d="M9 11.3V13.5M15 11.3V13.5" stroke-width="2.7"/></g>',
    'settings': '<g transform="translate(17 15) scale(2.75)" stroke="W" stroke-width="2.2" stroke-linejoin="round" fill="none"><circle cx="12" cy="12.7" r="3.2"/><path d="M10.3 3.4H13.7L14.3 6.1 16 7.1 18.6 6.2 20.3 9.2 18.3 11V13L20.3 14.8 18.6 17.8 16 16.9 14.3 17.9 13.7 20.6H10.3L9.7 17.9 8 16.9 5.4 17.8 3.7 14.8 5.7 13V11L3.7 9.2 5.4 6.2 8 7.1 9.7 6.1Z" transform="translate(0 .7)"/></g>',
}

rows = -(-len(GLYPHS) // COLS)
cells = "".join(f'<svg width="{CELL}" height="{CELL}" viewBox="0 0 100 100">{art.replace(chr(34) + "W" + chr(34), "\'#fff\'").replace(chr(34) + "K" + chr(34), "\'#000\'")}</svg>' for art in GLYPHS.values())
with tempfile.TemporaryDirectory() as tmp:
    page, out = pathlib.Path(tmp, "page.html"), pathlib.Path(tmp, "out.png")
    page.write_text(f"<!doctype html><style>*{{margin:0}}body{{width:{CELL * COLS}px;background:#000;display:flex;flex-wrap:wrap}}</style>{cells}")
    subprocess.run(["google-chrome", "--headless=new", "--disable-gpu", "--hide-scrollbars", f"--user-data-dir={tmp}/chrome", f"--window-size={CELL * COLS},{CELL * rows}", "--force-device-scale-factor=1", f"--screenshot={out}", page.as_uri()], check=True, capture_output=True)
    png = io.BytesIO()
    Image.open(out).convert("L").save(png, "PNG", optimize=True)
names = ", ".join(f'"{n}"' for n in GLYPHS)
(pathlib.Path(__file__).resolve().parents[1] / "src/app_glyphs.blood").write_text(f'''/// The glyphs of apps, white on black. Made by `shell/glyphs/build.py`, which has their shapes.
namespace one.shell

pub const GLYPH_CELL: u64 = {CELL}
pub const GLYPH_COLS: u64 = {COLS}
pub const GLYPH_NAMES: [str; {len(GLYPHS)}] = [{names}]
pub const GLYPH_ATLAS: str = "{base64.b64encode(png.getvalue()).decode()}"
''')
