# the One App in Chrome

Signs a task in to the site you have open, with the cookies of your own browser.

- **Sign in once** gives the login to one task. Core keeps it in memory and wipes it when the task ends, or after an hour.
- **Save login** keeps it in your part of the vault, sealed with X-Wing.

## Set it up

1. Make this computer a device: `one device`, then approve it.
2. Run `one chrome-install`. It tells Chrome, and Chromium when it's here, about `one chrome-host`.
3. Open `chrome://extensions`, turn on Developer mode, press **Load unpacked** and pick this folder.

The `key` in `manifest.json` gives the extension the same id on every computer: `hncjfalmbefmfndlkagikmnfffmdnnep`. For a build with another id, run `one chrome-install --extension-id ID`.

## How a login travels

`popup.js` → `background.js` → `one chrome-host` → Core

- The extension only talks to `one chrome-host` on this computer. It has no sign-in and never contacts a server.
- Chrome asks before it lets the extension read a site's cookies. Access is only for the site in front and the domains above it, and the extension gives it back after each login.
- The extension leaves out cookies that Chrome wouldn't send to that site. `one chrome-host` checks this again, and refuses the whole login when one of them isn't the site's.
- `one chrome-host` seals the cookies to the vault's key and signs them with this device's key. No cookie is written to disk on this computer.
