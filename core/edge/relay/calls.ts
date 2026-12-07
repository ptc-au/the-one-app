// @pure
// The calls open on one device's link (`link.ts`): each is asked by id, and answered by that id's frames from the device,
// a response and then, where it says bytes follow, the bytes, in frames. What a frame does depends only on which call it's
// for and where that call is, whatever the device sends: a response twice, one for a call it was never asked, or bytes
// nobody said were coming. A call is ended exactly once.

/** Where an open call is: asked, and waiting for the device's response; or answered, with its bytes still coming. */
export type Stage = "asked" | "bytes";

/** What the link got: a call asked, a frame of the device's for a call (`id`), its caller cancelling, or its socket ending. */
export type Event =
  | { kind: "ask"; id: number }
  | { kind: "response"; id: number; bytes: boolean }
  | { kind: "chunk"; id: number }
  | { kind: "end"; id: number }
  | { kind: "cancel"; id: number }
  | { kind: "close" };

/** What the link then does, for a call: `answer` its caller with the response, and `bytes` too, which `write` and then `finish`; `fail` it, and `abort` its bytes, which the device is told (`stop`) where it's still working. */
export type Do = { id: number; what: "answer" | "answer-with-bytes" | "write" | "finish" | "fail" | "abort" | "stop" };

/** The open calls, by id. */
export type Calls = ReadonlyMap<number, Stage>;

/** What the link does with `event`, and the calls after it. A frame for a call that isn't where it says it is does nothing. */
export function step(calls: Calls, event: Event): { calls: Calls; does: Do[] } {
  const next = new Map(calls);
  const does: Do[] = [];
  switch (event.kind) {
    case "ask":
      // Each id is asked once: the link counts them up.
      if (!next.has(event.id)) next.set(event.id, "asked");
      break;
    case "response":
      if (next.get(event.id) !== "asked") break;
      if (event.bytes) {
        next.set(event.id, "bytes");
        does.push({ id: event.id, what: "answer-with-bytes" });
      } else {
        next.delete(event.id);
        does.push({ id: event.id, what: "answer" });
      }
      break;
    case "chunk":
      if (next.get(event.id) === "bytes") does.push({ id: event.id, what: "write" });
      break;
    case "end":
      if (next.get(event.id) !== "bytes") break;
      next.delete(event.id);
      does.push({ id: event.id, what: "finish" });
      break;
    case "cancel": {
      const at = next.get(event.id);
      if (at === undefined) break;
      next.delete(event.id);
      does.push({ id: event.id, what: at === "asked" ? "fail" : "abort" }, { id: event.id, what: "stop" });
      break;
    }
    case "close":
      for (const [id, at] of next) does.push({ id, what: at === "asked" ? "fail" : "abort" });
      next.clear();
      break;
  }
  return { calls: next, does };
}
