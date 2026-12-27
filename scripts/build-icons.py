#!/usr/bin/env python3
"""Rebuild Desktop ICON_ATLAS + OPENCODE_PNG (shell/src/icons_data.blood)
and iOS provider asset PNGs (clients/ios/Assets.xcassets/one-provider-*)
from Lucide (MIT) and official provider marks."""

import base64
import io
import json
import os
import re
import subprocess
import tempfile
import urllib.request
from pathlib import Path
from PIL import Image

REPO = Path(__file__).resolve().parent.parent
ICONS_BLOOD = REPO / "shell" / "src" / "icons_data.blood"
IOS_ASSETS = REPO / "clients" / "ios" / "Assets.xcassets"

# Exact ordered list of icon names in shell/src/icons_data.blood
ICON_NAMES = [
    "1password", "app-window", "arrow-clockwise", "arrow-left", "arrow-right",
    "arrow-up", "book-open", "briefcase-fill", "browser", "caret-down",
    "check", "circle-notch", "claude", "cloud", "code",
    "cube", "database", "desktop-tower", "file", "file-text",
    "folder", "gear-six", "git-branch", "github", "key",
    "laptop", "link", "lock-key", "lock-simple", "open-ai-logo",
    "plugs-connected", "plus", "prohibit", "receipt-fill", "robot",
    "scroll", "share", "sidebar-simple", "signature", "squares-four",
    "stack", "terminal-window", "tray", "user", "user-fill",
    "user-plus", "users", "users-three-fill", "warning", "x",
    "caret-right", "stack-one", "stack-two", "dots-three", "square-split-horizontal",
    "planet", "copy", "magnifying-glass", "pencil-simple", "archive",
    "brain", "trash", "arrow-down", "globe-simple", "gauge",
    "shield-check", "chat-circle", "keyboard", "stop", "push-pin",
    "star", "funnel-simple", "arrows-in-line-vertical", "arrow-u-down-left", "zap",
    "home", "heart", "rocket", "flame", "compass", "coffee", "sparkles",
]

# 1:1 mapping from our icon slot names to official Lucide (MIT) icon names
LUCIDE_MAP = {
    "app-window": "app-window",
    "arrow-clockwise": "rotate-cw",
    "arrow-left": "arrow-left",
    "arrow-right": "arrow-right",
    "arrow-up": "arrow-up",
    "book-open": "book-open",
    "briefcase-fill": "briefcase",
    "browser": "globe",
    "caret-down": "chevron-down",
    "check": "check",
    "circle-notch": "clock",
    "cloud": "cloud",
    "code": "code-xml",
    "cube": "box",
    "database": "database",
    "desktop-tower": "monitor",
    "file": "file",
    "file-text": "file-text",
    "folder": "folder",
    "gear-six": "settings",
    "git-branch": "git-branch",
    "key": "key-round",
    "laptop": "laptop",
    "link": "link",
    "lock-key": "lock-keyhole",
    "lock-simple": "lock",
    "plugs-connected": "plug",
    "plus": "plus",
    "prohibit": "ban",
    "receipt-fill": "receipt",
    "robot": "bot",
    "scroll": "scroll-text",
    "share": "share-2",
    "sidebar-simple": "panel-left",
    "signature": "signature",
    "squares-four": "layout-grid",
    "stack": "layers",
    "terminal-window": "terminal",  # Borderless crisp >_
    "tray": "inbox",
    "user": "user",
    "user-fill": "user",
    "user-plus": "user-plus",
    "users": "users",
    "users-three-fill": "users",
    "warning": "triangle-alert",
    "x": "x",
    "caret-right": "chevron-right",
    "stack-one": "layers-2",
    "stack-two": "layers",
    "dots-three": "ellipsis",
    "square-split-horizontal": "columns-2",
    "planet": "globe",
    "copy": "copy",
    "magnifying-glass": "search",
    "pencil-simple": "pencil",
    "archive": "archive",
    "brain": "brain",
    "trash": "trash-2",
    "arrow-down": "arrow-down",
    "globe-simple": "globe",
    "gauge": "gauge",
    "shield-check": "shield-check",
    "chat-circle": "message-circle",
    "keyboard": "keyboard",
    "stop": "square",
    "push-pin": "pin",
    "star": "star",
    "funnel-simple": "list-filter",
    "arrows-in-line-vertical": "chevrons-down-up",
    "arrow-u-down-left": "corner-down-left",
    "zap": "zap",
    "home": "house",
    "heart": "heart",
    "rocket": "rocket",
    "flame": "flame",
    "compass": "compass",
    "coffee": "coffee",
    "sparkles": "sparkles",
}

SVG_CLAUDE_PATH = (
    "M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862"
    "L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447"
    "L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873"
    "H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905"
    "L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623"
    "L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652"
    "L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632"
    "C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965"
    "L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343"
    "L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505"
    "L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463"
    "L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698"
    "L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159"
    "L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53"
    "L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311"
    "L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925"
    "L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711"
    "L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366"
    "L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394"
    "L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405"
    "L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345"
    "L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984"
    "L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219"
    "L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768"
    "L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967"
    "L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752"
    "L52.4285 162.873Z"
)

SVG_OPENAI_PATH = (
    "M18.41,17.316 L18.41,12.796 C18.41,12.416 18.554,12.13 18.886,11.94 L27.972,6.708 "
    "C29.21,5.994 30.684,5.662 32.206,5.662 C37.914,5.662 41.53,10.086 41.53,14.794 "
    "C41.53,15.128 41.53,15.508 41.482,15.888 L32.062,10.37 C31.54,10.038 30.872,10.038 30.35,10.37 "
    "L18.41,17.316 Z M39.628,34.916 L39.628,24.12 C39.628,23.454 39.342,22.98 38.77,22.646 "
    "L26.83,15.7 L30.73,13.464 C31.019,13.274 31.393,13.274 31.682,13.464 L40.768,18.698 "
    "C43.386,20.218 45.146,23.454 45.146,26.594 C45.146,30.21 43.006,33.54 39.626,34.92 Z "
    "M15.604,25.406 L11.704,23.122 C11.37,22.932 11.226,22.646 11.226,22.266 L11.226,11.798 "
    "C11.226,6.708 15.126,2.854 20.408,2.854 C22.408,2.854 24.262,3.52 25.832,4.71 L16.46,10.134 "
    "C15.89,10.466 15.604,10.942 15.604,11.608 L15.604,25.404 Z M24,30.256 L18.41,27.116 "
    "L18.41,20.456 L24,17.316 L29.59,20.456 L29.59,27.116 L24,30.256 Z M27.592,44.716 "
    "C25.592,44.716 23.738,44.052 22.168,42.862 L31.54,37.438 C32.11,37.106 32.396,36.63 32.396,35.964 "
    "L32.396,22.168 L36.344,24.452 C36.678,24.642 36.82,24.928 36.82,25.308 L36.82,35.774 "
    "C36.82,40.864 32.872,44.718 27.592,44.718 Z M16.318,34.11 L7.23,28.876 "
    "C4.614,27.354 2.854,24.12 2.854,20.98 C2.841,17.33 5.043,14.037 8.42,12.654 L8.42,23.5 "
    "C8.42,24.166 8.706,24.642 9.276,24.976 L21.17,31.874 L17.27,34.11 "
    "C16.981,34.301 16.607,34.301 16.318,34.11 Z M15.794,41.91 C10.418,41.91 6.47,37.868 6.47,32.872 "
    "C6.47,32.492 6.518,32.112 6.564,31.732 L15.936,37.152 C16.508,37.486 17.078,37.486 17.648,37.152 "
    "L29.588,30.256 L29.588,34.776 C29.588,35.156 29.448,35.442 29.114,35.632 L20.028,40.864 "
    "C18.79,41.578 17.316,41.91 15.794,41.91 Z M27.592,47.57 C33.243,47.57 38.114,43.595 39.246,38.058 "
    "C44.574,36.678 48,31.68 48,26.592 C48,23.262 46.574,20.028 44.004,17.696 "
    "C44.242,16.696 44.384,15.698 44.384,14.7 C44.384,7.898 38.866,2.806 32.492,2.806 "
    "C31.208,2.806 29.972,2.996 28.732,3.426 C26.512,1.241 23.525,0.011 20.41,0 "
    "C14.758,0 9.887,3.977 8.756,9.514 C3.426,10.894 0,15.89 0,20.98 C0,24.312 1.426,27.546 3.996,29.876 "
    "C3.758,30.876 3.616,31.876 3.616,32.874 C3.616,39.676 9.134,44.766 15.508,44.766 "
    "C16.792,44.766 18.028,44.576 19.268,44.148 C21.488,46.334 24.476,47.564 27.592,47.574 Z"
)

SVG_GITHUB_PATH = (
    "M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-2.16"
    "c-3.2.69-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7"
    " 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55"
    "-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05"
    " 0 0 .97-.31 3.17 1.18a11.02 11.02 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18"
    ".63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68"
    ".41.36.78 1.06.78 2.13v3.16c0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z"
)


def chrome_render(html_text: str, w: int, h: int, transparent: bool = False) -> Image.Image:
    with tempfile.TemporaryDirectory(prefix="one-icons-") as td:
        html_path = Path(td) / "page.html"
        png_path = Path(td) / "out.png"
        html_path.write_text(html_text, encoding="utf-8")
        cmd = [
            "google-chrome",
            "--headless=new",
            "--no-sandbox",
            "--disable-gpu",
            "--hide-scrollbars",
            f"--window-size={w},{h}",
            "--force-device-scale-factor=1",
            f"--screenshot={png_path}",
        ]
        if transparent:
            cmd.append("--default-background-color=00000000")
        cmd.append(f"file://{html_path}")
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return Image.open(png_path).convert("RGBA")


def main() -> None:
    # Read existing icons_data.blood to preserve 1password cell and ANTIGRAVITY_PNG verbatim
    src = ICONS_BLOOD.read_text(encoding="utf-8")
    m_atlas = re.search(r'pub const ICON_ATLAS: str = "([^"]+)"', src)
    m_anti = re.search(r'pub const ANTIGRAVITY_PNG: str = "([^"]+)"', src)
    assert m_atlas and m_anti, "Could not parse existing icons_data.blood"
    old_atlas = Image.open(io.BytesIO(base64.b64decode(m_atlas.group(1)))).convert("L")
    anti_b64 = m_anti.group(1)

    req = urllib.request.Request(
        "https://cdn.jsdelivr.net/npm/@iconify-json/lucide/icons.json",
        headers={"User-Agent": "Mozilla/5.0"},
    )
    lucide = json.loads(urllib.request.urlopen(req, timeout=20).read().decode())

    def lucide_svg(name: str, px: int) -> str:
        ic = lucide["icons"].get(name)
        if not ic:
            alias = lucide.get("aliases", {}).get(name)
            if alias:
                ic = lucide["icons"].get(alias["parent"])
        assert ic, f"Missing Lucide icon: {name}"
        w = ic.get("width", lucide.get("width", 24))
        h = ic.get("height", lucide.get("height", 24))
        body = ic["body"]
        return f'<svg width="{px}" height="{px}" viewBox="0 0 {w} {h}" fill="none" color="#ffffff">{body}</svg>'

    cols = 10
    rows = (len(ICON_NAMES) + cols - 1) // cols
    cell = 48
    scale = 2  # 2x supersample (96px cells) then LANCZOS downsample to 48px
    scell = cell * scale
    glyph_px = 78  # crisp ~81% fill inside 96px cell (matches 48px optical bounds)

    cells_html = []
    for idx, name in enumerate(ICON_NAMES):
        if name == "1password":
            inner = ""  # copied from existing atlas cell 0
        elif name == "claude":
            inner = f'<svg width="{glyph_px}" height="{glyph_px}" viewBox="0 0 248 248" fill="#ffffff"><path d="{SVG_CLAUDE_PATH}"/></svg>'
        elif name == "open-ai-logo":
            inner = f'<svg width="{glyph_px}" height="{glyph_px}" viewBox="0 0 48 48" fill="#ffffff"><path d="{SVG_OPENAI_PATH}"/></svg>'
        elif name == "github":
            inner = f'<svg width="{glyph_px}" height="{glyph_px}" viewBox="0 0 24 24" fill="#ffffff"><path d="{SVG_GITHUB_PATH}"/></svg>'
        else:
            inner = lucide_svg(LUCIDE_MAP[name], glyph_px)
        cells_html.append(f'<div class="c">{inner}</div>')

    atlas_html = f"""<!doctype html><html><head><style>
      *{{margin:0;padding:0;box-sizing:border-box}}
      html,body{{width:{cols*scell}px;height:{rows*scell}px;background:#000;overflow:hidden}}
      .g{{display:grid;grid-template-columns:repeat({cols},{scell}px);grid-auto-rows:{scell}px}}
      .c{{width:{scell}px;height:{scell}px;display:flex;align-items:center;justify-content:center}}
      svg{{display:block}}
    </style></head><body><div class="g">{"".join(cells_html)}</div></body></html>"""

    rendered = chrome_render(atlas_html, cols * scell, rows * scell, transparent=False)
    atlas_l = rendered.convert("L").resize((cols * cell, rows * cell), Image.LANCZOS)
    # Preserve existing 1password cell (index 0)
    atlas_l.paste(old_atlas.crop((0, 0, cell, cell)), (0, 0))

    atlas_buf = io.BytesIO()
    atlas_l.save(atlas_buf, format="PNG", optimize=True)
    atlas_b64 = base64.b64encode(atlas_buf.getvalue()).decode("ascii")

    # Render authentic 48x48 RGBA provider PNGs (2x supersampled 96->48)
    def render_rgba_icon(svg: str) -> bytes:
        html = f"""<!doctype html><html><head><style>
          *{{margin:0;padding:0}}
          html,body{{width:96px;height:96px;background:transparent;display:flex;align-items:center;justify-content:center;overflow:hidden}}
          svg{{display:block}}
        </style></head><body>{svg}</body></html>"""
        im = chrome_render(html, 96, 96, transparent=True).resize((48, 48), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format="PNG", optimize=True)
        return buf.getvalue()

    # Official OpenCode geometric mark (opencode.ai/brand/files/opencode-logo-transparent-dark.svg)
    opencode_svg = (
        '<svg width="66" height="82" viewBox="0 0 240 300" fill="none">'
        '<path d="M180 240H60V120H180V240Z" fill="#525258"/>'
        '<path d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z" fill="#F2F2F4"/>'
        '</svg>'
    )
    opencode_png = render_rgba_icon(opencode_svg)
    opencode_b64 = base64.b64encode(opencode_png).decode("ascii")

    claude_svg = f'<svg width="84" height="84" viewBox="0 0 248 248" fill="#D97757"><path d="{SVG_CLAUDE_PATH}"/></svg>'
    claude_png = render_rgba_icon(claude_svg)

    codex_svg = f'<svg width="84" height="84" viewBox="0 0 48 48" fill="#FFFFFF"><path d="{SVG_OPENAI_PATH}"/></svg>'
    codex_png = render_rgba_icon(codex_svg)

    # Write shell/src/icons_data.blood
    names_lit = ", ".join(f'"{n}"' for n in ICON_NAMES)
    blood_out = (
        "/// Coverage masks for icons: white on black, one 48 px cell per name, ten to a row.\n"
        "/// Glyphs: Lucide Icons (MIT); Claude, GitHub, OpenAI, OpenCode, Antigravity and 1Password marks belong to their owners.\n"
        "namespace one.shell\n\n"
        f"pub const ICON_CELL: u64 = {cell}\n"
        f"pub const ICON_COLS: u64 = {cols}\n"
        f"pub const ICON_NAMES: [str; {len(ICON_NAMES)}] = [{names_lit}]\n"
        f'pub const ICON_ATLAS: str = "{atlas_b64}"\n'
        f'pub const ANTIGRAVITY_PNG: str = "{anti_b64}"\n'
        f'pub const OPENCODE_PNG: str = "{opencode_b64}"\n'
    )
    ICONS_BLOOD.write_text(blood_out, encoding="utf-8")

    # Write iOS provider PNGs
    (IOS_ASSETS / "one-provider-claude.imageset" / "claude@3x.png").write_bytes(claude_png)
    (IOS_ASSETS / "one-provider-codex.imageset" / "codex@3x.png").write_bytes(codex_png)
    (IOS_ASSETS / "one-provider-opencode.imageset" / "opencode@3x.png").write_bytes(opencode_png)

    # Save debug preview copies in /tmp/icon-verify/
    dbg = Path("/tmp/icon-verify")
    dbg.mkdir(parents=True, exist_ok=True)
    atlas_l.save(dbg / "atlas.png")
    (dbg / "opencode.png").write_bytes(opencode_png)
    (dbg / "codex.png").write_bytes(codex_png)
    (dbg / "claude.png").write_bytes(claude_png)
    print(f"OK: {len(ICON_NAMES)} Lucide/brand cells -> {len(atlas_buf.getvalue())} B atlas, "
          f"opencode={len(opencode_png)} B, codex={len(codex_png)} B, claude={len(claude_png)} B")


if __name__ == "__main__":
    main()
