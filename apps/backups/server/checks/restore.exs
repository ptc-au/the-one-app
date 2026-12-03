# A restore never brings back part of something that was being erased: `elixir apps/backups/server/checks/restore.exs`.
# It runs the real `Backups.Run` backing up to a destination, a folder here, while the real `SoftDelete` purges an item, in every interleaving
# the bucket could take their calls (`tooling/explore`), then restores what the backup holds of it, and
# checks each artifact of the item came back whole or not at all.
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
  def open(_call, destination), do: %{destination: destination}
  def put(%{destination: %{"folder" => folder}}, name, data), do: write(folder, name, data)
  def put_file(%{destination: %{"folder" => folder}}, name, path), do: write(folder, name, File.read!(path))
  def get(%{destination: %{"folder" => folder}}, name), do: with({:ok, data} <- File.read(Path.join(folder, name)), do: data)
  def get_file(%{destination: %{"folder" => folder}}, name, path), do: if(File.cp(Path.join(folder, name), path) == :ok, do: :ok)
  def remove(%{destination: %{"folder" => folder}}, name), do: File.rm(Path.join(folder, name)) && :ok

  def digest(%{destination: %{"folder" => folder}}, name) do
    file = Path.join(folder, name)
    if File.exists?(file), do: {File.stat!(file).size, Backups.Run.digest_file(file)}
  end

  def list(%{destination: %{"folder" => folder}}, prefix) do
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
backups = %{app: "backups", actor: nil, subject: "network", server: "s1", forwarded: false}
folder = Path.join(System.tmp_dir!(), "restore-check-#{System.pid()}")
disk = %{"id" => "d1", "name" => "Disk", "folder" => folder}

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
  backup: fn _ -> Backups.Run.back_up(backups, disk) end
}

Explore.main([
  %{
    name: "a backup is made while alice's deleted note is purged, then restored",
    world: world,
    requests: requests,
    always: fn run ->
      restored = with {:ok, %{}} <- run.results.backup, do: Backups.Run.restore(backups, disk, nil, "users/alice/")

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
      if match?({:ok, %{}}, run.results.backup), do: Backups.Run.restore(backups, disk, nil, "users/alice/")

      cond do
        run.results.backup != :cut and not match?({_, _}, run.results.backup) -> "the backup ended #{inspect(run.results.backup)}"
        (part = parts.()) != [] -> "the restore brought back part of it: #{Enum.join(part, ", ")}"
        true -> nil
      end
    end
  }
])
