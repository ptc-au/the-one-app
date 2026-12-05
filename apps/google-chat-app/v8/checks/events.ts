// A message posted in a watched space, as Pub/Sub pushes it twice, in every interleaving:
// `bun tooling/explore/explore.ts apps/google-chat-app/v8/checks/events.ts`.
//
// Port of `apps/google-chat-app/server/checks/events.exs`, driving the real `apps/google-chat-app/v8/server/index.ts`.
import { SqliteActorStorage } from "../../../google-chat/v8/checks/shim.ts";
import { ask, type Scenario } from "../../../../tooling/explore/explore.ts";

const chatApp = await import("../server/index.ts");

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
  db: SqliteActorStorage;
  events: { subject: string; event: string; payload: any }[];
  seenKeys: Set<string>;
}

const makeEnv = (w: World) =>
  ({
    DB: w.db,
    EVENTS: {
      emit: async (event: string, payload: any, opts?: { subject?: string; idempotencyKey?: string }) => {
        const subject = opts?.subject ?? "network";
        await ask(
          `emit ${event}`,
          () => {
            const key = opts?.idempotencyKey ? `${subject}:${event}:${opts.idempotencyKey}` : null;
            if (key && w.seenKeys.has(key)) return;
            if (key) w.seenKeys.add(key);
            w.events.push({ subject, event, payload });
          },
          false,
          { writes: ["events"] },
        );
      },
    },
  }) as any;

const makeWorld = async (): Promise<World> => {
  const w: World = { db: new SqliteActorStorage(chatApp.app.migrations ?? []), events: [], seenKeys: new Set() };
  w.db.sql.exec(
    "insert into subscriptions (space, name, created_at, caught_up_to) values ('spaces/S', 'subscriptions/s1', '2026-01-01', '2026-01-01T00:00:00Z')",
  );
  w.db.sql.exec("insert into watchers (space, owner) values ('spaces/S', 'users/alice')");
  return w;
};

const pushed = (w: World) =>
  chatApp.events.handler(new Request("https://one.test/webhooks/network/google-chat-app/events", { method: "POST", body: PUSH_BODY }), makeEnv(w), { subject: "network", caller: { kind: "housekeeping", permissions: [] } } as any);

const always = (run: { results: Record<string, any>; world: World }): string | null => {
  const w = run.world;
  const kept = w.events.length;
  const pending = w.db.sql.exec("select 1 from pending_events").toArray().length;
  const answered200 = Object.values(run.results).some((r) => r instanceof Response && r.status === 200);
  if (kept > 1) return `it was kept as ${kept} events`;
  if (pending > 0 && w.db.alarmAt === null) return "it's still to be told, and no alarm is set";
  if (kept === 0 && pending === 0 && answered200) return "a push of it was answered 200, and nobody was or will be told it";
  return null;
};

export const scenarios: Scenario<World>[] = [
  { name: "Pub/Sub pushes one event twice, to two servers", world: makeWorld, requests: { a: pushed, b: pushed }, crashes: 1, loses: 1, always },
];
