# A prune never removes an object a kept backup holds: `elixir apps/backups/server/checks/prune.exs`.
# It runs the real `Backups.Run` backing up to the storage, a folder here, after backups made over days, as blobs
# changed, went and came back as they were (an object held by backups apart, not in a row), so the next retires some.
# That backup is cut short at any step and carried on by its server, or taken over by another, in every interleaving
# (`tooling/explore`). Then every object a kept backup holds is in the storage and recorded, and what's recorded is
# what they hold; an object sent but not recorded as the backup was cut short is left until it's an hour old, and
# the next backup after that removes it. The same holds where the database never recorded which backups hold what,
# as before it did, which the backup reads back from their lists first.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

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

# The network's storage, as a folder: what `Backups.Destination` is to a bucket of S3-compatible storage, each object
# modified when the model checker's clock says, and each request to it a step, where a backup may be cut short: by its
# folder, since an object's name is random, and an object sent by what's in it.
defmodule Backups.Destination do
  def open, do: %{folder: System.fetch_env!("PRUNE_CHECK_FOLDER")}
  def put(%{folder: folder}, name, data), do: write(folder, name, data)
  def put_file(%{folder: folder}, name, path), do: write(folder, name, File.read!(path))

  def get(%{folder: folder}, name) do
    Explore.step("storage get #{Path.dirname(name)}/", {:read, {:storage, Path.dirname(name)}})
    with({:ok, data} <- File.read(Path.join(folder, name)), do: data, else: (_ -> nil))
  end

  def get_file(%{folder: folder}, name, path) do
    Explore.step("storage get #{Path.dirname(name)}/", {:read, {:storage, Path.dirname(name)}})
    if File.cp(Path.join(folder, name), path) == :ok, do: :ok
  end

  def remove(%{folder: folder}, names) do
    for name <- names do
      Explore.step("storage remove #{Path.dirname(name)}/", {:write, {:storage, Path.dirname(name)}})
      File.rm(Path.join(folder, name))
    end

    :ok
  end

  def list(%{folder: folder}, prefix) do
    Explore.step("storage list #{prefix}", nil)

    for file <- Path.wildcard(Path.join(folder, "**")) |> Enum.sort(),
        File.regular?(file),
        name = Path.relative_to(file, folder),
        String.starts_with?(name, prefix),
        do: {name, File.stat!(file, time: :posix).mtime * 1000}
  end

  defp write(folder, name, data) do
    # Objects are sent a few at once, each named here by what's in it.
    sent =
      if String.starts_with?(name, "objects/"),
        do: "objects/" <> String.slice(Base.encode16(:crypto.hash(:sha256, data), case: :lower), 0, 8),
        else: name

    Explore.step("storage put #{sent}", {:write, {:storage, sent}})
    file = Path.join(folder, name)
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, data)
    File.touch!(file, div(System.os_time(:millisecond), 1000))
  end
end

defmodule OneCore.Hooks do
  def collect("backups.changing", _about, _principal), do: {:ok, %{}, %{}}
end

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex
           apps/backups/server/backups.ex apps/backups/server/backups/list.ex apps/backups/server/backups/run.ex),
      do: Code.require_file(file, root)
end)

folder = Path.join(System.tmp_dir!(), "prune-check-#{System.pid()}")
System.put_env("PRUNE_CHECK_FOLDER", folder)

backups = fn server ->
  %{
    app: "backups",
    own: struct(OneCore.Artifact, prefix: "network/own/backups/"),
    actor: nil,
    subject: "network",
    server: server,
    forwarded: false
  }
end

s1 = backups.("s1")
hour = 3_600_000

# Backups made over days: a and b, then b changed and c added two hours on, then b back as it was and c gone two hours
# after that (b's first object is held by the first and third, not the second). Three days on, a has changed, so the
# next backup sends it, and retires the first two where they're of the same day as the third.
world = fn forget? ->
  fn ->
    Explore.Bucket.start()
    Explore.Database.start()
    File.rm_rf!(folder)

    for {blobs, gone} <- [{%{"a" => "A1", "b" => "B1"}, []}, {%{"b" => "B2", "c" => "C1"}, []}, {%{"b" => "B1"}, ["c"]}] do
      for {key, data} <- blobs, do: Explore.Bucket.put("users/alice/made/#{key}", data)
      for key <- gone, do: :ets.delete(Explore.Bucket, {:blob, "users/alice/made/#{key}"})
      %{} = Backups.Run.back_up(s1)
      Explore.jump(2 * hour)
    end

    Explore.jump(3 * 24 * hour)
    Explore.Bucket.put("users/alice/made/a", "A2")

    # As before which backups hold what was recorded.
    if forget? do
      Backups.transaction(s1, fn db ->
        Backups.query(db, "delete from held", [])
        Backups.query(db, "delete from settings where name in ('held', 'cut')", [])
      end)
    end
  end
end

objects = fn ->
  for file <- Path.wildcard(Path.join(folder, "objects/*")), into: MapSet.new(), do: Path.basename(file)
end

lists = fn -> Path.wildcard(Path.join(folder, "backups/*")) end

held = fn ->
  for list <- lists.(), blob <- JSON.decode!(File.read!(list))["blobs"], into: MapSet.new(), do: blob["object"]
end

recorded = fn ->
  for row <- Explore.Database.query(nil, "select object from objects"), into: MapSet.new(), do: row["object"]
end

# What's wrong with the storage after a backup, if anything: `orphans?` whether objects nothing records may be there.
wrong = fn orphans? ->
  {objects, held, recorded} = {objects.(), held.(), recorded.()}

  cond do
    not MapSet.subset?(held, objects) ->
      "it removed objects a kept backup holds: #{inspect(MapSet.difference(held, objects))}"

    recorded != held ->
      "what's recorded isn't what the kept backups hold: #{inspect(recorded)}, not #{inspect(held)}"

    not orphans? and objects != held ->
      "objects no kept backup holds are still there: #{inspect(MapSet.difference(objects, held))}"

    true ->
      nil
  end
end

# After the backup, cut short or not and carried on by `carry`, the storage holds what its kept backups hold, and
# orphans only where it was cut short; and the next backup over an hour on leaves only what they hold.
always = fn carry ->
  fn run ->
    Explore.jump(60_000)
    carried = if run.results.backup == :cut, do: carry.(), else: elem(run.results.backup, 1)

    first =
      cond do
        not is_map(carried) -> "the backup wasn't carried on: #{inspect(carried)}"
        length(lists.()) != 2 -> "the storage holds #{length(lists.())} backups, not the two kept"
        true -> wrong.(run.results.backup == :cut)
      end

    first ||
      (
        Explore.jump(2 * hour)
        next = Backups.Run.back_up(s1)
        if is_map(next), do: wrong.(false), else: "the next backup failed: #{inspect(next)}"
      )
  end
end

# Another server backs up: it takes over the backup that was cut short, as one that saw it say nothing for a minute
# does, or makes one where it was cut short before it was under way.
take_over = fn ->
  s2 = backups.("s2")

  with :running <- Backups.Run.back_up(s2) do
    Explore.jump(60_000)
    Backups.Run.back_up(s2)
  end
end

scenarios =
  for forget? <- [false, true] do
    as = if forget?, do: ", where which backups hold what was never recorded", else: ""

    [
      %{
        name:
          "a backup that retires two, cut short at any step and carried on by its server, removes nothing a kept one holds#{as}",
        world: world.(forget?),
        requests: %{backup: fn _ -> Backups.Run.back_up(s1) end},
        crashes: 1,
        always: always.(fn -> Backups.Run.back_up(s1) end)
      },
      %{
        name:
          "a backup that retires two, cut short at any step and taken over by another server, removes nothing a kept one holds#{as}",
        world: world.(forget?),
        requests: %{backup: fn _ -> Backups.Run.back_up(s1) end},
        crashes: 1,
        always: always.(take_over)
      }
    ]
  end

Explore.main(List.flatten(scenarios))
