# Putting a network's edge on Cloudflare

Make an R2 bucket and an S3 API token for it, and write the edge's secrets to `secrets`, a line each:
`BUCKET`, the bucket's S3 address with its name on the end (`https://<account>.r2.cloudflarestorage.com/<bucket>`),
`ACCESS_KEY_ID` and `SECRET_ACCESS_KEY`. The network's address is a name on a zone of that Cloudflare account, which
deploying attaches to the edge, and the first deploy gives the bucket the CORS rules a browser needs to fetch and send files by its links, from that address only. From the repo's root:

    cd core/edge && bun install && bun run deploy https://<the network's address>

Then, on the machine that's to be its first server, make it a user of its own, with no sudo, so a server that's
broken into reads nothing but what's its own (not its admin's keys or sessions), and a range of user IDs for the
containers it runs with rootless Podman:

    sudo useradd --system --create-home --home-dir /var/lib/one --shell /bin/bash one
    sudo usermod --add-subuids 165536-231071 --add-subgids 165536-231071 one
    sudo loginctl enable-linger one
    sudo -iu one
    export XDG_RUNTIME_DIR=/run/user/$(id -u)

As that user, install `one` from the core's latest release, which lists each
kind of machine's builds (`linux-x86_64`, `macos-aarch64`, `windows-x86_64`), give it the network's keys, the same
three lines, in `~/.local/share/app.theone.client/server/env` (from the network's secrets manager), and make it the
network's first server:

    curl -fsSL https://github.com/ptc-au/the-one-app/releases/latest/download/linux-x86_64.json |
      jq -r '."one-cli".link.url' | xargs curl -fsSL | gunzip >~/.local/bin/one && chmod +x ~/.local/bin/one
    one serve on --address https://<the network's address> --owner <name>

It's a server as every other is, run by the system (`one serve run`) and updated by the network, on the core's latest
build, which `tooling/release` keeps there. Its keys let it in: as any server given them does, it puts itself on the
network's list as it first starts, and the network's owners are told. It deploys the core's apps for the network from
git, at its build's commit, and makes `--owner` its first owner, saying in its log where they join: a link they open
to make their passkey. Its device signs in as any does once they have.

Where the network's Cloudflare token may use Containers ("Containers Edit" on the account), the deploy also puts the
network's Cloudflare server there (`server/worker.ts`), which starts when none of its servers is on. Its first start
is given the same keys, as its Worker's secrets, and lists itself the same way.

The Worker is TypeScript, which wrangler builds without checking. `bun run typecheck` checks it; `bun run types`
makes its `worker-configuration.d.ts` again after `wrangler.jsonc` changes.
