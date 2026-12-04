# What GreptimeDB's container (`image/entrypoint.sh`) and the servers that send it the network's telemetry rely on from
# outside their own code, each with the doc that states it, beside the bucket's and the blob's conditional writes
# (`core/server/checks/assumptions.exs`) and the hand-over between servers (`checks/hold.exs`). Anything not
# here is the environment's nondeterministic choice, as how long GreptimeDB takes to open its tables, and the code has
# to be right without it.
[
  %{
    id: "cloudflare-sigterm",
    says:
      "When a container instance is going to be shut down, it is sent a SIGTERM signal, and then a SIGKILL signal " <>
        "after 15 minutes. You should perform any necessary cleanup to ensure a graceful shutdown in this time.",
    doc: "https://developers.cloudflare.com/containers/platform-details/architecture/",
    rules_out: "GreptimeDB's container stopped for being idle without saving its metadata to its bucket first"
  },
  %{
    id: "systemd-restart",
    says:
      "Restart=always: the service will be restarted regardless of whether it exited cleanly or not, got terminated " <>
        "abnormally by a signal, or hit a timeout.",
    doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Restart=",
    rules_out:
      "a server whose program stopped leaving its GreptimeDB container running past the hold's lease, as its Podman " <>
        "keeper, started again, stops it once it isn't started for its idle time (`checks/hold.exs`)"
  },
  %{
    id: "podman-stop-time",
    says:
      "--time: Seconds to wait before forcibly stopping the container. The stop command sends SIGTERM, and after the " <>
        "timeout, SIGKILL.",
    doc: "https://docs.podman.io/en/latest/markdown/podman-stop.1.html",
    rules_out: "a GreptimeDB container still writing its bucket more than 10 s after it was stopped (`checks/hold.exs`)"
  },
  %{
    id: "s3-put-whole",
    says:
      "Amazon S3 never adds partial objects; if you receive a success response, Amazon S3 added the entire object to " <>
        "the bucket.",
    doc: "https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html",
    rules_out: "a snapshot of GreptimeDB's metadata read back half written, where a save was cut off"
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
      "a table's new data staying only in the container's write-ahead log, on its disk, for more than about six " <>
        "minutes while it runs (`auto_flush_interval`, five, where one flushed every table each minute it was written " <>
        "and doubled the bucket's writes), so nobody flushes every table itself but as it stops (`image/entrypoint.sh`)"
  }
]
