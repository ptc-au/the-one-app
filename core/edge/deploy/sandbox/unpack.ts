// Unpacking an app's zip in the build sandbox, apart from `job.ts` (which runs as a script) so a test can load it.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { unzipSync } from "fflate";

/** Something wrong with the app or the repo, which the person is told. */
export class Refusal extends Error {}

/**
 * Unpacks the zip `bytes` as the folder `into`. An entry that would land outside it (`../x`, an absolute path) refuses the
 * whole zip. A symlink entry is written as a plain file holding its target, since the zip library doesn't make links, so
 * nothing written here can point out of `into`.
 */
export function unpack(bytes: Uint8Array, into: string) {
  const root = resolve(into);
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    const target = resolve(root, path);
    const inside = relative(root, target);
    if (isAbsolute(path) || inside === "" || inside.startsWith("..") || isAbsolute(inside)) throw new Refusal(`its zip has "${path}", which is outside the app's folder.`);
    if (path.endsWith("/")) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}
