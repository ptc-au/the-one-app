// The network's own S3-compatible storage, for Backups' checks: what it answers the requests `server/storage.ts` sends
// through `env.FETCH`, each one step that lands whole or not at all, an object written at the model checker's time.
import type { Answers } from "../../../../tooling/explore/runtime.ts";

export const ENVIRONMENT = { BACKUPS_BUCKET: "https://storage.example/backups", BACKUPS_ACCESS_KEY_ID: "id", BACKUPS_SECRET_ACCESS_KEY: "secret" };

const PREFIX = "https://storage.example/backups/";
const keys = (xml: string) => [...xml.matchAll(/<Key>(.*?)<\/Key>/g)].map(([, key]) => decodeURIComponent(key!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")));

export class Store {
  objects = new Map<string, { data: string; modified: number }>();

  /** Its answers to a request: a PUT, a GET, a listing (`list-type=2`) or a DeleteObjects (`?delete`). */
  #answer({ url, method, body }: { url: string; method: string; body?: string }) {
    const at = new URL(url);
    const name = decodeURIComponent(at.href.slice(PREFIX.length).split("?")[0]!);
    if (method === "PUT") {
      this.objects.set(name, { data: body ?? "", modified: Date.now() });
      return { status: 200, headers: {}, body: "" };
    }
    if (method === "POST" && at.searchParams.has("delete")) {
      for (const key of keys(body ?? "")) this.objects.delete(key);
      return { status: 200, headers: {}, body: "<DeleteResult></DeleteResult>" };
    }
    if (at.searchParams.get("list-type") === "2") {
      const prefix = at.searchParams.get("prefix") ?? "";
      const listed = [...this.objects].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
      const contents = listed.map(([key, one]) => `<Contents><Key>${key}</Key><LastModified>${new Date(one.modified).toISOString()}</LastModified></Contents>`).join("");
      return { status: 200, headers: {}, body: `<ListBucketResult>${contents}</ListBucketResult>` };
    }
    const one = this.objects.get(name);
    return one ? { status: 200, headers: {}, body: one.data } : { status: 404, headers: {}, body: "" };
  }

  answers(): Answers {
    const of = ({ url, method, body }: { url: string; method: string; body?: string }) => {
      const at = new URL(url);
      // Named apart from the bucket's blobs, as it's another store.
      if (at.searchParams.get("list-type") === "2") return { what: `list ${at.searchParams.get("prefix")}`, touches: { reads: [`storage/${at.searchParams.get("prefix") ?? ""}*`] } };
      if (at.searchParams.has("delete")) return { what: `remove ${keys(body ?? "").length}`, touches: { writes: keys(body ?? "").map((key) => `storage/${key}`) } };
      const name = decodeURIComponent(at.pathname.slice(new URL(PREFIX).pathname.length));
      return method === "PUT" ? { what: `put ${name}`, touches: { writes: [`storage/${name}`] } } : { what: `get ${name}`, touches: { reads: [`storage/${name}`] } };
    };
    return {
      fetch: { answer: (args) => this.#answer(args), label: (args) => `storage ${of(args).what}`, touches: (args) => of(args).touches as never },
    };
  }

  /** The objects every backup's list in the storage holds, by backup. */
  held() {
    const lists = [...this.objects].filter(([name]) => name.startsWith("backups/"));
    return new Map(lists.map(([name, one]) => [name, new Set((JSON.parse(one.data).blobs as { object: string }[]).map((blob) => blob.object))]));
  }

  /** The names of the objects there. */
  sent() {
    return new Set([...this.objects.keys()].filter((name) => name.startsWith("objects/")).map((name) => name.slice("objects/".length)));
  }
}
