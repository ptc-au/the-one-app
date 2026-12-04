/** The core's release, `builds` on GitHub, as `tooling/release` keeps it: each kind of machine's list of its latest builds. */
export const RELEASES = "https://github.com/ptc-au/the-one-app/releases/download/builds";
/**
 * The public half of the key the platform signs each build it publishes with (`BUILD_SIGNING_KEY` in `tooling/release`,
 * whose `key` it is, as `one` has it in `clients/cli/src/serving.rs`): the edge deploys no build of itself without it.
 */
export const RELEASE_KEY = "3fd5f3516020dafc3690044ac56dceef578b1f162b72ec4687af2d764192d2f2";
