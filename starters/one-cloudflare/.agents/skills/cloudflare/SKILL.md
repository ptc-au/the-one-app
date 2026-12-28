---
name: cloudflare
description: Read when someone wants an app or a site on the internet through Cloudflare, a preview of a pull request, or asks why a deploy failed.
---

An app made with `blood-web` can run on Cloudflare Workers instead of the One App's own server.

1. Set the target in its `app.blood`:

   ```blood
   App {
       id: "site"
       name: "Site"
       kind: .BloodWeb
       entry: "apps/site/page.blood"
       worker: "apps/site/server.blood"
       access: .Public
       target: "cloudflare"
   }
   ```

2. Commit and push. A pull request gets a preview address, and what's on the main branch goes live.
3. `status` has the latest versions, each with the commit it's from.

- Anyone who has the address can open the app, and that includes a preview. So don't use this target for an app that only some people may see.
- `.Public` needs an admin of the Group to sign the commit.
- When the token isn't accepted, ask an admin to check `CLOUDFLARE_API_TOKEN` in 1Password. Never ask for the token itself.
