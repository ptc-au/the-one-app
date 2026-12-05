// Git's smart HTTP protocol, as git's own HTTP transport speaks it (gitprotocol-http): each of its requests is one call of
// the tool `git`, which `git-remote-one` makes for it on a person's device.
//
// A fetch is git's own: `git http-backend` answers it from the mirror, protocol v2 included. A push is answered here, since
// what it changes is decided against the bucket and not the mirror: its commands are read, its pack is indexed into the
// mirror by `git index-pack`, and each ref moves only from where the pusher saw it, as report-status says back, with what
// else the push did (the apps it deployed) on side-band-64k's channel 2, which git shows its person as `remote:` lines.
import { RefusedError } from "one";
import { git, ZERO, type Git, type State } from "./mirror.ts";

const CAPS = "report-status delete-refs ofs-delta side-band-64k";
const text = new TextEncoder();
const reading = new TextDecoder();

export const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const pkt = (line: Uint8Array | string) => {
  const bytes = typeof line === "string" ? text.encode(line) : line;
  return concat([text.encode((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
};

export interface Answer {
  readonly type: string;
  readonly body: Uint8Array;
}

/** What `git http-backend` answers for the request at `path` (and query), from the mirror at `folder`. */
export async function uploadPack(
  run: Git,
  folder: string,
  path: string,
  body: Uint8Array | null,
  protocol: string | undefined,
  encoding: string | undefined,
): Promise<Answer> {
  const [route, query = ""] = path.split("?", 2) as [string, string?];
  const slash = folder.lastIndexOf("/");
  const env = {
    GIT_PROJECT_ROOT: folder.slice(0, slash),
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: `/${folder.slice(slash + 1)}/${route}`,
    QUERY_STRING: query,
    REQUEST_METHOD: body ? "POST" : "GET",
    CONTENT_TYPE: body ? "application/x-git-upload-pack-request" : "",
    HTTP_CONTENT_ENCODING: encoding ?? "",
    GIT_PROTOCOL: protocol ?? "",
  };
  const out = await git(run, folder.slice(0, slash), ["http-backend"], { env, input: body ?? new Uint8Array() });
  if (out.exit !== 0) throw new Error(`git http-backend failed: ${out.stderr.trim()}`);
  // The CGI answer: headers, a blank line, then the body.
  let split = -1;
  let gap = 4;
  for (let i = 0; i + 1 < out.stdout.length; i++) {
    if (out.stdout[i] === 13 && out.stdout[i + 1] === 10 && out.stdout[i + 2] === 13 && out.stdout[i + 3] === 10) {
      split = i;
      break;
    }
    if (out.stdout[i] === 10 && out.stdout[i + 1] === 10) {
      split = i;
      gap = 2;
      break;
    }
  }
  if (split < 0) throw new Error("git http-backend answered no headers");
  const head = reading.decode(out.stdout.subarray(0, split));
  const rest = out.stdout.subarray(split + gap);
  const status = /^Status: *(\d+)/im.exec(head)?.[1];
  if (status && status !== "200") throw new Error(`git refused: ${reading.decode(rest).trim()}`);
  return { type: /^Content-Type: *(.*?)\r?$/im.exec(head)?.[1] ?? "text/plain", body: rest };
}

/** What a push is told first: the refs, and what this end of it can do. */
export function advertise(state: State): Answer {
  const refs = Object.entries(state.refs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lines = refs.length === 0 ? [`${ZERO} capabilities^{}\0${CAPS}\n`] : refs.map(([ref, sha], i) => (i === 0 ? `${sha} ${ref}\0${CAPS}\n` : `${sha} ${ref}\n`));
  return {
    type: "application/x-git-receive-pack-advertisement",
    body: concat([pkt("# service=git-receive-pack\n"), text.encode("0000"), ...lines.map(pkt), text.encode("0000")]),
  };
}

export interface Command {
  readonly old: string;
  readonly new: string;
  readonly ref: string;
}

/** A push's request: its commands, the capabilities git asked for with the first, and its pack, which may be empty. */
export function commands(body: Uint8Array): { commands: Command[]; caps: string[]; pack: Uint8Array } {
  const read: Command[] = [];
  let caps: string[] = [];
  let at = 0;
  while (at < body.length) {
    const size = reading.decode(body.subarray(at, at + 4));
    if (size === "0000") return { commands: read, caps, pack: body.subarray(at + 4) };
    const length = Number.parseInt(size, 16) - 4;
    if (!Number.isInteger(length) || length < 0) throw new RefusedError("That isn't a push git made.");
    let line = reading.decode(body.subarray(at + 4, at + 4 + length));
    at += 4 + length;
    // A push from a shallow clone starts with the commits it's cut at. A command's old value is a hash, never this word.
    if (line.startsWith("shallow ")) continue;
    line = line.replace(/\n$/, "");
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      caps = line.slice(nul + 1).split(" ").filter(Boolean);
      line = line.slice(0, nul);
    }
    const [old, next, ref] = [line.slice(0, 40), line.slice(41, 81), line.slice(82)];
    read.push({ old: old!, new: next!, ref });
  }
  return { commands: read, caps, pack: new Uint8Array() };
}

export type Result = "ok" | { readonly no: string };

/** What a push is told back: each ref ok or not, and, where git asked for side-band-64k (`caps`), each line of `said` for its person. */
export function report(results: readonly (readonly [string, Result])[], caps: readonly string[] = [], said: readonly string[] = []): Answer {
  const lines = results.map(([ref, result]) => pkt(result === "ok" ? `ok ${ref}\n` : `ng ${ref} ${result.no}\n`));
  const status = concat([pkt("unpack ok\n"), ...lines, text.encode("0000")]);
  const type = "application/x-git-receive-pack-result";
  if (!caps.includes("side-band-64k")) return { type, body: status };
  return {
    type,
    body: concat([...said.map((line) => pkt(concat([Uint8Array.of(2), text.encode(line), text.encode("\n")]))), pkt(concat([Uint8Array.of(1), status])), text.encode("0000")]),
  };
}
