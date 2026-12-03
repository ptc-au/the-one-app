# What a database's lease and log rely on from outside their own code, each with the doc that states it, beside the
# bucket's (`core/server/checks/assumptions.exs`). `lease.exs` checks against these and nothing more; anything not here
# is the environment's nondeterministic choice, and the code has to be right without it, or says it isn't.
[
  %{
    id: "sqlite-wal-format",
    says:
      "A write-ahead log is a 32-byte header with the page size and two salts, then frames of a 24-byte header (page " <>
        "number, the database's size in pages for a commit frame or 0, the salts, a checksum) and a page; a frame " <>
        "whose salts aren't the header's isn't part of the log.",
    doc: "https://www.sqlite.org/fileformat2.html#the_write_ahead_log",
    rules_out: "`Database.Log.changed/1` reading a transaction's pages any other way than the file format says"
  },
  %{
    id: "sqlite-transaction",
    says: "A transaction's changes are committed together when it ends, or rolled back.",
    doc: "https://www.sqlite.org/lang_transaction.html",
    rules_out: "a copy holding part of a transaction"
  },
  %{
    id: "sqlite-vacuum",
    says:
      "Pages a deletion frees stay in the file, on its freelist, for later writes to take, and the file shrinks only " <>
        "by `VACUUM`, which rebuilds it in the least space (auto vacuum, which does give them back at a commit, " <>
        "only if it's set before the file's first table, https://www.sqlite.org/pragma.html#pragma_auto_vacuum); " <>
        "`VACUUM` fails inside a transaction.",
    doc: "https://www.sqlite.org/lang_vacuum.html",
    rules_out:
      "a database's file staying the size of its data with no `VACUUM`: `Database.Lease` runs one when the freelist " <>
        "(`PRAGMA freelist_count`, https://www.sqlite.org/pragma.html#pragma_freelist_count) is half the file, when " <>
        "a snapshot is due"
  },
  %{
    id: "monotonic-clock",
    says:
      "An OS's monotonic clock doesn't leap and has a relatively steady frequency, though not completely correct, and " <>
        "may stop while the machine is suspended; the system clock may be set back or ahead without limit.",
    doc: "https://www.erlang.org/doc/apps/erts/time_correction.html",
    rules_out:
      "nothing: no doc bounds how far two servers' clocks run apart, so none decides what a copy answers or who " <>
        "writes (`Database.Lease.Rules` reads no clock, `lease.exs`); a clock only paces looks at the log and waits"
  }
]
