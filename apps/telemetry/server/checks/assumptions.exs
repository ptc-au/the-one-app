# What Telemetry's pipeline relies on from outside its own code, each with the doc that states it, beside the
# bucket's (`core/server/checks/assumptions.exs`) and a database's (`apps/database/server/checks/assumptions.exs`). Its checks
# keep to these and nothing more; anything not here is the environment's nondeterministic choice, and the code has
# to be right without it.
[
  %{
    id: "otlp-duplicates",
    says:
      "A client that wasn't told whether its export arrived will typically send it again, which may result in " <>
        "duplicate data on the server side. 429, 502, 503 and 504 should be retried; other errors must not be. " <>
        "Requests may be sent without waiting for the answer to the earlier ones, so nothing says they arrive in order.",
    doc: "https://opentelemetry.io/docs/specs/otlp/#duplicate-data",
    rules_out: "nothing: a client's export may come twice, or after a later one, and each is kept as it comes"
  },
  %{
    id: "erlang-signal-order",
    says:
      "Signals from one process to another arrive in the order they were sent; one sent to a process that has " <>
        "terminated doesn't arrive.",
    doc: "https://www.erlang.org/doc/system/ref_man_processes.html",
    rules_out:
      "nothing past order: an export handed to the buffer as it stops is lost with it, as a server stopping loses " <>
        "what its SDK hadn't exported"
  },
  %{
    id: "posix-rename",
    says: "rename replaces the file at the new path in one step: a link at the new path stays visible throughout.",
    doc: "https://pubs.opengroup.org/onlinepubs/9699919799/functions/rename.html",
    rules_out: "a buffer's file read half old and half new after a crash (`Telemetry.Buffer` writes it whole, then renames)"
  },
  %{
    id: "tail-worker",
    says: "A Tail Worker is invoked after the invocation of a producer Worker.",
    doc: "https://developers.cloudflare.com/workers/observability/logs/tail-workers/",
    rules_out: "nothing about delivery: no doc says every event reaches it, so an edge span may be missing, never doubled by it"
  },
  %{
    id: "durable-object-alarm",
    says:
      "Alarms have guaranteed at-least-once execution, and one whose handler throws is retried with exponential " <>
        "backoff, starting at 2 s, up to 6 times.",
    doc: "https://developers.cloudflare.com/durable-objects/api/alarms/",
    rules_out: "an alarm that's set never running; not one running twice, after it wrote and before it said it was done"
  },
  %{
    id: "durable-object-storage",
    says:
      "Writes with no await between them are combined and submitted atomically; put and delete take up to 128 keys " <>
        "a call.",
    doc: "https://developers.cloudflare.com/durable-objects/api/storage-api/",
    rules_out: "a Durable Object's storage holding part of what one step wrote"
  }
]
