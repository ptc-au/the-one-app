# What GreptimeDB's leader and the process it runs rely on from outside their own code, each with the doc that states
# it, beside the bucket's and the blob's conditional writes (`core/server/checks/assumptions.exs`). `heartbeat.exs` and
# `leader.exs` check against these and nothing more; anything not here is the environment's nondeterministic choice, as
# how long GreptimeDB takes to shut down once told, and the code has to be right without it.
[
  %{
    id: "sigkill",
    says: "The signals SIGKILL and SIGSTOP cannot be caught, blocked, or ignored.",
    doc: "https://man7.org/linux/man-pages/man7/signal.7.html",
    rules_out:
      "GreptimeDB writing to the bucket after the shell beside it killed it, however long its own shutdown would take " <>
        "(not a request it had already sent, which the bucket may still apply)"
  },
  %{
    id: "systemd-scope",
    says:
      "systemd-run --scope creates a transient .scope unit, in which the command is run directly by systemd-run, its " <>
        "processes moved to the scope's own control group; stopping a unit kills the processes of that unit's control " <>
        "group (KillMode=), not another unit's.",
    doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html",
    rules_out:
      "a `systemctl restart` of `one`'s own unit killing GreptimeDB, where its server runs under systemd " <>
        "(`INVOCATION_ID`, https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)"
  },
  %{
    id: "file-mtime",
    says: "Touching a file sets its last modification time to the current time, which stat %Y gives in seconds since the epoch.",
    doc: "https://man7.org/linux/man-pages/man1/stat.1.html",
    rules_out: "the shell beside GreptimeDB reading its heartbeat as other than when its runtime last touched it"
  },
  %{
    id: "auto-flush",
    says:
      "auto_flush_interval: Interval to auto flush a region if it has not flushed yet. Each region worker looks every " <>
        "60 s (CHECK_REGION_INTERVAL) and flushes the regions not flushed within it; a flush with empty memtables " <>
        "writes nothing.",
    doc:
      "https://github.com/GreptimeTeam/greptimedb/blob/v1.3.2/config/standalone.example.toml, " <>
        "https://github.com/GreptimeTeam/greptimedb/blob/v1.3.2/src/mito2/src/worker/handle_flush.rs (flush_periodically)",
    rules_out:
      "a table's new data staying only in the leader's write-ahead log, on its own disk, for more than about two " <>
        "minutes, so the leader needn't flush every table itself (`GreptimeDB.Server`)"
  }
]
