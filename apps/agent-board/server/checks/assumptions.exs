# What Agent Board's tasks, leases and schedules rely on from outside their own code, each with the doc that states it,
# beside the database's (`apps/database/server/checks/assumptions.exs`) and the bucket's (`core/server/checks/assumptions.exs`).
# Its checks keep to these and nothing more; anything not here is the environment's nondeterministic choice, and the code
# has to be right without it.
[
  %{
    id: "database-transaction",
    says:
      "A transaction's function runs against the database as it is, and what it wrote is kept whole or not at all; " <>
        "where its write's answer is lost, its caller is told it's taking longer, never that it failed.",
    doc: "apps/database/server/database.ex (`Database.transaction/4`), checked by apps/database/server/checks/lease.exs",
    rules_out: "a task, its claim and its reply written in part; not a transaction's caller stopping after it committed"
  },
  %{
    id: "database-timer",
    says:
      "A timer set in a transaction is kept with what that transaction wrote, and while the database has a timer an " <>
        "alarm no later than the first one fires it, at least once, within a minute of when it's due.",
    doc: "apps/database/server/database/timers.ex (`Database.Timers`), checked by apps/database/server/checks/timers.exs",
    rules_out: "a timer set with a row and never fired; not a timer set in a transaction of its own, after the row's"
  },
  %{
    id: "events-emit",
    says:
      "An event emitted is kept in the app's own database and each webhook's delivery kept in an outbox by the " <>
        "transaction that keeps it, and so is each app's that hooks into it, each tried until answered (at least once), " <>
        "in no guaranteed order between servers.",
    doc: "core/server/lib/one_core/events.ex (`OneCore.Events`)",
    rules_out: "nothing about an event the app meant to emit after its own transaction: a server stopping between them loses it"
  },
  %{
    id: "clocks",
    says: "A server's clock may be set or slewed at any time, and two servers' clocks may differ by any amount.",
    doc: "core/server/checks/assumptions.exs (`clocks`)",
    rules_out: "nothing: a lease running out or a schedule falling due only paces who may claim and when it fires"
  }
]
