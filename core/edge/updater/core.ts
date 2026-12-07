// Reads the latest core release manifests from GitHub Releases and notifies `NetworkUpdater`.
import { networkApp } from "../network.ts";
import { durable } from "../durable.ts";
import { RELEASES } from "./releases.ts";

const TARGETS = ["linux-x86_64", "linux-aarch64", "macos-aarch64", "windows-x86_64"];
const OWN: Record<string, string> = { "macos-aarch64": "mac", "windows-x86_64": "windows-program" };

type Installers = Record<string, { build: string }>;
interface Listed {
  build: string;
}

const count = (build: string) => Number(build.split("+")[1]?.split(".")[0] ?? 0);

export async function followCore(env: Env): Promise<string | undefined> {
  const [lists, own] = await Promise.all([
    Promise.all(
      TARGETS.map(async (target) => {
        const response = await fetch(`${RELEASES}/${target}.json?${Date.now()}`);
        return [target, response.ok ? ((await response.json()) as Record<string, Listed>) : {}] as const;
      }),
    ),
    installers(env),
  ]);
  const latest: Record<string, string> = {};
  for (const [target, list] of lists) {
    if (list.edge) latest.edge = list.edge.build;
    for (const what of ["one", "one-cli"]) {
      if (!list[what]) continue;
      latest[`${what}/${target}`] = (what === "one" && own[OWN[target]]?.build) || list[what].build;
    }
  }
  const published = Object.values(latest).sort((a, b) => count(b) - count(a))[0];
  if (published) await durable(env.PRESENCE, "network", (presence) => presence.updated({ published, latest }));
  return published;
}

async function installers(env: Env): Promise<Installers> {
  try {
    const kept = await networkApp(env, "software-update", "installers");
    return kept ? (JSON.parse(kept) as Installers) : {};
  } catch (error) {
    console.log(JSON.stringify({ telemetry: { error: `The network's installers couldn't be read: ${error}` } }));
    return {};
  }
}
