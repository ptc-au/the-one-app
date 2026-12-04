---
name: chrome
description: Read before opening, reading or acting on a web page in a browser of your own, to open a page, read it, click, fill in a form or run JavaScript.
metadata:
  title: "Chrome"
  subtitle: "A browser for your AI"
  about: "Gives your AI a Chrome of its own on your machine, signed in to nothing, to open pages, click and fill in forms. You can watch it as it goes."
  category: Agent tools
---

Chrome is a Google Chrome of your own, on the user's machine, signed in to nothing, that its person can watch. It runs
hidden on their own computer where the One App is open, else in a container of its own on a network server (or the
network's Cloudflare fallback), headless (nothing is drawn on anyone's screen or takes focus), with no network of its own:
its web is a gate that refuses the machine it's on, the networks that machine is on and this network's own address, and
allows the public internet. Use it for anything that's a web page. For anything that isn't (a desktop app, a phone), or a site that
blocks automated browsers, use Computer Use instead. To only fetch a page's HTML or an API, an HTTP request is
cheaper still.

- `open` starts a browser under a `session` name of your choosing, with what it's for (`description`) and a `url`
  to go to. Every other tool takes that `session`. Opening one that's open already carries on with it.
- Act from `snapshot`: the page as its accessibility tree, in YAML, where each element has a ref like `e12`. Pass
  the ref as `target` to `click`, `type`, `fill_form`, `select_option`, `hover` and `evaluate`. Refs are of the
  snapshot they came from: after the page changes, take a new one. An action answers with the page's URL and
  title; its `[Snapshot](.playwright-mcp/...)` line is a file on the browser's machine, so call `snapshot`
  to see what changed.
- `wait_for` waits for text to appear or go; `press_key`, `navigate_back`, `tabs` and `handle_dialog` do what they
  say. `evaluate` runs JavaScript in the page and gives what it returns: the cheapest way to pull out data.
- A secret a site shows you (an OAuth client's secret, an API key) or downloads (a key file) goes into your person's
  Vault with `vault_save_from_browser` and the session, the moment it shows: never `evaluate` it, read it or
  screenshot it. `snapshot` shows what password fields hold, and what was saved, as ••••••, and every tool that
  answers with the page's text does the same for anything shaped like a token or key (a GitHub, Stripe or Google
  client secret, in a name, a value or text). That's Gitleaks' rules, so a secret of a shape they don't know shows
  as it is: save every one the moment it appears, however its snapshot looks, and never screenshot one, which shows
  all of it. Chrome saves a download by its name, which `vault_save_from_browser` takes.
- `take_screenshot` is for what only a picture shows. A snapshot costs far less: a few KB for a simple page, though
  a long article's can be 200 KB, so give `snapshot` a `target` or `depth`, or `evaluate` for the text you need.
- `close` closes it and removes its profile folder. `list` shows yours.
- A running browser is a screen in Computer Use, called `chrome-<session>`: its person watches it there, and
  Computer Use's tools act on it by pixels, for what only a picture shows: it's the page alone, not Chrome's own address bar and
  tabs. Its screen is 1280×800 until a person's view
  resizes it to fit, and a screenshot says its size.
- `headed` is for an app whose person uses the browser themselves, as Chrome Profiles' update does: Chrome's own
  window, with its toolbar, tabs and extensions, on a screen of its own, which its live view shows whole. Leave it off for your own work.

The first browser on a server loads Chrome's image (about 1.2 GB) from the network's bucket, which takes a minute or two;
after that `open` takes a few seconds. A browser nobody has called or watched for 90 seconds
is frozen, keeping its pages, and the next call or live view thaws it. It draws Chinese, Japanese, Korean, Arabic and
colour emoji with Noto's fonts. Each browser may hold up to 4 GB of the
machine's memory while it runs, so close it when you're done. One left unused stops after two hours, and `open` with
its session starts it again from its profile, which is kept encrypted with its person's key (the skill
`encryption`), so a server's browser opens only where a server holds that key, and `open` says so where none does. A browser is whoever opened it's: nobody else sees or uses it but the
network's owner.
