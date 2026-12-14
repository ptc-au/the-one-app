---
name: chrome
description: Read before opening, reading or acting on a web page in a browser of your own, to open a page, read it, click, fill in a form or run JavaScript, before using a website as your person, signed in as them (their Personal or Work profile), or when a site in a Chrome browser asks you to sign in.
metadata:
  title: "Chrome"
  subtitle: "A browser for your AI"
  about: "Gives your AI a Chrome of its own on your machine, to open pages, click and fill in forms, and Chrome profiles of yours, like Personal and Work, signed in as you. You can watch it as it goes."
  category: Agent tools
---

Chrome is a Google Chrome of your own, on the user's machine, signed in to nothing, that its person can watch. It runs
hidden on their own computer where the One App is open, else in a container of its own on a network server (or the
network's Cloudflare server), headless (nothing is drawn on anyone's screen or takes focus), with no network of its own:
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
- `headed` is Chrome's own window, with its toolbar, tabs and extensions, on a screen of its own, which its live view
  shows whole, for your person to watch or use beside you. It's yours, though, driven as any browser is: sites can tell
  an agent controls this window, and some, banks especially, refuse a sign-in in it. For a sign-in your person does
  themselves, `update_profile` opens their own window instead. Leave it off for your own work.

The first browser on a server loads Chrome's image (about 1.2 GB) from the network's bucket, which takes a minute or two;
after that `open` takes a few seconds. A browser nobody has called or watched for 90 seconds
is frozen, keeping its pages, and the next call or live view thaws it. It draws Chinese, Japanese, Korean, Arabic and
colour emoji with Noto's fonts. Each browser may hold up to 4 GB of the
machine's memory while it runs, so close it when you're done. One left unused stops after two hours, and `open` with
its session starts it again from its profile, which is kept encrypted with its person's key (the skill
`encryption`), so a server's browser opens only where a server holds that key, and `open` says so where none does. A browser is whoever opened it's: nobody else sees or uses it but the
network's owner.

## Profiles

A profile, like Personal or Work, is a whole Chrome profile of your person's: what their browser is signed in to,
its settings and extensions, kept encrypted in their own Vault. `open` with a `profile` starts a Chrome browser on a
copy of it, already signed in as them; then use the other tools with its session, as with any browser.

- `profiles` shows them: each one's name, when it was last saved, and whether your person is updating it. Never
  what's in one, its history or what's signed in: nobody reads that back, you included.
- `open` takes the `profile`, a `session` and what it's for. Once you're done, `save_profile` with the `profile` and
  its `session` saves the browser back to the profile (sites renew their sign-ins as they're used) and closes your tab;
  `discard_profile` closes your tab without saving. A browser still on its computer whose profile was lost, as one
  whose save was cut off, goes back on the profile when it's opened with it, so what its folder holds is saved. Say
  `save: false` for a throwaway, where nothing you do should stay, and `close` closes it. A profile's browser is
  shared: opening another session on a profile joins the browser that has it, with a tab of its own, so your snapshot,
  click and the rest act on that tab and nobody else's page is touched. The browser closes when its last user is done,
  and the profile is saved once, by whoever is last. Sites
  renew a sign-in as it's used, and the renewed one is the only one that keeps working, so a browser's sign-ins are
  kept every 5 minutes, and the next browser on the profile starts from them, whether the last one was saved,
  discarded or lost when its computer restarted. The rest of the profile (history, extensions) is kept only by
  `save_profile`.
- When your person updates the profile, they get their own Chrome window on it: a plain Chrome on the profile, with no
  DevTools at all, so a site can't tell it from one they opened themselves, and which you never drive. It's theirs until
  they save or close it: `open` on that profile while it's open says so, and nothing of yours joins it. While an agent's
  browser is on the profile, `update_profile` refuses, naming its session and what it's for: wait for it, or pass
  `take_over: true` to close it. Their window then starts where its folder was, so what it held is there; that agent's
  next call on the profile says it's their person's, and once they're done it can `open` the profile again.
- Signing in is your person's. Never ask for, read out or type their password, a code or a passkey, even if they
  offer. When a site wants them signed in, `update_profile` opens their own window on the profile for them (with a `url`,
  at that site's sign-in page), and you tell them: sign in to it on their computer, or open Settings › Vault on any of
  their devices and tap the profile under Chrome Profiles; then tap Save.
  `notifications_send`, saying so, reaches their devices. It's saved by itself after 15 minutes. Don't use that
  browser while they do; once it's saved, `open` the profile again.
- `save_profile` and `discard_profile` always name a `session`. They finish your person's update only when they ask, with
  its session from `profiles`: with and without saving. A save that
  fails keeps the browser as it is, and saving again tries again; one cut off by the app or the computer restarting is
  finished by saving again, or by itself within 10 minutes, from the folder its browser left. A profile isn't opened
  again while a browser on it still has its folder and a save that didn't land: save or discard that one first.
- `create_profile`, `rename_profile` and `remove_profile` are for when your person asks. Removing one deletes it: it's
  in Recently Deleted for 30 days, where it can be restored with everything signed in on it, then gone.

A profile is its person's alone: nobody else lists or opens it, the network's owner included. A site that signs out
after a while needs signing in to again.
