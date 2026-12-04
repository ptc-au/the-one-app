# What One Core's bucket relies on from outside its own code, each with the doc that states it. The model checker's
# bucket keeps to these and nothing more (`tooling/explore`, the scenarios in `bucket.exs`); anything not
# here is the environment's nondeterministic choice, and the code has to be right without it.
[
  %{
    id: "r2-consistency",
    says: "Reads and lists see every write, update and delete that finished before them, at once, everywhere.",
    doc: "https://developers.cloudflare.com/r2/reference/consistency/",
    rules_out: "a read that misses a write answered before it"
  },
  %{
    id: "r2-ambiguous-write",
    says:
      "A write whose connection was lost before its answer may still land after a read that didn't see it. Sent again " <>
        "with If-None-Match: *, it's refused (412) if the first did land.",
    doc: "https://developers.cloudflare.com/r2/reference/consistency/",
    rules_out: "nothing: it's why a write refused after it was sent again may be its own, told by its id (`writer`)"
  },
  %{
    id: "conditional-writes",
    says:
      "A PUT with If-None-Match: * lands only where there's no object, and one with If-Match only over that ETag; " <>
        "otherwise it's refused with 412, and of conditional writes that meet, the first to finish lands.",
    doc: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html",
    rules_out: "a conditional write that overwrites another, or two that both land"
  },
  %{
    id: "etag-md5",
    says: "A blob written whole has the MD5 of its bytes as its ETag, so the same bytes written again have the same ETag.",
    doc: "https://docs.aws.amazon.com/AmazonS3/latest/API/API_Object.html",
    rules_out: "a write of the same bytes changing what a write conditional on its ETag compares"
  },
  %{
    id: "r2-start-after",
    says: "R2's ListObjectsV2 takes start-after: the keys it lists are those after that key, in order.",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/",
    rules_out: "a listing carried on after a key giving keys again from the start"
  },
  %{
    id: "r2-conditional-put",
    says: "R2's PutObject takes If-Match and If-None-Match.",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/",
    rules_out: "R2 ignoring a write's condition"
  },
  %{
    id: "s3-conflict",
    says: "S3 may answer 409 Conflict to conditional writes that meet, and that write may be sent again.",
    doc: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html",
    rules_out: "nothing: a 409 is sent again, as a 5xx is"
  },
  %{
    id: "s3-metadata",
    says: "An object keeps the x-amz-meta- headers it was written with, and a read gives them back.",
    doc: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingMetadata.html",
    rules_out: "a write's id lost or changed while its blob stays"
  },
  %{
    id: "no-delete-condition",
    says: "R2's DeleteObject takes no condition.",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/",
    rules_out:
      "nothing: a removal can't be made only if a blob is unchanged, so only what nothing reads any more is removed, " <>
        "and a blob that's let go, as a write's claim (`OneCore.Writes`), is replaced only over its ETag (`r2-conditional-put`)"
  },
  %{
    id: "rename-atomic",
    says: "rename(2) replaces its target atomically: no other process sees it missing.",
    doc: "https://man7.org/linux/man-pages/man2/rename.2.html",
    rules_out: "a folder bucket's replace seen half written"
  },
  %{
    id: "fsync-directory",
    says: "fsync on a file doesn't make its directory entry durable; that needs an fsync of the directory.",
    doc: "https://man7.org/linux/man-pages/man2/fsync.2.html",
    rules_out: "nothing: a rename without both fsyncs may be undone by a power loss"
  },
  %{
    id: "clocks",
    says:
      "An OS's monotonic clock has a relatively steady frequency, though not completely correct, and may stop while " <>
        "the machine is suspended; Erlang's follows it, off by up to 1% only in no-time-warp mode, and the system " <>
        "clock may jump either way without limit.",
    doc: "https://www.erlang.org/doc/apps/erts/time_correction.html",
    rules_out: "nothing: no bound on how far two machines' clocks run apart in speed is assumed"
  },
  %{
    id: "jsonrpc-method-not-found",
    says: "A JSON-RPC answer with error code -32601 says the method doesn't exist or isn't available, so nothing was done.",
    doc: "https://www.jsonrpc.org/specification#error_object",
    rules_out: "a run of a device that did a tool and answered -32601, which `OneCore.Server.Runs` would ask past"
  }
]
