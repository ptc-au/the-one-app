// A repository of the account's container registry, which `deploy.js` pushes images to, and which pushes an app's image
// from the network's bucket in a process of its own (`push` in `deploy.js`), as it takes longer than a deploy may run:
//
//     REGISTRY_AT=<repository URL> REGISTRY_AUTHORIZATION=<header> CLOUDFLARE_API_TOKEN=<token> bun registry.js <account> <bucket> <key> <tag> <pid file>
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extract } from "tar";

const MANIFESTS = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";

export /** A repository of the account's container registry, by the OCI Distribution API (https://github.com/opencontainers/distribution-spec). */
class Registry {
  constructor(/** @type {string} */ at, /** @type {string} */ authorization) {
    this.at = at;
    this.authorization = authorization;
  }

  /** Asks the registry, saying what went wrong where it refuses. */
  async ask(/** @type {string} */ path, /** @type {RequestInit} */ init = {}) {
    const url = path.startsWith("http") ? path : path.startsWith("/") ? new URL(path, this.at).href : `${this.at}/${path}`;
    const answer = await fetch(url, { ...init, headers: { authorization: this.authorization, ...init.headers } });
    if (!answer.ok && answer.status !== 404) throw new Error(`the registry refused ${init.method ?? "GET"} ${path}: ${answer.status} ${await answer.text()}`);
    return answer;
  }

  /** The digest of the image tagged `tag`, or `null` where there's none. */
  async has(/** @type {string} */ tag) {
    const answer = await this.ask(`manifests/${tag}`, { method: "HEAD", headers: { accept: MANIFESTS } });
    return answer.ok ? answer.headers.get("docker-content-digest") : null;
  }

  /** The repository's tags. */
  async tags() {
    const answer = await this.ask("tags/list");
    return answer.ok ? ((await answer.json()).tags ?? []) : [];
  }

  /** Removes the image tagged `tag`, by its digest, as the registry takes no tag to remove: whether it was there. */
  async remove(/** @type {string} */ tag) {
    const digest = await this.has(tag);
    if (digest) await this.ask(`manifests/${digest}`, { method: "DELETE" });
    return Boolean(digest);
  }

  /** The manifest of `reference`, and of its linux/amd64 image where it's an index of several. */
  async manifest(/** @type {string} */ reference) {
    const manifest = await (await this.ask(`manifests/${reference}`, { headers: { accept: MANIFESTS } })).json();
    if (!manifest.manifests) return manifest;
    const { digest } = manifest.manifests.find((/** @type {any} */ one) => one.platform?.os === "linux" && one.platform?.architecture === "amd64");
    return this.manifest(digest);
  }

  /** Uploads a blob, once. */
  async put(/** @type {Uint8Array} */ blob) {
    const digest = `sha256:${new Bun.CryptoHasher("sha256").update(blob).digest("hex")}`;
    if ((await this.ask(`blobs/${digest}`, { method: "HEAD" })).ok) return digest;
    const started = await this.ask("blobs/uploads/", { method: "POST" });
    const location = new URL(started.headers.get("location") ?? "", this.at);
    location.searchParams.set("digest", digest);
    if (!(await this.ask(location.href, { method: "PUT", body: blob, headers: { "content-type": "application/octet-stream" } })).ok) throw new Error(`the registry lost the upload of ${digest}`);
    return digest;
  }

  /**
   * Tags as `tag` the image in `archive`, an OCI archive as `podman save --format oci-archive` writes one, its layers
   * gzipped where they aren't. Gives its digest.
   */
  async archived(/** @type {string} */ tag, /** @type {Uint8Array} */ archive) {
    const root = mkdtempSync(`${tmpdir()}/app-image-`);
    try {
      await Bun.write(`${root}/image.tar`, archive);
      await extract({ file: `${root}/image.tar`, cwd: root });
      const blob = (/** @type {string} */ digest) => Bun.file(`${root}/blobs/${digest.replace(":", "/")}`).bytes();
      const [{ digest }] = (await Bun.file(`${root}/index.json`).json()).manifests;
      const manifest = JSON.parse(new TextDecoder().decode(await blob(digest)));
      const layers = [];
      for (const layer of manifest.layers) {
        const bytes = await blob(layer.digest);
        const gzipped = layer.mediaType === "application/vnd.oci.image.layer.v1.tar" ? Bun.gzipSync(bytes) : bytes;
        const mediaType = gzipped === bytes ? layer.mediaType : `${layer.mediaType}+gzip`;
        layers.push({ ...layer, mediaType, digest: await this.put(gzipped), size: gzipped.length });
      }
      await this.put(await blob(manifest.config.digest));
      const body = JSON.stringify({ ...manifest, layers });
      const answer = await this.ask(`manifests/${tag}`, { method: "PUT", body, headers: { "content-type": manifest.mediaType ?? "application/vnd.oci.image.manifest.v1+json" } });
      console.log(`Pushed the app's image ${tag} to the account's registry`);
      return answer.headers.get("docker-content-digest") ?? `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** Tags as `tag` the image `base` with `layer` on top. Gives its digest. */
  async layered(/** @type {string} */ base, /** @type {string} */ tag, /** @type {{gzipped: Uint8Array, diffId: string}} */ layer) {
    const manifest = await this.manifest(base);
    const config = await (await this.ask(`blobs/${manifest.config.digest}`)).json();
    const docker = manifest.mediaType === "application/vnd.docker.distribution.manifest.v2+json";
    const added = { mediaType: docker ? "application/vnd.docker.image.rootfs.diff.tar.gzip" : "application/vnd.oci.image.layer.v1.tar+gzip", digest: await this.put(layer.gzipped), size: layer.gzipped.length };
    const configured = new TextEncoder().encode(JSON.stringify({ ...config, rootfs: { ...config.rootfs, diff_ids: [...config.rootfs.diff_ids, layer.diffId] }, history: [...(config.history ?? []), { created: new Date().toISOString(), created_by: "deploy.js: the core's release" }] }));
    const body = JSON.stringify({ ...manifest, config: { ...manifest.config, digest: await this.put(configured), size: configured.length }, layers: [...manifest.layers, added] });
    const answer = await this.ask(`manifests/${tag}`, { method: "PUT", body, headers: { "content-type": manifest.mediaType ?? "application/vnd.oci.image.manifest.v1+json" } });
    return answer.headers.get("docker-content-digest") ?? `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
  }
}

if (import.meta.main) {
  const [account, bucket, key, tag, running] = process.argv.slice(2);
  writeFileSync(running, `${process.pid}`);
  try {
    const answer = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects/${key}`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
    if (!answer.ok) throw new Error(`Cloudflare's R2 API refused ${key}: ${answer.status}`);
    const registry = new Registry(process.env.REGISTRY_AT ?? "", process.env.REGISTRY_AUTHORIZATION ?? "");
    console.log(`${tag}: ${await registry.archived(tag, await answer.bytes())}`);
  } finally {
    rmSync(running, { force: true });
  }
}
