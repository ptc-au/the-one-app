# Deploying a network's edge on Cloudflare

Create an R2 bucket and an S3 API token for it, and write the edge's secrets to `secrets`, one per line:
`BUCKET` (`https://<account>.r2.cloudflarestorage.com/<bucket>`), `ACCESS_KEY_ID`, and `SECRET_ACCESS_KEY`.
The network's address must be on a zone in that Cloudflare account. From the repo root:

    cd core/edge && bun install && bun run deploy https://<the network's address>

The Worker is TypeScript, which Wrangler bundles without typechecking. Run `bun run typecheck` to check types,
and `bun run types` to regenerate `worker-configuration.d.ts` after editing `wrangler.jsonc`.
