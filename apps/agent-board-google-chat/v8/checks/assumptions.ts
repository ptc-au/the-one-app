// What Agent Board Google Chat Sync relies on from outside its own code, each with the doc that states it, beside Agent
// Board's (`apps/agent-board/v8/checks/assumptions.ts`). Its checks (`outbox.ts`) keep to these and nothing more; anything
// not here is the environment's nondeterministic choice, and the code has to be right without it. What watching a space
// relies on (Pub/Sub, Workspace Events) is Google Chat App's.
export const assumptions = [
  {
    id: "chat-create-request-id",
    says:
      "Specifying a request ID makes the request idempotent. If a message was already created with the provided request ID, the request returns that message; subsequent requests with the same request ID return the existing message and do not update it. (How long a request ID is remembered isn't said.)",
    doc: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create",
    rules_out: "a second message from a create sent again with the same request ID, whether the first landed, was lost or is still on its way; not a create whose request ID is new each try",
  },
  {
    id: "chat-edit-delete",
    says: "Updates or deletes a message. What either does to a message that isn't there isn't said.",
    doc: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/delete",
    rules_out: "nothing: an edit or a delete of a message not yet created, or already gone, may fail",
  },
  {
    id: "events-at-least-once",
    says: "An app's handler of another app's event (`onEvent`) is told it at least once, so now and then twice, and in no guaranteed order between servers; one that threw is told again later.",
    doc: "core/runtime/types/one.d.ts (onEvent, Events)",
    rules_out: "an event never told where a handler stops or throws; not one told twice, nor out of order",
  },
  {
    id: "actor-storage-turn",
    says: "A turn's SQLite writes and alarm update up to its first external await commit together, whole or not at all.",
    doc: "core/runtime/SKILL.md (The database is an Actor)",
    rules_out: "an outbox row written without the alarm that retries it",
  },
  {
    id: "actor-alarm",
    says: "An alarm set on an Actor fires `alarm()` at least once at or after the scheduled time.",
    doc: "core/runtime/SKILL.md (The database is an Actor)",
    rules_out: "an outbox row kept with its alarm and never retried",
  },
] as const;
