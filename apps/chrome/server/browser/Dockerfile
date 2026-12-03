# A browser of Chrome's service (`Chrome.Browser`): Google Chrome, Xvfb for one a person uses themselves, Microsoft's
# Playwright MCP server, which drives it, and `control.js`, which runs them and is what the service speaks to.
FROM docker.io/library/node:22-bookworm-slim

# Google's own Chrome, as a person installs it, and what runs beside it: Xvfb, socat to join Chrome's network of its own
# to the gate (`control.js`), and fonts for what Chrome's own don't draw (Chinese, Japanese, Korean, emoji, Arabic).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xvfb xauth socat iproute2 procps fonts-noto-cjk fonts-noto-color-emoji \
 && curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
 && apt-get install -y --no-install-recommends /tmp/chrome.deb \
 && curl -fsSLo /usr/share/fonts/truetype/NotoSansArabic-Regular.ttf https://github.com/notofonts/notofonts.github.io/raw/d14cc173a70dc57962ed2d4ad278fc9df83bf9f3/fonts/NotoSansArabic/hinted/ttf/NotoSansArabic-Regular.ttf \
 && echo "bdff3e5659d67e67def05b33f749683b9376ae819d65d3dd62ac4640b3aaef48  /usr/share/fonts/truetype/NotoSansArabic-Regular.ttf" | sha256sum -c \
 && fc-cache -f \
 && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*

WORKDIR /browser
RUN npm install --no-audit --no-fund @playwright/mcp@0.0.85 ipaddr.js@2.2.0
COPY control.js chrome.sh ./
# The session's folder: Chrome's profile, its home and what it saves.
RUN mkdir /data
EXPOSE 8080
CMD ["node", "control.js"]
