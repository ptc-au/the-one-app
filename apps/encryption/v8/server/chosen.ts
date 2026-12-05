// Which machines open an encrypted artifact, as its owner last chose them on the sign-in page or a device of theirs
// (`store`): the blob `keys/chosen` of the artifact itself, beside what it encrypts, so a choice is replaced whole or
// not at all, and an older one that stalled can't take off a machine a newer one kept. The runtime reads it as it
// opens the artifact for a call, and hands the network's edge its slot (`apps/encryption/edge/worker.ts`).
import { RefusedError, type Artifact } from "one";

/** A choice as it's kept: the epoch, each machine's slot (the artifact's keys encrypted to it, base64), and the owner's signature of which. */
export interface Chosen {
  readonly epoch: number;
  readonly slots: Readonly<Record<string, string>>;
  readonly signature: string;
  readonly signer: string;
}

/** A choice as a device sends it: over the one at epoch `was`, at `was` or the one after. */
export interface Choice extends Chosen {
  readonly was: number;
}

/** What's chosen of `artifact`, with the etag it was read at, or `null` before any choice. */
export async function chosen(artifact: Artifact): Promise<{ chosen: Chosen; etag: string } | null> {
  const blob = await artifact.get("keys/chosen");
  return blob && { chosen: await blob.json<Chosen>(), etag: blob.etag };
}

/**
 * Keeps `given` over the choice it was made from, and gives the machines that one had. Of two devices that chose from
 * one epoch at once, one keeps theirs, and the other is told. Checked in every interleaving the bucket could take its
 * calls in, `checks/keys.ts`.
 */
export async function keep(artifact: Artifact, given: Choice): Promise<string[]> {
  const { epoch, was, slots, signature, signer } = given;
  const choice = JSON.stringify({ epoch, slots, signature, signer });
  const had = await chosen(artifact);
  const kept =
    had && had.chosen.epoch === was
      ? await artifact.put("keys/chosen", choice, { onlyIf: { etagMatches: had.etag } })
      : !had && was === 0
        ? await artifact.put("keys/chosen", choice, { onlyIf: { etagDoesNotMatch: "*" } })
        : null;
  if (!kept) throw new RefusedError(`Which servers open ${artifact.name} was changed from another device just now. Look, and do this again.`);
  return had ? Object.keys(had.chosen.slots) : [];
}
