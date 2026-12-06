// What a network's image registry at Cloudflare keeps as the deployer prunes it after a deploy, in every interleaving:
// `bun tooling/explore/states.ts core/edge/checks/registry.ts`.
//
// It runs the real rule (`deployer/registry.ts`, `unused`) in the deploy's order (`deployer/deploy.ts`): the deploy pushes
// the images it names to the registry (one it pushed before may be gone, so it's pushed again), makes a version of the
// Worker that names them live, then either its check fails and it rolls back to the version before (no prune), or it
// prunes, which the registry's images the live deployment and the one before it that named other images don't have go.
// Deploys never run at once (`edge-deploys.ts`), and one may stop at any step (`its end of time`). The environment also
// rolls the Worker back to its version before, as an operator does.
// After each step:
// - every image the live deployment names is in the registry (a container starts);
// - after a prune, the images of the deployment before the live one, which one rollback goes to, are there too, and no
//   image no deployment of the two names is (the account's registry holds 50 GB, which runs out at 160 MB a release).
import type { Machine } from "../../../tooling/explore/states.ts";
import { unused } from "../deployer/registry.ts";

type World = {
  /** The digests in the registry. */
  registry: number[];
  /** The images each deployment of the Worker named, the oldest first. */
  history: number[][];
  /** A deploy: the images it names, and how far it is. */
  deploy: { images: number[]; step: "begun" | "pushed" | "live" } | null;
  /** The digests made so far. */
  made: number;
  deploys: number;
  fails: number;
  rollbacks: number;
};

type Setup = { name: string; deploys: number; fails: number; rollbacks: number; breaks?: boolean; keepsLiveOnly?: boolean; prunesBeforeLive?: boolean };

const names = (digests: number[]) => digests.map((digest) => `d${digest}`);
const sorted = (digests: number[]) => [...new Set(digests)].sort((a, b) => a - b);

function machine(setup: Setup): Machine<World> {
  /** The registry after the rule, where `deployments` are the newest first. */
  const pruned = (world: World) => {
    const newest = [...world.history].reverse();
    const gone = new Set(unused(names(world.registry), (setup.keepsLiveOnly ? newest.slice(0, 1) : newest).map(names)));
    return world.registry.filter((digest) => !gone.has(`d${digest}`));
  };
  /** The deployments of the last two distinct sets, as the rule keeps them. */
  const kept = (history: number[][]) => {
    const sets: number[][] = [];
    for (const images of [...history].reverse()) {
      const set = sorted(images);
      if (!sets.some((one) => one.join() === set.join())) sets.push(set);
      if (sets.length === 2) break;
    }
    return sets;
  };

  return {
    name: setup.name,
    breaks: setup.breaks,
    init: [{ registry: [1], history: [[1]], deploy: null, made: 1, deploys: 0, fails: setup.fails, rollbacks: setup.rollbacks }],
    moves(world) {
      const out: [string, World][] = [];
      const live = world.history.at(-1)!;
      const deploy = world.deploy;
      if (!deploy && world.deploys < setup.deploys) {
        const next = world.made + 1;
        // A deploy names a new runtime image, with an app's too that the live one names, or with nothing new where nothing changed.
        const options: [string, number[]][] = [["a new image", [next]], ["a new image and the live one's", [next, ...live]], ["the live images again", live]];
        for (const [what, images] of options) out.push([`a deploy of ${what} begins`, { ...world, made: images.includes(next) ? next : world.made, deploys: world.deploys + 1, deploy: { images: sorted(images), step: "begun" } }]);
      }
      if (deploy) {
        out.push(["the deploy ends at its end of time", { ...world, deploy: null }]);
        if (deploy.step === "begun") out.push(["it pushes its images", { ...world, registry: sorted([...world.registry, ...deploy.images]), deploy: { ...deploy, step: "pushed" } }]);
        if (deploy.step === "pushed") {
          out.push(["its Worker version is live", { ...world, history: [...world.history, deploy.images], deploy: { ...deploy, step: "live" } }]);
          if (setup.prunesBeforeLive) out.push(["it prunes before its version is live", { ...world, registry: pruned(world) }]);
        }
        if (deploy.step === "live") {
          out.push(["it prunes the registry", { ...world, registry: pruned(world), deploy: null }]);
          // Its check fails: it rolls back to the version before, and prunes nothing.
          if (world.fails > 0) out.push(["its check fails and it rolls back", { ...world, fails: world.fails - 1, history: [...world.history, world.history.at(-2)!], deploy: null }]);
        }
      } else if (world.rollbacks > 0 && world.history.length > 1) {
        out.push(["an operator rolls the Worker back", { ...world, rollbacks: world.rollbacks - 1, history: [...world.history, world.history.at(-2)!] }]);
      }
      return out;
    },
    key: (world) => ({ ...world, history: kept(world.history), registry: sorted(world.registry) }),
    always(before, label, after) {
      const live = after.history.at(-1)!;
      const lost = live.filter((digest) => !after.registry.includes(digest));
      if (lost.length) return `after "${label}" the live Worker names ${lost.map((d) => `d${d}`)}, which the registry hasn't`;
      if (label === "it prunes the registry") {
        const [current, previous] = kept(after.history);
        const keeps = new Set([...current, ...(previous ?? [])]);
        const missing = [...keeps].filter((digest) => !after.registry.includes(digest));
        if (missing.length) return `a prune removed d${missing}, which a rollback goes to`;
        const extra = after.registry.filter((digest) => !keeps.has(digest));
        if (extra.length) return `a prune left d${extra}, which no deployment of the two names`;
      }
      return null;
    },
  };
}

export const machines: Machine<World>[] = [
  machine({ name: "two deploys back to back", deploys: 2, fails: 0, rollbacks: 0 }),
  machine({ name: "deploys that stop at any step, and an operator's rollback", deploys: 4, fails: 0, rollbacks: 2 }),
  machine({ name: "a deploy failing its check, deploys after, and rollbacks", deploys: 4, fails: 2, rollbacks: 2 }),
  // Keeping only what's live leaves a rollback with nothing to run.
  machine({ name: "the rule before: only the live deployment's images stay", deploys: 3, fails: 0, rollbacks: 1, keepsLiveOnly: true, breaks: true }),
  // A prune before the version is live takes the images the deploy just pushed.
  machine({ name: "a prune before the deploy's version is live", deploys: 2, fails: 0, rollbacks: 0, prunesBeforeLive: true, breaks: true }),
];
