// What a network's image registry at Cloudflare keeps after a deploy: only the images a Worker can still run. Pure, so
// `checks/registry.ts` runs it.

/** The digest of an image's reference, `registry.cloudflare.com/<account>/<repository>@<digest>`. */
export const digestOf = (reference: string) => reference.slice(reference.indexOf("@") + 1);

/**
 * The digests in `registry` to delete, given the images each deployment of the Worker names (`deployments`, the newest
 * first): all but those of the live deployment and of the one before it that named other images, which a rollback goes to.
 * Where the live deployment names none, nothing is known of what's in use, so nothing goes.
 */
export function unused(registry: string[], deployments: string[][]): string[] {
  if (!deployments[0]?.length) return [];
  const kept = new Set<string>();
  const sets: string[] = [];
  for (const images of deployments) {
    const set = [...new Set(images)].sort().join(" ");
    if (sets.includes(set)) continue;
    sets.push(set);
    for (const image of images) kept.add(image);
    if (sets.length === 2) break;
  }
  return registry.filter((digest) => !kept.has(digest));
}
