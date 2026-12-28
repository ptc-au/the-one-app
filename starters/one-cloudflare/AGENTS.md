# Working on the Cloudflare Plugin (`one/cloudflare`)

A deploy target for the One App. It puts apps made with `blood-web`, and previews of pull requests, on Cloudflare Workers.

| File | What it is |
| --- | --- |
| `plugin.blood` | The name of the target, `cloudflare`, and the host that it may reach |
| `targets/cloudflare/worker.blood` | `deploy` and `status` |
| `.env.schema` | Where the API token is. Never put a secret itself in this repo |
| `.agents/skills/cloudflare/SKILL.md` | How an Agent uses it |

- Everything here is in Blood. Read <https://blood-lang.org/llms.txt> before you write any.
- Core builds the app and calls `deploy` with the files. The build also has the small JavaScript module that starts `server.wasm`: it comes with `blood-web`, so it isn't in this repo.
- It uses the Workers API with versions: <https://developers.cloudflare.com/api/resources/workers/subresources/beta/>. That's still a beta, so check it when a deploy starts to fail.
- `ctx.secret` gives a stand-in for the token, and Core puts in the real one. So the code never has it.
- This Plugin has no `home.blood`.
