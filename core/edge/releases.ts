// Reads the latest core release manifests from GitHub Releases and the network's
// own installer builds so `/relay/update` and `builds` report current client versions.
import { networkApp } from "./network.ts";

export const RELEASES = "https://github.com/ptc-au/the-one-app/releases/latest/download";
export const RELEASE_KEY = "3fd5f3516020dafc3690044ac56dceef578b1f162b72ec4687af2d764192d2f2";

const TARGETS = ["linux-x86_64", "linux-aarch64", "macos-aarch64", "windows-x86_64"] as const;
const OWN: Record<string, string> = { "macos-aarch64": "mac", "windows-x86_64": "windows-program" };

export async function latestBuildsStatus(env: Env) {
  const [lists, own] = await Promise.all([
    Promise.all(
      TARGETS.map(async (target) => {
        try {
          const response = await fetch(`${RELEASES}/${target}.json?${Date.now()}`);
          return [target, response.ok ? ((await response.json()) as Record<string, { build?: string }>) : {}] as const;
        } catch {
          return [target, {} as Record<string, { build?: string }>] as const;
        }
      }),
    ),
    networkApp(env, "software-update", "installers")
      .then((kept) => (kept ? (JSON.parse(kept) as Record<string, { build?: string }>) : {}))
      .catch(() => ({} as Record<string, { build?: string }>)),
  ]);

  const latest: Record<string, string> = {};
  for (const [target, list] of lists) {
    if (list.edge?.build) latest.edge = list.edge.build;
    for (const what of ["one", "one-cli"] as const) {
      const build = list[what]?.build;
      if (!build) continue;
      latest[`${what}/${target}`] = (what === "one" && own[OWN[target]]?.build) || build;
    }
  }

  return {
    network_update_status: "up_to_date" as const,
    build: env.VERSION,
    edge: env.VERSION,
    latest,
  };
}
