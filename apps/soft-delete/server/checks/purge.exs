# A purge cut short is carried on until it's done: `elixir apps/soft-delete/server/checks/purge.exs`.
# It runs the real `SoftDelete` over the model checker's bucket (`tooling/explore`), where a server may stop at any step
# of a purge or of the clock's `expire`, or two clocks run at once. After each interleaving, and a clock of a later day
# on a server that didn't stop, the item's record is gone and so is every blob of it, however the record reads: with
# a `since` or, as one an older build wrote, without.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# What this app asks of One Core beyond the bucket, as a network where it's installed answers it.
defmodule OneCore.Call do
  def changed(_call), do: :ok
end

defmodule OneCore.Hooks do
  def collect("soft-delete.moved", _about, _principal), do: {:ok, %{}, %{}}
end

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
           core/server/lib/one_core/artifact.ex core/server/lib/one_core/user.ex apps/soft-delete/server/soft_delete.ex),
      do: Code.require_file(file, root)
end)

note = "users/alice/made/notes/7"
aside = "users/alice/made/soft-delete/i1/0"
blobs = %{"text" => "Buy milk", "title" => "Shopping", "photo" => "..."}
soft_delete = %{app: "soft-delete", own: struct(OneCore.Artifact, prefix: "network/own/soft-delete/"), actor: nil, subject: "network"}
record = %{state: "purging", moved: true, artifacts: [note], owner: "users/alice", by: "users/alice", at: 0, title: "7"}

# Alice's deleted note, and how much of it is aside.
world = fn record, kept ->
  fn ->
    Explore.Bucket.start()
    for {blob, data} <- Enum.take(blobs, kept), do: Explore.Bucket.put("#{aside}/#{blob}", data)
    Explore.Bucket.put("network/own/soft-delete/items/i1", JSON.encode!(record))
  end
end

# What's left of the item: its record and its blobs, aside and at its name.
left = fn ->
  for key <- ["network/own/soft-delete/items/i1" | for(prefix <- [note, aside], blob <- Map.keys(blobs), do: "#{prefix}/#{blob}")],
      Explore.Bucket.get(key),
      do: key
end

# Later days, on a server that didn't stop: it's carried on, and where it failed once, tried again.
later = fn ->
  for _day <- 1..3 do
    Explore.jump(:timer.hours(25))
    SoftDelete.call("expire", %{}, soft_delete)
  end
end

check = fn _run ->
  later.()

  if (kept = left.()) != [], do: "still there after the clock of later days: #{inspect(kept)}"
end

Explore.main([
  %{
    name: "a purge cut short at any step is carried on by the clock",
    world: world.(Map.merge(record, %{state: "deleted"}), 3),
    requests: %{purge: fn _ -> SoftDelete.call("purge", %{"item" => "i1"}, %{soft_delete | actor: "users/alice", subject: "users/alice"}) end},
    crashes: 1,
    always: check
  },
  %{
    # What a build that wrote no `since` left, and whatever of its blobs were erased before it was cut short.
    name: "a purging record with no since, and some of its blobs left, is carried on by two clocks at once",
    world: world.(record, 2),
    requests: %{
      a: fn _ -> SoftDelete.call("expire", %{}, soft_delete) end,
      b: fn _ -> SoftDelete.call("expire", %{}, soft_delete) end
    },
    crashes: 1,
    always: check
  },
  %{
    name: "a purging record with its blobs already gone is carried on and its record removed",
    world: world.(record, 0),
    requests: %{expire: fn _ -> SoftDelete.call("expire", %{}, soft_delete) end},
    crashes: 1,
    always: check
  },
  %{
    name: "a purging record with a since, cut short, is carried on",
    world: world.(Map.put(record, :since, 0), 1),
    requests: %{expire: fn _ -> SoftDelete.call("expire", %{}, soft_delete) end},
    crashes: 1,
    always: check
  }
])
