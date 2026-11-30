# What Board Google Chat Sync relies on from outside its own code, each with the doc that promises it, beside Board's
# (`apps/board/server/checks/promises.exs`) and a database's (`apps/database/server/checks/promises.exs`). Its checks
# keep to these and nothing more; anything not here is the outside world's free move, and the code has to be right
# without it.
[
  %{
    id: "chat-create-request-id",
    says:
      "Specifying a request ID makes the request idempotent. If a message was already created with the provided " <>
        "request ID, the request returns that message; subsequent requests with the same request ID return the " <>
        "existing message and do not update it. (How long a request ID is remembered isn't said.)",
    doc: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/create",
    rules_out:
      "a second message from a create sent again with the same request ID, whether the first landed, was lost or is " <>
        "still on its way; not a create whose request ID is new each try"
  },
  %{
    id: "chat-edit-delete",
    says: "Updates or deletes a message. What either does to a message that isn't there isn't said.",
    doc: "https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/delete",
    rules_out: "nothing: an edit or a delete of a message not yet created, or already gone, may fail"
  },
  %{
    id: "pubsub-at-least-once",
    says:
      "By default, Pub/Sub offers at-least-once delivery with no ordering guarantees; messages may sometimes be " <>
        "delivered out of order or more than once, and Pub/Sub might redeliver a message even after an " <>
        "acknowledgment request for the message returns successfully.",
    doc: "https://cloud.google.com/pubsub/docs/subscription-overview",
    rules_out: "an event acknowledged with an error, or not at all, never coming again; not one coming twice"
  },
  %{
    id: "pubsub-push-ack",
    says:
      "To acknowledge a pushed message, return 102, 200, 201, 202 or 204; any other status code is a negative " <>
        "acknowledgment, and Pub/Sub resends the message.",
    doc: "https://cloud.google.com/pubsub/docs/push",
    rules_out: "an event the app answered with an error being dropped by Pub/Sub"
  },
  %{
    id: "workspace-events-lifetime",
    says:
      "A Chat subscription that includes resource data lasts up to 4 hours (24 with domain-wide delegation), one " <>
        "without up to 7 days; expired subscriptions are deleted automatically. Whether events in a lapse are sent later " <>
        "isn't said.",
    doc: "https://developers.google.com/workspace/events/guides",
    rules_out: "nothing about a lapse: a message posted in Chat while the space isn't watched may never come"
  },
  %{
    id: "events-hooks",
    says:
      "An app that hooks into an event is told it from the emitting app's database, kept with the event, until its " <>
        "hook answers: at least once, so now and then twice, and in no promised order between servers; one that raised " <>
        "is told again later, while the event is kept.",
    doc: "core/server/lib/one_core/events.ex (`OneCore.Events`, `deliver/1`, `redeliver/1`)",
    rules_out: "a hook never told, where a server stops or the hook raises; not one told twice, nor out of order"
  },
  %{
    id: "database-timer",
    says:
      "A timer set in a transaction is kept with what that transaction wrote, and fires, at least once, within a minute " <>
        "of when it's due.",
    doc: "apps/database/server/database/timers.ex (`Database.Timers`), checked by apps/database/server/checks/timers.exs",
    rules_out: "an outbox row kept with its timer and never retried; not a timer set after its row, in a second transaction"
  }
]
