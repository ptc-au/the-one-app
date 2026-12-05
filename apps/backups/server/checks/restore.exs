# A restore never brings back part of something that was being erased: `elixir apps/backups/server/checks/restore.exs`.
# It runs the real `Backups.Run` backing up to the storage, a folder here, while the real `SoftDelete` purges an item, in every interleaving
# the bucket could take their calls (`tooling/explore`), then restores what the backup holds of it, and
# checks each artifact of the item came back whole or not at all. And a backup cut short at any step is carried on by
# its server from the last page of the bucket's listing it got through, and finishes whole.
# A check cut short is carried on by the next, which reads the backup whole.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# What these two apps ask of One Core beyond the bucket, as a network where each is installed answers it.
defmodule Db do
  defdelegate transaction(call, schema, fun), to: Explore.Database
  defdelegate query(db, sql, values), to: Explore.Database
  def timer(_call, _tool, _inputs, _at, _within), do: :ok
end

defmodule OneCore.Call do
  def app(_call, "database"), do: Db
  def stage(_call, _text), do: :ok
  def changed(_call), do: :ok
end

defmodule OneCore.Service do
  def call(_call, module, function, args, _machine), do: apply(module, function, [nil | args])
end

# The network's storage, as a folder: what `Backups.Destination` is to a bucket of S3-compatible storage.
defmodule Backups.Destination do
  def open, do: %{folder: System.fetch_env!("RESTORE_CHECK_FOLDER")}
  def put(%{folder: folder}, name, data), do: write(folder, name, data)
  def put_file(%{folder: folder}, name, path), do: write(folder, name, File.read!(path))
  def get(%{folder: folder}, name), do: with({:ok, data} <- File.read(Path.join(folder, name)), do: data, else: (_ -> nil))
  def get_file(%{folder: folder}, name, path), do: if(File.cp(Path.join(folder, name), path) == :ok, do: :ok)
  def remove(%{folder: folder}, names), do: for(name <- names, do: File.rm(Path.join(folder, name))) && :ok

  def digest(%{folder: folder}, name) do
    file = Path.join(folder, name)
    if File.exists?(file), do: {File.stat!(file).size, Backups.Run.digest_file(file)}
  end

  def list(%{folder: folder}, prefix) do
    for file <- Path.wildcard(Path.join(folder, "**")),
        File.regular?(file),
        name = Path.relative_to(file, folder),
        String.starts_with?(name, prefix),
        do: {name, File.stat!(file, time: :posix).mtime * 1000}
  end

  defp write(folder, name, data) do
    file = Path.join(folder, name)
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, data)
  end
end

defmodule OneCore.Hooks do
  def validate("reach", _about, _principal), do: :ok

  # No app here hooks what soft-delete offers.
  def collect("soft-delete.moved", _about, _principal), do: {:ok, %{}, %{}}
  def observe(_hook, _about, _principal), do: :ok

  # What hooks backups' `changing`, as One Core collects it from each app installed that hooks it.
  def collect("backups.changing" = hook, about, principal) do
    call = %{app: "soft-delete", own: struct(OneCore.Artifact, prefix: "network/own/soft-delete/"), actor: elem(principal, 0), subject: elem(principal, 1)}
    {:ok, %{"soft-delete" => SoftDelete.hook(hook, about, call)}, %{}}
  end
end

# The model checker's bucket, keeping where each listing of the bucket started after, and each page asked for, with the
# listing it's of. A listing's page takes a minute, as a real one's takes seconds, if `Listings.slow/1` says so: a
# backup that keeps what it's got through every minute then keeps each page.
defmodule Listings do
  def started, do: for({at, start} <- :ets.tab2list(__MODULE__) |> Enum.sort(), is_integer(at), do: start)

  # The listing the last page asked for was of, 1 for the first, and the key it was asked for after.
  def last_asked, do: :ets.lookup_element(__MODULE__, :asked, 2)

  def slow(slow), do: :ets.insert(__MODULE__, {:slow, slow})

  def start do
    if :ets.whereis(__MODULE__) == :undefined, do: :ets.new(__MODULE__, [:named_table, :public, :ordered_set]), else: :ets.delete_all_objects(__MODULE__)
    :ets.insert(__MODULE__, [{:asked, {0, nil}}, {:slow, false}])
    Application.put_env(:one_core, :bucket, {__MODULE__, nil})
  end

  def list_tagged_page(where, prefix, next, start_after) do
    if next == nil, do: :ets.insert(__MODULE__, {System.unique_integer([:monotonic]), start_after})
    {listing, _} = last_asked()
    :ets.insert(__MODULE__, {:asked, {if(next == nil, do: listing + 1, else: listing), next || start_after}})
    if :ets.lookup_element(__MODULE__, :slow, 2), do: Explore.jump(60_000)
    Explore.Bucket.list_tagged_page(where, prefix, next, start_after)
  end

  for {name, arity} <- [read: 2, read_all: 2, download_file: 3, write: 4, upload_file: 4, replace: 5, writer: 2, list: 2, folders: 2, remove: 2, size: 2, link: 4] do
    arguments = Macro.generate_arguments(arity, __MODULE__)
    defdelegate unquote(name)(unquote_splicing(arguments)), to: Explore.Bucket
  end
end

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex
           core/server/lib/one_core/user.ex apps/soft-delete/server/soft_delete.ex
           apps/backups/server/backups.ex apps/backups/server/backups/list.ex apps/backups/server/backups/run.ex),
      do: Code.require_file(file, root)
end)

note = "users/alice/made/notes/7"
aside = "users/alice/made/soft-delete/i1/0"
blobs = %{"text" => "Buy milk", "title" => "Shopping"}
soft_delete = %{app: "soft-delete", own: struct(OneCore.Artifact, prefix: "network/own/soft-delete/"), actor: "users/alice", subject: "users/alice"}
backups = %{app: "backups", own: struct(OneCore.Artifact, prefix: "network/own/backups/"), actor: nil, subject: "network", server: "s1", forwarded: false}
folder = Path.join(System.tmp_dir!(), "restore-check-#{System.pid()}")
System.put_env("RESTORE_CHECK_FOLDER", folder)

# Alice deleted her note: it's aside, waiting to be purged.
world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Database.start()
  File.rm_rf!(folder)
  for {blob, data} <- blobs, do: Explore.Bucket.put("#{aside}/#{blob}", data)

  record = %{state: "deleted", moved: true, artifacts: [note], owner: "users/alice", by: "users/alice", at: 0, title: "7"}
  Explore.Bucket.put("network/own/soft-delete/items/i1", JSON.encode!(record))
end

# The artifacts of the item, at its name or aside, that are there in part.
parts = fn ->
  for prefix <- [note, aside],
      there = Enum.count(blobs, fn {blob, _} -> Explore.Bucket.get("#{prefix}/#{blob}") end),
      there not in [0, map_size(blobs)],
      do: "#{there} of #{map_size(blobs)} blobs at #{prefix}"
end

requests = %{
  purge: fn _ -> SoftDelete.call("purge", %{"item" => "i1"}, soft_delete) end,
  backup: fn _ -> Backups.Run.back_up(backups) end
}

cut_short = fn name, slow ->
  %{
    # The server a backup began on cuts it short at any step, as a call cancelled or the server starting again does
    # (either way its process is gone), and backs up again. It takes the backup over at once, lists the bucket on from the last page the one cut
    # short got through in each pass, and finishes with every blob. Cut short again and again, each one carries on from
    # the last, so a backup finishes in about the time it takes uncut plus each start again, however often that is.
    name: name,
    world: fn ->
      world.()
      # More pages, a database's log and snapshot among them, for its second pass.
      # Backups' own database's too, and an image of a container, which a backup leaves out (`Backups.Run`).
      for key <- ~w(users/alice/made/notes/1/text users/alice/made/notes/2/text users/alice/own/notes/log/1 users/alice/own/notes/snapshot/1 network/own/backups/log/1 containers/image.tar),
          do: Explore.Bucket.put(key, key)

      Listings.start()
      Listings.slow(slow)
    end,
    requests: Map.take(requests, [:backup]),
    crashes: 1,
    always: fn run ->
      {listing, asked} = Listings.last_asked()
      walked = Backups.transaction(backups, &Backups.query(&1, "select pass, max(last) as last from walked group by pass", []))
      # One cut short once its list was made is only pruned: it lists nothing.
      made = Backups.transaction(backups, &Backups.query(&1, "select 1 from run where made = 1", [])) != []
      got_to = Map.new(walked, &{&1["pass"], &1["last"]})
      Listings.start()
      # Starting again takes a while.
      Explore.jump(60_000)
      carried = if run.results.backup == :cut, do: Backups.Run.back_up(backups), else: elem(run.results.backup, 1)
      kept = with %{name: name} <- carried, do: for(blob <- JSON.decode!(File.read!(Path.join([folder, "backups", name])))["blobs"], do: blob["key"])
      # What an app is changing is left out of a backup (`Backups.Run`).
      {:ok, changing, _} = OneCore.Hooks.collect("backups.changing", %{}, {nil, "network"})
      changing = changing |> Map.values() |> List.flatten()
      blobs = for blob <- Explore.Bucket.list_all(""), not String.starts_with?(blob, ["cache/", "containers/", "network/own/backups/" | changing]), do: blob

      cond do
        not is_map(carried) -> "the backup wasn't carried on: #{inspect(carried)}"
        run.results.backup == :cut and made and Listings.started() != [] -> "it listed the bucket, where it had made its list: #{inspect(Listings.started())}"
        run.results.backup == :cut and not made and Listings.started() != [got_to["other"], got_to["log"]] -> "it listed from #{inspect(Listings.started())}, not from where the one cut short got to, #{inspect(got_to)}"
        slow and run.results.backup == :cut and not made and asked != nil and got_to[if(listing == 1, do: "other", else: "log")] < asked ->
          "it had listed on from #{inspect(asked)}, but kept it got to #{inspect(got_to)}"

        kept != blobs -> "the backup holds #{inspect(kept)}, not every blob, #{inspect(blobs)}"
        Explore.Bucket.list_all("cache/") != [] -> "the parts of its list are still there: #{inspect(Explore.Bucket.list_all("cache/"))}"
        true -> nil
      end
    end
  }
end

Explore.main([
  %{
    name: "a backup is made while alice's deleted note is purged, then restored",
    world: world,
    requests: requests,
    always: fn run ->
      restored = with {:ok, %{}} <- run.results.backup, do: Backups.Run.restore(nil, "users/alice/")

      cond do
        not match?({:ok, _}, run.results.purge) -> "the purge failed: #{inspect(run.results.purge)}"
        not match?({:ok, _}, run.results.backup) -> "the backup failed: #{inspect(run.results.backup)}"
        (part = parts.()) != [] -> "the restore brought back part of it: #{Enum.join(part, ", ")} (#{inspect(restored.restored)})"
        true -> nil
      end
    end
  },
  %{
    # A backup alone, with its server stopping at any step and the bucket losing a call: with the purge at once too,
    # every interleaving is more than an hour's. One that stopped, or raised as the bucket didn't answer, made no backup.
    name: "a backup stops partway or loses a call, then restored",
    world: world,
    requests: Map.take(requests, [:backup]),
    crashes: 1,
    loses: 1,
    always: fn run ->
      if match?({:ok, %{}}, run.results.backup), do: Backups.Run.restore(nil, "users/alice/")

      cond do
        run.results.backup != :cut and not match?({_, _}, run.results.backup) -> "the backup ended #{inspect(run.results.backup)}"
        (part = parts.()) != [] -> "the restore brought back part of it: #{Enum.join(part, ", ")}"
        true -> nil
      end
    end
  },
  cut_short.("a backup cut short at any step is carried on by its server, and finishes whole", false),
  # Each page of its listing a minute, as a big bucket's is when its blobs are read, so each is kept (`Backups.Run`'s `@flush`):
  # what the listing had got past when it was cut short is what the next carries on from.
  cut_short.("a backup that takes a minute a page, cut short at any step, carries on from the last page it listed past", true),
  %{
    # Backups' own database isn't backed up, so after a restore it's empty while the storage holds every backup. A
    # backup then, cut short at any step and carried on, reads the storage's record back first: it sends nothing the
    # storage has, and prunes no object the backups before it hold, however long after them it is.
    name: "a backup with no record of the storage, as after a restore, reads it back and sends and removes nothing",
    world: fn ->
      world.()
      %{} = Backups.Run.back_up(backups)
      # The schedule `schedule` kept in the storage, which the database it was set in doesn't have after a restore.
      Backups.Destination.put(Backups.Destination.open(), "settings/every", "week")
      Explore.Database.start()
      Explore.jump(2 * 3_600_000)
    end,
    requests: Map.take(requests, [:backup]),
    crashes: 1,
    always: fn run ->
      objects = fn -> for file <- Path.wildcard(Path.join(folder, "objects/*")), into: MapSet.new(), do: Path.basename(file) end
      before = objects.()
      Explore.jump(60_000)
      carried = if run.results.backup == :cut, do: Backups.Run.back_up(backups), else: elem(run.results.backup, 1)
      lists = Path.wildcard(Path.join(folder, "backups/*"))
      every = Backups.transaction(backups, &Backups.query(&1, "select value from settings where name = 'every'", []))
      held = for list <- lists, blob <- JSON.decode!(File.read!(list))["blobs"], into: MapSet.new(), do: blob["object"]

      cond do
        not is_map(carried) -> "the backup failed: #{inspect(carried)}"
        length(lists) < 2 -> "the storage holds #{length(lists)} backups, not both"
        every != [%{"value" => "week"}] -> "the schedule wasn't read back from the storage: #{inspect(every)}"
        not MapSet.subset?(objects.(), before) -> "it sent again what the storage had: #{inspect(MapSet.difference(objects.(), before))}"
        not MapSet.subset?(held, objects.()) -> "it removed objects its backups hold: #{inspect(MapSet.difference(held, objects.()))}"
        true -> nil
      end
    end
  },
  %{
    # A check of the newest backup, cut short at any step, is carried on by the next, which reads back only what the
    # first didn't and says the backup holds every object it should, as it was sent.
    name: "a check cut short at any step is carried on, and reads the backup whole",
    world: fn ->
      world.()
      %{} = Backups.Run.back_up(backups)
    end,
    requests: %{check: fn _ -> Backups.Run.check(backups) end},
    crashes: 1,
    always: fn run ->
      checked = if run.results.check == :cut, do: Backups.Run.check(backups), else: elem(run.results.check, 1)
      objects = Backups.transaction(backups, &Backups.query(&1, "select count(*) as n from objects", []))
      left = Backups.transaction(backups, &Backups.query(&1, "select count(*) as n from checked", []))
      bytes = folder |> Path.join("objects/**") |> Path.wildcard() |> Enum.reject(&File.dir?/1) |> Enum.sum_by(&File.stat!(&1).size)

      cond do
        not match?(%{objects: _}, checked) -> "the check ended #{inspect(checked)}"
        checked.objects != hd(objects)["n"] -> "it read #{checked.objects} objects back, not #{hd(objects)["n"]}"
        checked.bytes != bytes -> "it read #{checked.bytes} bytes back, not #{bytes}"
        hd(left)["n"] != 0 -> "what it read is still kept: #{hd(left)["n"]}"
        true -> nil
      end
    end
  }
])
