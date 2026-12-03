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
    id: "file-mtime",
    says: "Touching a file sets its last modification time to the current time, which stat %Y gives in seconds since the epoch.",
    doc: "https://man7.org/linux/man-pages/man1/stat.1.html",
    rules_out: "the shell beside GreptimeDB reading its heartbeat as other than when its runtime last touched it"
  }
]
