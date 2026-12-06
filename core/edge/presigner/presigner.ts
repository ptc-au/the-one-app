// The presigner: the only holder of the bucket's credentials. A server asks it to sign one request to the bucket, and
// it does if that server is on the list of whoever the blob belongs to. A read or a list it sends to the bucket
// itself, and answers with what the bucket answered: one trip for the server rather than two, to the presigner and
// then to the bucket, and no signed request to keep for later. A write or a replace it sends itself too, from
// protocol 7 (`write`), with the same conditions. It never signs a write without a condition
// (only if absent, or only if unchanged), so nothing in a network overwrites a blob blind: the condition is a
// signed header, which the bucket refuses to go without. It also says who the network's own servers and clients
// are, for the rest of the edge (`servers`, `admits`), an app's part (`Network`) and a client, and keeps the blobs an
// app's part writes for its app's servers (`Own`). It keeps no blob itself, only the lists of servers it has read
// lately, and runs no app code. An app's part is given only `Network` or `Own`: nothing but an ask signed by a
// server's key reaches the rest.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { durable } from "../durable.ts";
import { forward, notify } from "../origin.ts";
import { presence } from "../relay/common.ts";
import { AwsClient } from "aws4fetch";
import { verifiedKey, unsigned, isKey, signedBy, hex, NETWORK } from "../ask.ts";

/** A W3C `traceparent`: its trace and span. */
const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
import { problem } from "../status.ts";

/** How long a signed request works for, in seconds. */
const SIGNED_FOR = 60;
/**
 * How long a list of servers read from the bucket is believed, in milliseconds, at most: a list is changed by a write
 * the presigner signs, which says so (`Changes`), and this is only for one that a write it didn't sign changed.
 */
const KEPT = 30_000;
/** How long, in milliseconds, what's signed may still land: the time it's signed for, and a few seconds for clocks. */
const LANDS = (SIGNED_FOR + 5) * 1000;
/**
 * An entry of a database's log (`Database.Log`), its number after the log's prefix. The server holding a database's
 * lease reads its next one every two seconds while it's in use, which is almost always absent (`Database.Lease`), so
 * whether it is, is kept (`Changes`).
 */
const LOG = /\/log\/\d{16}$/;
/** How long, in milliseconds, a blob known to be absent is still kept as that after it was last asked for. */
const FORGOTTEN = 10 * 60_000;
/**
 * The network's list of servers, `network/servers`: the only one. Whoever writes it asks the presigner to sign the
 * write (`sign`), which is how the presigner hears that it's changing.
 */
const LIST = /^network\/servers$/;
/**
 * A server's own blobs are under its key. It reaches them, and the network's other servers read them: that's how
 * they learn where it is.
 */
const SERVER = /^servers\/([0-9a-f]{64})\//;
/**
 * Whom a server chose to act for, which its owner adds to: as much a change to who acts
 * for whom as a list's, so a write of it is held back from belief as one of a list is (`Changes`).
 */
const MEMBERS = /^servers\/[0-9a-f]{64}\/members$/;
/**
 * What every server of the network reads, whoever's it is: an app's code, which is open to everyone in the
 * network, which servers act for whom, who the network's first owner is, and what each owner has deployed. That's how a server runs an app someone else deployed, finds the server to pass a call on to,
 * knows who may do anything where no app decides who may, updates, lists every app there is, lists every server,
 * `servers/`.
 */
const OPEN = /^(?:(?:(?:users|groups)\/[^/]+\/|network\/)apps\/.*|network\/(?:servers|owner)|network\/deployed\/.*|servers\/)$/;
/**
 * An app's icon, kept by its SHA-256 the first time a server gives its address: what an app's
 * code says, which every server reads already. Any of the network's servers writes one, which lands only once, and
 * reads them all, a person's own as much as the network's, since each gives the icons of the apps it runs. It's kept
 * under `cache/`, with what else the servers make again when it's missing.
 */
const ICON = /^cache\/icons\/[0-9a-f]{64}$/;
/**
 * A key is parts joined by `/`, none empty or starting with a dot: a `..` would leave the prefix that says whose
 * it is. What's listed is the start of a key, so its last part can be empty.
 */
const isBlob = (key: unknown, start = false): key is string =>
  typeof key === "string" &&
  key.split("/").every((part, at, parts) => /^[^.]/.test(part) || (start && part === "" && at === parts.length - 1));

/** What a token says: a server's names a list it's on, and a device's is signed by a server for a while. */
interface Token {
  list?: string
  by?: string
  until?: number
  signature?: string
}

/** What a token says, or nothing if it isn't one. */
function claims(token: string): Token {
  try {
    return JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/"))) ?? {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    // A write's body is the blob, which isn't text: what's signed is its ask, which comes in a header, `one-ask`.
    const writing = pathname === "/presigner/write" && request.method === "PUT";
    const body = writing ? (request.headers.get("one-ask") ?? "") : await request.text();
    const by = await verifiedKey(request, body);
    if (!by) return unsigned(request);
    const token = request.headers.get("one-token");
    if (pathname === "/presigner/sign" && request.method === "POST") return sign(env, by, token, body);
    if (pathname === "/presigner/read" && request.method === "POST") return read(env, by, token, body);
    if (writing) return write(env, by, token, body, request);
    if (pathname === "/presigner/servers" && request.method === "GET") {
      const lists = reader(env);
      if (!(await admits(lists, by, token))) return problem(403, "This network doesn't know you");
      // Only the network's own servers run apps, so a client reaches those, in one hop.
      return Response.json({ servers: await servers(lists) });
    }
    return problem(404, "The presigner signs at /presigner/sign, reads at /presigner/read, writes at /presigner/write and lists servers at /presigner/servers");
  },
} satisfies ExportedHandler<Env>;

/** What an internal piece of the edge (`vault`, `encryption`) asks of the network: the same operations `Network` exposes to app parts. */
export function networkOf(env: Env) {
  return {
    servers: () => servers(reader(env)),
    forward: (message: string) => forwardTraced(env, message),
    verifiedKey: (url: string, headers: HeadersInit, body: string) => verifiedKey(new Request(url, { headers }), body),
    unsigned: (url: string, headers: HeadersInit) => Promise.resolve(unsigned(new Request(url, { headers }))),
  };
}

async function forwardTraced(env: Env, message: string) {
  const start = Date.now();
  const call = JSON.parse(message);
  const parent: string | undefined = call.params?._meta?.traceparent;
  const traceparent = `00-${TRACE.exec(parent ?? "")?.[1] ?? hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  try {
    const forwarded = await forward(env, JSON.stringify({ ...call, params: { ...call.params, _meta: { ...call.params?._meta, traceparent } } }));
    return "answer" in forwarded ? forwarded : null;
  } finally {
    console.log(JSON.stringify({ telemetry: { traceparent, parent, start, end: Date.now() } }));
  }
}

/** The network's servers, for an app's part: who they are, a call passed to one, what's told them, and who's here. */
export class Network extends WorkerEntrypoint<Env> {
  /** The keys of the network's servers. */
  servers(): Promise<string[]> {
    return servers(reader(this.env));
  }

  /** Whether `key` is one of the network's own, by the token it shows: `null`, or `{until}` for a token that ends. */
  admits(key: string, token: string | null): Promise<Admitted | null> {
    return admits(reader(this.env), key, token);
  }

  /**
   * Puts the server whose key is `key` on the network's list, which Sign-In asks for an owner of the network whose
   * device signed it (`add_server`). A server alone can't change the list: being on it is being given its people's
   * keys (`encryption`), so a hacked server that could would have them handed to one of its own.
   */
  async addServer(key: string): Promise<void> {
    if (!isKey(key)) throw new Error("That isn't a server's key.");
    const at = blob(this.env, `${NETWORK}servers`);
    for (;;) {
      const got = await bucket(this.env).fetch(at);
      if (!got.ok && got.status !== 404) throw new Error(`The bucket answered ${got.status} for ${NETWORK}servers`);
      const was: string[] | null = got.ok ? await got.json() : null;
      if (was?.includes(key)) return;
      // Said before it's written, as a server's write of it is (`write`).
      await changes(this.env, (lists) => lists.hold(was === null ? "absent" : "any"));
      const condition: Record<string, string> = was === null ? { "if-none-match": "*" } : { "if-match": got.headers.get("etag")! };
      const wrote = await bucket(this.env).fetch(at, { method: "PUT", body: JSON.stringify([...(was ?? []), key]), headers: condition });
      if (wrote.ok) return;
      if (wrote.status !== 412) throw new Error(`The bucket answered ${wrote.status} for ${NETWORK}servers`);
    }
  }

  /**
   * Passes a call to one of the network's servers and gives its answer, or `null` where none answered. It's a span of
   * its own, under the part's, which the server's is under in turn (W3C's Trace Context), from here to the answer: the
   * call lives on past it while its connections close, which isn't the call's.
   */
  forward(message: string) {
    return forwardTraced(this.env, message);
  }

  /** Tells the network's servers `message`, a JSON-RPC notification (`origin.ts`). */
  notify(message: string): Promise<void> {
    return notify(this.env, message);
  }

  /** Whether each of `keys`, servers' and devices', is here (`Presence`), or `null` for one never seen. */
  presence(keys: string[]) {
    return presence(this.env, keys);
  }

  /** Where the bucket is, as R2 says (`oc`, `apac`, `wnam`, ...), or `null` where it's up to R2. */
  async location(): Promise<string | null> {
    const got = await bucket(this.env).fetch(`${this.env.BUCKET}?location`);
    return (got.ok && /<LocationConstraint[^>]*>([^<]+)</.exec(await got.text())?.[1]) || null;
  }

  /** The key that signed what was asked at `url` with `body`, by the `one-` headers it came with, or null. */
  verifiedKey(url: string, headers: HeadersInit, body: string): Promise<string | null> {
    return verifiedKey(new Request(url, { headers }), body);
  }

  /**
   * The answer to what was asked at `url` with `headers` whose signature `verifiedKey` refused, as the edge gives it
   * (`unsigned`), by which a server whose clock is off corrects it (`core/runtime/src/bindings/edge.rs`).
   */
  unsigned(url: string, headers: HeadersInit): Response {
    return unsigned(new Request(url, { headers }));
  }
}

/**
 * An app's edge function keeps blobs in its app's own artifact for the network, which is where its
 * app's servers read them, and reaches nothing else in the bucket. Which app is said by the binding it was
 * given (`props`), which only whoever deploys the edge sets.
 */
export class Own extends WorkerEntrypoint<Env, { app: string }> {
  /** Writes the blob `name`, only if there's none. Gives whether it wrote it. */
  async write(name: string, data: BodyInit): Promise<boolean> {
    await this.writing(name);
    const wrote = await bucket(this.env).fetch(this.blob(name), { method: "PUT", body: data, headers: { "if-none-match": "*" } });
    if (!wrote.ok && wrote.status !== 412) throw new Error(`The bucket answered ${wrote.status} for ${name}`);
    return wrote.ok;
  }

  /**
   * Changes the blob `name` in one step, and gives what it wrote: `change` is
   * given what's there, or null for nothing, and gives what's to be there. If someone else wrote it meanwhile,
   * `change` is given theirs and asked again, so neither change is lost: the bucket writes only on a condition, its
   * ETag or nothing there.
   */
  async update(name: string, change: (was: string | null) => string | Promise<string>): Promise<string> {
    const at = this.blob(name);
    await this.writing(name);
    for (;;) {
      const got = await bucket(this.env).fetch(at);
      if (!got.ok && got.status !== 404) throw new Error(`The bucket answered ${got.status} for ${name}`);
      const was = got.ok ? await got.text() : null;
      const now = await change(was);
      if (now === was) return now;
      const condition: Record<string, string> = was === null ? { "if-none-match": "*" } : { "if-match": got.headers.get("etag")! };
      const wrote = await bucket(this.env).fetch(at, { method: "PUT", body: now, headers: condition });
      if (wrote.ok) return now;
      if (wrote.status !== 412 && wrote.status !== 404) throw new Error(`The bucket answered ${wrote.status} for ${name}`);
    }
  }

  /** Removes the blob `name`. */
  async remove(name: string): Promise<void> {
    const removed = await bucket(this.env).fetch(this.blob(name), { method: "DELETE" });
    if (!removed.ok && removed.status !== 404) throw new Error(`The bucket answered ${removed.status} for ${name}`);
  }

  blob(name: string) {
    if (!isBlob(name)) throw new Error("That isn't a blob's name");
    return blob(this.env, `${NETWORK}own/${this.ctx.props.app}/${name}`);
  }

  /** Tells `Changes` of a write of a log's entry before it's made, as `sign` does. */
  async writing(name: string) {
    const key = `${NETWORK}own/${this.ctx.props.app}/${name}`;
    if (LOG.test(key)) await changes(this.env, (lists) => lists.writing(key));
  }
}

const OPERATIONS = ["read", "write", "replace", "list", "remove"] as const;

/** A write's name (`Ask.id`): letters, digits, - and _, as S3 keeps in a header. */
const WRITE = /^[A-Za-z0-9_-]{8,64}$/;

/** What a server asks of the bucket: one operation, on a blob's key, or for a list the start of the keys it lists. */
interface Ask {
  operation: (typeof OPERATIONS)[number]
  key: string
  /** A replace's: the tag of the blob it replaces. */
  tag?: unknown
  /** A list's: where the keys it lists start, as the bucket said with the ones before. */
  after?: string
  /** A list's first page: the key it lists after, as S3's `start-after` (a page after that is asked for by `after`). */
  start_after?: string
  /** A list's: whether it lists the folders just under its start, `<start><name>/`, rather than every key. */
  folders?: boolean
  /** A read's: the file name a browser saves it by, which the link's response says (`response-content-disposition`). */
  filename?: string
  /**
   * A write's or a replace's: what the server calls this one write, kept with the blob (`x-amz-meta-one-write`) and
   * said with it when it's read (`one-write`), so a server whose write was refused after an earlier send of it may
   * have landed can tell its own from another's with the same bytes.
   */
  id?: string
}

/**
 * The ask in `body`, or null if it isn't one: `{read: key}`, `{write: key}` (only if absent), `{replace: key, tag}`
 * (only if unchanged), `{list: prefix, after?, start_after?, folders?}` or `{remove: key}`. It names one operation, so that what's checked
 * is what's signed.
 */
function parse(body: string): Ask | null {
  let ask;
  try {
    ask = JSON.parse(body);
  } catch {
    return null;
  }
  const named = OPERATIONS.filter((operation) => ask?.[operation] !== undefined);
  if (named.length !== 1) return null;
  const [operation] = named;
  const key = ask[operation];
  // A replace names the version it replaces: `*`, any version, would be a write that overwrites blind.
  if (operation === "replace" && !(typeof ask.tag === "string" && ask.tag !== "" && ask.tag.trim() !== "*")) return null;
  const filename = operation === "read" && typeof ask.filename === "string" && ask.filename !== "" ? ask.filename : undefined;
  const id = (operation === "write" || operation === "replace") && typeof ask.id === "string" && WRITE.test(ask.id) ? ask.id : undefined;
  return isBlob(key, operation === "list") ? { operation, key, tag: ask.tag, after: ask.after, start_after: typeof ask.start_after === "string" ? ask.start_after : undefined, folders: ask.folders === true, filename, id } : null;
}

/**
 * Signs one request to the bucket for the server `by`, which shows `token`, if it may send it. Answers what to send:
 * its method, URL and headers.
 */
async function sign(env: Env, by: string, token: string | null, body: string) {
  const ask = parse(body);
  if (!ask) return problem(400, "An ask is JSON that names one blob's key, to read, write, replace, list or remove");
  // What a signed request writes isn't seen here, so the network's list is changed only through `write`, which sees it.
  if (LIST.test(ask.key) && ask.operation !== "read" && ask.operation !== "list") return problem(403, `${NETWORK}servers is changed only by what /presigner/write sees`);
  const refused = await allowed(env, by, token, ask);
  if (refused) return problem(403, refused);
  // Said before it's signed, so no list read from now on is believed until what's signed has had its time to land.
  if (LIST.test(ask.key)) await changes(env, (lists) => lists.hold(ask.operation === "write" ? "absent" : "any"));
  if (MEMBERS.test(ask.key)) await changes(env, (lists) => lists.hold("any"));
  if (LOG.test(ask.key)) await changes(env, (lists) => lists.writing(ask.key));
  const { method, url, headers } = request(env, ask);
  url.searchParams.set("X-Amz-Expires", String(SIGNED_FOR));
  const signed = await bucket(env).sign(url, { method, headers, aws: { signQuery: true } });
  return Response.json({ method, url: signed.url, headers });
}

/**
 * Sends a write or a replace to the bucket for the server `by`, which shows `token`, if it may send it: the blob is the
 * request's body, and its ask, `{write: key, id}` or `{replace: key, tag, id}`, is in `ask` (base64url of JSON, the
 * header `one-ask`). Answers with what the bucket answered, so the server's write is one trip rather than two, with
 * the conditions it's signed with (`request`) and the same checks (`allowed`), and `Changes` told first as `sign` does.
 * The blob passes through as a stream of the request's length, which the bucket takes unsigned, as it does a presigned write.
 */
async function write(env: Env, by: string, token: string | null, ask: string, sent: Request) {
  let asked: Ask | null = null;
  try {
    const bytes = Uint8Array.from(atob(ask.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    asked = parse(new TextDecoder().decode(bytes));
  } catch {}
  const length = sent.headers.get("content-length");
  if (!asked || (asked.operation !== "write" && asked.operation !== "replace") || !sent.body || length === null) {
    return problem(400, "An ask to write is JSON, in base64url in `one-ask`, that names one blob's key to write or replace, and the blob is the body, with its length");
  }
  const refused = await allowed(env, by, token, asked);
  if (refused) return problem(403, refused);
  if (LIST.test(asked.key)) return listed(env, by, asked, await sent.text());
  // Said before it's sent, so no list read from now on is believed until what's sent has had its time to land.
  if (LIST.test(asked.key)) await changes(env, (lists) => lists.hold(asked.operation === "write" ? "absent" : "any"));
  if (MEMBERS.test(asked.key)) await changes(env, (lists) => lists.hold("any"));
  if (LOG.test(asked.key)) await changes(env, (lists) => lists.writing(asked.key));
  const { method, url, headers } = request(env, asked);
  headers["content-length"] = length;
  headers["x-amz-content-sha256"] = "UNSIGNED-PAYLOAD";
  const upload = new FixedLengthStream(Number(length));
  // The bucket may answer before it has read the blob, a write it won't take (412) among them, and cancels what it
  // didn't read, which is what rejects this. Waiting for it is what keeps the request's body from being read after the
  // response is sent, which Workers throws for, 37 times in a day (the personal network's edge, 3 Dec).
  const sending = sent.body.pipeTo(upload.writable).catch(() => {});
  const got = await bucket(env).fetch(url, { method, headers, body: upload.readable });
  await sending;
  // As a read says it: what the presigner says itself is JSON, so what the bucket answers isn't, whatever its type.
  return new Response(got.body, { status: got.status, headers: { "content-type": "application/octet-stream" } });
}

/**
 * Writes the network's list of servers for the server `by`, as `list`, where it only takes servers off it: a server
 * alone never puts one on it (`Network.addServer`), so a hacked one can't put one of its own there and be handed its
 * people's keys. The list's first write, where there's none, is of the server that makes the network.
 */
async function listed(env: Env, by: string, asked: Ask, list: string) {
  let keys: unknown;
  try {
    keys = JSON.parse(list);
  } catch {}
  if (!Array.isArray(keys) || !keys.every(isKey)) return problem(400, `${NETWORK}servers is a JSON list of servers' keys`);
  const at = blob(env, asked.key);
  const got = await bucket(env).fetch(at);
  if (!got.ok && got.status !== 404) return problem(502, `The bucket answered ${got.status} for ${asked.key}`);
  // What's compared is what's replaced: a write lands only on the version read here, as the bucket would refuse it.
  if (got.ok ? got.headers.get("etag") !== asked.tag : asked.operation !== "write") return new Response(null, { status: 412, headers: { "content-type": "application/octet-stream" } });
  const was: string[] = got.ok ? await got.json() : [by];
  const added = keys.filter((key) => !was.includes(key));
  if (added.length) return problem(403, `Only an owner of the network puts a server on its list, with add_server: ${added.map((key) => `${key.slice(0, 8)}…`).join(", ")} isn't on it`);
  await changes(env, (lists) => lists.hold(asked.operation === "write" ? "absent" : "any"));
  const { method, url, headers } = request(env, asked);
  const wrote = await bucket(env).fetch(url, { method, headers, body: list });
  return new Response(wrote.body, { status: wrote.status, headers: { "content-type": "application/octet-stream" } });
}

/**
 * Sends a read or a list to the bucket for the server `by`, which shows `token`, if it may send it. Answers with
 * what the bucket answered: its status, the blob's tag, and the blob or the list. The bucket is asked while the
 * lists of servers are, so this takes as long as the slower of the two, and an answer the server may not have is
 * dropped unread: a refusal comes as soon as the lists say so, however large or absent the blob.
 */
async function read(env: Env, by: string, token: string | null, body: string) {
  const ask = parse(body);
  if (!ask || (ask.operation !== "read" && ask.operation !== "list")) {
    return problem(400, "An ask to read is JSON that names one blob's key to read, or the start of the keys to list");
  }
  const { method, url, headers } = request(env, ask);
  const stop = new AbortController();
  const fetched = () => {
    const response = bucket(env).fetch(url, { method, headers, signal: stop.signal });
    // One dropped for a server that may not have it isn't an error; awaited below, one that failed still throws.
    response.catch(() => {});
    return response;
  };
  // A log's entry is asked about with the lists, and read from the bucket only where it may be there.
  const logged = ask.operation === "read" && LOG.test(ask.key);
  const lists = reader(env, logged ? ask.key : undefined);
  const permitted = allowed(env, by, token, ask, lists);
  const asked = logged ? await lists.asked! : undefined;
  const response = asked?.absent ? undefined : fetched();
  const refused = await permitted;
  if (refused) {
    stop.abort();
    return problem(403, refused);
  }
  if (!response) return new Response(null, { status: 404, headers: { "content-type": "application/octet-stream" } });
  const got = await response;
  if (asked && got.status === 404) await changes(env, (lists) => lists.absent(ask.key));
  const tag = got.headers.get("etag");
  const write = got.headers.get("x-amz-meta-one-write");
  // Only what the presigner says itself is JSON, so a server tells it from the bucket's answer by its type. A blob's
  // own type isn't passed on, so nothing between here and the server takes it for a page to change.
  return new Response(got.body, { status: got.status, headers: { "content-type": "application/octet-stream", ...(tag && { etag: tag }), ...(write && { "one-write": write }) } });
}

/**
 * Whether the server `by`, which shows `token`, may send the request to the bucket that `ask` is: one acting for the
 * network. Gives `null` where it may, and otherwise why not, naming the list it isn't acting by and why, so a refusal
 * says what was missing (9 on PTC on 26 and 27 Nov said only that it was refused).
 */
async function allowed(env: Env, by: string, token: string | null, { operation, key }: Ask, lists = reader(env)) {
  const server = SERVER.exec(key)?.[1];
  const reads = operation === "read" || operation === "list";
  const icon = ICON.test(key) && (operation === "read" || operation === "write");
  const opens = server === by || (server !== undefined && operation === "read") || (OPEN.test(key) && reads) || icon;
  // Every list that could let it is read at once, each once: one trip to `Changes`.
  const [network, open] = await Promise.all([servers(lists), opens ? admits(lists, by, token) : null]);
  if (network.includes(by) || open) return null;
  return `You aren't on its list of servers: to ${operation} ${key}, ${await notActing(lists, by)}`;
}

/** Why the server `by` doesn't act by the network's list of servers: it isn't on it, or it's on it but didn't choose the network (`servers/2`). */
async function notActing(lists: Lists, by: string) {
  const { list } = await lists(NETWORK);
  const name = `${by.slice(0, 8)}…`;
  if (list === null) return `${NETWORK}servers doesn't exist yet`;
  if (!list.includes(by)) return `${name} isn't on ${NETWORK}servers`;
  return `${name} is on ${NETWORK}servers, but its servers/${name}/members doesn't name the network`;
}

/** The request to the bucket that `ask` is, unsigned: its method, URL and headers. */
function request(env: Env, { operation, key, tag, after, start_after, folders, filename, id }: Ask) {
  const url = new URL(operation === "list" ? env.BUCKET : blob(env, key));
  if (filename) url.searchParams.set("response-content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  if (operation === "list") {
    const listed = { "list-type": "2", prefix: key, ...(after && { "continuation-token": after }), ...(start_after && { "start-after": start_after }), ...(folders && { delimiter: "/" }) };
    url.search = new URLSearchParams(listed).toString();
  }
  const headers: Record<string, string> = {};
  if (operation === "write") headers["if-none-match"] = "*";
  if (operation === "replace") headers["if-match"] = String(tag);
  if (id) headers["x-amz-meta-one-write"] = id;
  const method = operation === "remove" ? "DELETE" : operation === "write" || operation === "replace" ? "PUT" : "GET";
  return { method, url, headers };
}

/** A blob's address in the bucket, each part of its key as it is, so the bucket reads no `%2F` in one as a `/`. */
const blob = (env: Env, key: string) => `${env.BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;

/** What a token admits: a server's, for as long as it's on its list (`{}`), and a device's, until a time. */
type Admitted = { until?: number }

/**
 * Whether `key` is one of the network's own, by the token it shows: `null`, or `{until}` for a token that ends. A
 * server's token says it's one of the network's, which is all it says. A device's is signed by a server on the
 * network's list, for that device's key, until a time (`{list, by, until, signature}`): how a device gets one is the
 * server's to decide. A run of a client on a device has a key of its own, and shows the device's token, the device's
 * key and the device's word for the run's key, joined by dots (`core/client/src/lib.rs`).
 */
export async function admits(lists: Lists, key: string, shown: string | null): Promise<Admitted | null> {
  const [token, device = key, attestation] = (shown ?? "").split(".");
  const { list, by, until, signature } = claims(token);
  if (!isKey(key)) return null;
  // A new server is on the list before it says whom it chose, the other side of acting for them (`servers/2`).
  if (by === undefined) return (await lists(NETWORK)).list?.includes(key) ? {} : null;
  if (!(until !== undefined && until > Date.now())) return null;
  if (device !== key && !(await signedBy(device, attestation, `one/run/1\n${key}`))) return null;
  if (!(await signedBy(by, signature, `one/token/1\n${device}\n${list}\n${until}`))) return null;
  return (await servers(lists)).includes(by) ? { until } : null;
}

/**
 * The keys of the servers that act for the network: each on its
 * list that chose the network, as its `servers/<key>/members` says.
 */
export async function servers(lists: Lists): Promise<string[]> {
  return (await lists(NETWORK)).acting;
}

/**
 * The lists of servers, by their prefixes, as one request reads them, and what `Changes` said with the first of them
 * of the blob that request reads, if it asked.
 */
type Lists = ((prefix: string | undefined) => Promise<Listed>) & { asked?: Promise<Asked> };

/** The lists of servers asked for, and whether the blob asked about is surely not in the bucket. */
interface Asked {
  lists: Listed[];
  absent: boolean;
}

/** A list of servers as the bucket gave it, `null` where there's none yet, and those on it that chose whoever it's of. */
interface Listed {
  list: string[] | null;
  acting: string[];
}

/**
 * Keeps the lists of servers for every copy of the presigner, of which Cloudflare runs dozens, and says when one may
 * have changed. A write to a list is signed for `SIGNED_FOR` seconds, so a list read before that has passed may not be
 * the one that's there then. It's held back from belief until then, and read from the bucket again once it has, so a
 * server taken off a list is refused on its next request, not when `KEPT` ends. A Durable Object is one place that
 * every copy asks, and answers in the order things happened.
 *
 * A write that only lands if there's no list yet (`write`) can't change one that's there, and a server that starts
 * signs one each time, so that holds back only the lists that weren't there.
 */
export class Changes extends DurableObject<Env> {
  /** The lists of servers read lately, by their prefixes, as being read, and when each was asked for. */
  #lists = new Map<string, { at: number; list: Promise<string[] | null>; found?: string[] | null }>();
  /** Whom each server chose, by its key, as being read, and when it was asked for. */
  #members = new Map<string, { at: number; members: Promise<string[]> }>();
  /** Log entries the bucket said weren't there, by key, with when each was last asked about. */
  #absent = new Map<string, number>();

  /**
   * The lists of servers `prefixes` names, as `lists` gives them, and whether the log entry `key` is surely not in
   * the bucket: it said so, and no write of it was ever signed (`absent`). Every write of a blob is signed here
   * (`sign`) or made by an app's part (`Own`), which says so first.
   */
  async ask(prefixes: string[], key?: string): Promise<Asked> {
    const at = Date.now();
    for (const [old, asked] of this.#absent) if (at - asked >= FORGOTTEN) this.#absent.delete(old);
    const absent = key !== undefined && this.#absent.has(key);
    if (absent) this.#absent.set(key, at);
    return { lists: await this.lists(prefixes), absent };
  }

  /**
   * The bucket said the log entry `key` wasn't there. That's believed only where no write of it was ever signed: the
   * highest entry of its log signed so far, kept in this object's storage, is before it. A write that was signed may
   * land whenever the bucket's clock still takes its signature, which no doc bounds against this object's clock, so no
   * time is taken to have passed it. A log written before that was kept isn't believed absent until it's written again.
   */
  async absent(key: string): Promise<void> {
    const [log, entry] = numbered(key);
    const signed = await this.ctx.storage.get<number>(`signed:${log}`);
    if (signed !== undefined && entry > signed) this.#absent.set(key, Date.now());
  }

  /**
   * A write of the log entry `key` is signed now, or about to be made. Only the highest of each log is kept: a log's
   * next entry is written only once the one before is there, so no write signed of one before can land.
   */
  async writing(key: string): Promise<void> {
    this.#absent.delete(key);
    const [log, entry] = numbered(key);
    const signed = await this.ctx.storage.get<number>(`signed:${log}`);
    if (signed === undefined || entry > signed) await this.ctx.storage.put(`signed:${log}`, entry);
  }

  /**
   * The lists of servers `prefixes` names, each with the servers on it that chose whoever it's of. Every copy of the
   * presigner asks here, so each list and each server's choice is read from the bucket once every `KEPT` for the
   * whole network, rather than once in each copy, of which Cloudflare runs dozens. What's being read is shared by
   * whoever asks meanwhile.
   */
  async lists(prefixes: string[]): Promise<Listed[]> {
    const [at, held] = [Date.now(), await this.until()];
    for (const [prefix, had] of this.#lists) if (at - had.at >= KEPT) this.#lists.delete(prefix);
    for (const [key, had] of this.#members) if (at - had.at >= KEPT) this.#members.delete(key);
    return Promise.all(
      prefixes.map(async (prefix) => {
        const list = await this.#list(prefix, at, held);
        const chose = await Promise.all((list ?? []).map((key) => this.#chose(key, held)));
        return { list, acting: (list ?? []).filter((_key, at) => chose[at].includes(prefix.slice(0, -1))) };
      }),
    );
  }

  /** The list `prefix`, as read since any change to it and less than `KEPT` ago, or as the bucket has it now. */
  #list(prefix: string, at: number, held: { any: number; absent: number }): Promise<string[] | null> {
    const had = this.#lists.get(prefix);
    if (had && had.at > (had.found === null ? Math.max(held.any, held.absent) : held.any)) return had.list;
    const kept: { at: number; list: Promise<string[] | null>; found?: string[] | null } = { at, list: list(this.env, prefix) };
    kept.list.then((found) => (kept.found = found), () => this.#lists.get(prefix) === kept && this.#lists.delete(prefix));
    this.#lists.set(prefix, kept);
    return kept.list;
  }

  /**
   * Whom the server `key` chose (`chosen`), read again once it's been `KEPT`, or once a write of it or of a list was
   * signed since (`held`): its owner choosing the network and the network adding it at once (PTC, 2 Dec, 2 s apart)
   * otherwise had it on the list, sent calls, yet refused what it read for up to `KEPT`. One not there yet is read
   * again next time, as a new server writes it as it starts.
   */
  #chose(key: string, held: { any: number }): Promise<string[]> {
    const had = this.#members.get(key);
    if (had && had.at > held.any) return had.members;
    const kept = { at: Date.now(), members: chosen(this.env, key) };
    const forget = () => this.#members.get(key) === kept && this.#members.delete(key);
    kept.members.then((members) => members.length || forget(), forget);
    this.#members.set(key, kept);
    return kept.members;
  }

  /**
   * Whom each of the servers `keys` acts for, both ways, and which calls are sent by (`servers`): each it chose whose
   * list has it, without the list's slash, as `network`.
   */
  async actsFor(keys: string[]): Promise<Record<string, string[]>> {
    const held = await this.until();
    const chose = await Promise.all(keys.map((key) => this.#chose(key, held)));
    const whom = [...new Set(chose.flat())];
    const listed = await this.lists(whom.map((who) => `${who}/`));
    return Object.fromEntries(keys.map((key, at) => [key, chose[at].filter((who) => listed[whom.indexOf(who)].acting.includes(key))]));
  }

  /** When lists read at or before it aren't believed, in milliseconds: any, and the ones that weren't there. */
  async until(): Promise<{ any: number; absent: number }> {
    const held = await this.ctx.storage.get<number>(["any", "absent"]);
    return { any: held.get("any") ?? 0, absent: held.get("absent") ?? 0 };
  }

  /** A write is signed now. The clocks of the copies and this one differ a little, so it's held a few seconds past that. */
  async hold(of: "any" | "absent"): Promise<void> {
    await this.ctx.storage.put(of, Date.now() + LANDS);
  }
}

export const changes = <R>(env: Env, call: (lists: DurableObjectStub<Changes>) => Promise<R>) => durable(env.CHANGES, "lists", call);

/** A log entry's key, as its log's prefix and its number. */
const numbered = (key: string): [string, number] => [key.slice(0, -16), Number(key.slice(-16))];

/**
 * Reads the lists of servers for one request: each once, however often it's asked for, and all that are asked for
 * together in one request to `Changes`, which keeps them for every copy of the presigner.
 */
export function reader(env: Env, key?: string): Lists {
  const read = new Map<string, Promise<Listed>>();
  let asking: { prefixes: string[]; asked: Promise<Asked> } | undefined;
  const lists: Lists = (prefix) => {
    if (!prefix) return Promise.resolve({ list: null, acting: [] });
    if (read.has(prefix)) return read.get(prefix)!;
    // What's asked for before this request next waits is asked for at once: `allowed` asks for every list it needs so.
    if (!asking) {
      const [prefixes, about] = [[] as string[], lists.asked ? undefined : key];
      asking = { prefixes, asked: Promise.resolve().then(() => ((asking = undefined), changes(env, (lists) => lists.ask(prefixes, about)))) };
      lists.asked ??= asking.asked;
    }
    const at = asking.prefixes.push(prefix) - 1;
    const listed = asking.asked.then(({ lists }) => lists[at]);
    read.set(prefix, listed);
    return listed;
  };
  return lists;
}

/** Whom the server `key` chose to act for, as its own `members` blob says, none where it has none yet. */
async function chosen(env: Env, key: string): Promise<string[]> {
  const got = await bucket(env).fetch(blob(env, `servers/${key}/members`));
  if (!got.ok && got.status !== 404) throw new Error(`The bucket answered ${got.status} for servers/${key}/members`);
  return got.ok ? got.json() : [];
}

/**
 * What the network's own app `app` keeps as the blob `name`, or null where it keeps none: the
 * network's installers, as its Software Update publishes them, which the network's update reads to know which build its
 * own app is (`updater/core.ts`). The presigner is the edge's holder of the bucket's credentials, so the rest of the
 * edge asks it, as it asks for the network's owner.
 */
export async function networkApp(env: Env, app: string, name: string): Promise<string | null> {
  const key = `${NETWORK}own/${app}/${name}`;
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return got.text();
}

/**
 * The first key, in the bucket's order, that the network's own app `app` keeps under `prefix`, or null where it keeps
 * none: the oldest of what's named by when it was made, as GreptimeDB's telemetry waiting for a server to send it on is
 * (`otlp/<day>/<hour>/<time>-…`). One list of one key.
 */
export async function firstOwn(env: Env, app: string, prefix: string): Promise<string | null> {
  const url = new URL(env.BUCKET);
  url.search = new URLSearchParams({ "list-type": "2", prefix: `${NETWORK}own/${app}/${prefix}`, "max-keys": "1" }).toString();
  const got = await bucket(env).fetch(url);
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for a list of ${app}'s ${prefix}`);
  const key = /<Key>([^<]+)<\/Key>/.exec(await got.text())?.[1];
  return key ? key.slice(`${NETWORK}own/${app}/`.length) : null;
}

/**
 * When the network's Iceberg telemetry traces table was last committed (ms since 1970), from the newest
 * `metadata/NNNNN-*.metadata.json` object's LastModified timestamp, or `null` if `telemetry/tables.json` isn't
 * provisioned yet.
 */
export async function latestTelemetry(env: Env): Promise<number | null> {
  const got = await bucket(env).fetch(blob(env, "telemetry/tables.json"));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for telemetry/tables.json`);
  const tables = (await got.json()) as Record<string, string>;
  const prefix = tables.opentelemetry_traces;
  if (!prefix) return null;
  const url = new URL(env.BUCKET);
  url.search = new URLSearchParams({ "list-type": "2", prefix: `${prefix.replace(/\/$/, "")}/metadata/` }).toString();
  const listed = await bucket(env).fetch(url);
  if (!listed.ok) throw new Error(`The bucket answered ${listed.status} for ${prefix}/metadata/`);
  const xml = await listed.text();
  let newest: number | null = null;
  for (const match of xml.matchAll(/<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<LastModified>([^<]+)<\/LastModified>[\s\S]*?<\/Contents>/g)) {
    const [, key, modified] = match;
    if (!key?.endsWith(".metadata.json")) continue;
    const ms = Date.parse(modified!);
    if (!Number.isNaN(ms) && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

/** The list of servers kept under `prefix`, `null` if there's none yet. */
async function list(env: Env, prefix: string): Promise<string[] | null> {
  const got = await bucket(env).fetch(blob(env, `${prefix}servers`));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${prefix}servers`);
  return got.json();
}

/** One client for the isolate, which keeps the signing key it derives for each day. */
let client: AwsClient | undefined;
function bucket({ ACCESS_KEY_ID: accessKeyId, SECRET_ACCESS_KEY: secretAccessKey }: Env) {
  return (client ??= new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }));
}
