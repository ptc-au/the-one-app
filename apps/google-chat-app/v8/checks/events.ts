// A message posted in a watched space, as Pub/Sub pushes it twice, in every interleaving:
// `bun tooling/explore/explore.ts apps/google-chat-app/v8/checks/events.ts`.
//
// Port of `apps/google-chat-app/server/checks/events.exs`, running Google Chat App on the runtime, its Actor real.
import { type Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime, type Asker } from "../../../../tooling/explore/runtime.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);

const MESSAGE = "spaces/S/messages/m1";
const PUSH_BODY = JSON.stringify({
  message: {
    data: btoa(JSON.stringify({ message: { name: MESSAGE, text: "hi", sender: { name: "users/1", type: "HUMAN" }, space: { name: "spaces/S" } } })),
    messageId: "p1",
    attributes: {
      "ce-type": "google.workspace.chat.message.v1.created",
      "ce-id": "e1",
      "ce-source": "//workspaceevents.googleapis.com/subscriptions/s1",
    },
  },
});

interface World {
  events: { subject: string; event: string; payload: any }[];
  seenKeys: Set<string>;
  pending?: number;
  alarm?: number | null;
}

const makeWorld = async (): Promise<World> => {
  const w: World = { events: [], seenKeys: new Set() };
  await rt.reset({
    "events.emit": {
      answer: ({ event, payload, idempotencyKey, subject }: { event: string; payload: any; idempotencyKey?: string; subject?: string }, asker: Asker) => {
        const target = subject ?? asker.subject!;
        const key = idempotencyKey ? `${target}:${event}:${idempotencyKey}` : null;
        if (key && w.seenKeys.has(key)) return null;
        if (key) w.seenKeys.add(key);
        w.events.push({ subject: target, event, payload });
        return null;
      },
      label: ({ event }: { event: string }) => `emit ${event}`,
      touches: () => ({ writes: ["events"] }),
    },
  });
  await rt.sql("network", "insert into subscriptions (space, name, created_at, caught_up_to) values ('spaces/S', 'subscriptions/s1', '2026-01-01', '2026-01-01T00:00:00Z')");
  await rt.sql("network", "insert into watchers (space, owner) values ('spaces/S', 'users/alice')");
  return w;
};

/** Pub/Sub's push, as the server hands the webhook its request, as the network's. */
const pushed = () =>
  rt.call(
    "events",
    { url: "https://one.example/webhooks/network/google-chat-app/events", method: "POST", headers: {}, body: PUSH_BODY },
    { subject: "network", caller: { kind: "housekeeping", permissions: [] } },
  );

const after = async (w: World) => {
  w.pending = (await rt.sql("network", "select 1 from pending_events")).length;
  w.alarm = await rt.getAlarm("network");
};

const always = (run: { results: Record<string, any>; world: World }): string | null => {
  const w = run.world;
  const kept = w.events.length;
  const answered200 = Object.values(run.results).some((r) => r?.$response?.status === 200);
  if (kept > 1) return `it was kept as ${kept} events`;
  if (w.pending! > 0 && w.alarm === null) return "it's still to be told, and no alarm is set";
  if (kept === 0 && w.pending === 0 && answered200) return "a push of it was answered 200, and nobody was or will be told it";
  return null;
};

export const scenarios: Scenario<World>[] = [
  { name: "Pub/Sub pushes one event twice, to two servers", world: makeWorld, requests: { a: pushed, b: pushed }, after, crashes: 1, loses: 1, always },
];
