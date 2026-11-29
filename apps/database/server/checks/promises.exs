# What a database's lease and log rely on from outside their own code, each with the doc that promises it, beside the
# bucket's (`core/server/checks/promises.exs`). `lease.exs` checks against these and nothing more; anything not here
# is the outside world's free move, and the code has to be right without it, or says it isn't.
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
    id: "monotonic-clock",
    says:
      "An OS's monotonic clock doesn't leap and has a relatively steady frequency, though not completely correct, and " <>
        "may stop while the machine is suspended; the system clock may be set back or ahead without limit.",
    doc: "https://www.erlang.org/doc/apps/erts/time_correction.html",
    rules_out:
      "nothing about speed: how far two servers' clocks run apart is promised by no doc, so a copy answers only what's " <>
        "still the database while they run within a quarter of each other (`Database.Lease.Rules`, `lease.exs`)"
  },
  %{
    id: "linux-monotonic-suspend",
    says: "CLOCK_MONOTONIC doesn't count time the system is suspended, and NTP only slews it.",
    doc: "https://man7.org/linux/man-pages/man3/clock_gettime.3.html",
    rules_out: "nothing: a server that slept finds its lease run out by its system clock"
  }
]
