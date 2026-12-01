# A transfer cut short, finished by asking again: `elixir apps/permissions/server/checks/transfer.exs`. It runs the
# real `Permissions` over the model checker's bucket and database (`tooling/explore`), with the server stopping
# at any step of the move, then asks again with nothing stopping, and checks the artifact ends up moved whole.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# What `Permissions` asks of One Core beyond the bucket, as a network of one app that hooks the move answers it.
defmodule OneCore.Call do
  def app(_call, "database"), do: Explore.Database
  def tool(_call, "notifications", "send", _inputs), do: %{}
  def tool(_call, "sign-in", "everyone", _inputs), do: %{"people" => [%{"who" => "users/alice"}, %{"who" => "users/bob"}]}
end

defmodule OneCore.Apps do
  def running(_owner), do: %{"notes" => %{hooks: ["permissions.transferred"]}}
end

defmodule OneCore.Hooks do
  # Each app that hooks the move hears it: one step, as the apps are asked across the network.
  def collect("permissions.transferred", about, _principal) do
    Explore.step("permissions.transferred")
    :ets.insert(Explore.Database, {{:heard, about["to"]}, true})
    {:ok, %{}, %{}}
  end
end

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/user.ex
           apps/permissions/server/permissions.ex),
      do: Code.require_file(file, root)
end)

alice = %{actor: "users/alice", subject: "users/alice"}
bob = %{actor: "users/bob", subject: "users/bob"}
note = "users/alice/made/notes/7"
blobs = %{"text" => "Buy milk", "title" => "Shopping"}

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Database.start()
  for {blob, data} <- blobs, do: Explore.Bucket.put("#{note}/#{blob}", data)
  Permissions.call("group", %{"name" => "Smiths"}, alice)
  # Alice asks to give it to Bob, which waits for him to accept it.
  Permissions.call("transfer", %{"artifact" => note, "to" => "users/bob"}, alice)
end

# What's wrong with the artifact as it's left, having been moved to `now`, or nil where it's moved whole.
moved = fn now ->
  rows = &Explore.Database.query(nil, &1, &2)

  cond do
    Enum.any?(blobs, fn {blob, _} -> Explore.Bucket.get("#{note}/#{blob}") end) -> "a blob still at #{note}"
    Enum.any?(blobs, fn {blob, data} -> Explore.Bucket.get("#{now}/#{blob}") != data end) -> "a blob that isn't at #{now}"
    rows.("select new from moved where old = ?", [note]) != [%{"new" => now}] -> "#{note} doesn't say it went to #{now}"
    rows.("select 1 from tuples where artifact = ?", [note]) != [] -> "tuples still name #{note}"
    :ets.lookup(Explore.Database, {:heard, now}) == [] -> "the apps that hook the move never heard it"
    rows.("select 1 from sqlite_master where name = 'moving'", []) != [] and rows.("select 1 from moving", []) != [] -> "a move left begun"
    true -> nil
  end
end

# `who` asks for a move, the server stops at any step of it, and they ask again with nothing stopping.
cut_short = fn name, who, ask, now ->
  %{
    name: name,
    world: world,
    requests: %{who => fn _ -> ask.() end},
    crashes: 1,
    loses: 1,
    always: fn run ->
      asked_again = if run.results[who] == :cut, do: (try do ask.() && nil rescue error -> Exception.message(error) end)

      cond do
        match?({:raised, _}, run.results[who]) -> "the move was refused: #{elem(run.results[who], 1)}"
        asked_again -> "asking again after it was cut short was refused: #{asked_again}"
        why = moved.(now) -> "it ended with #{why}"
        true -> nil
      end
    end
  }
end

Explore.main([
  cut_short.(
    "alice moves a note to her group, and the server stops partway",
    :alice,
    fn -> Permissions.call("transfer", %{"artifact" => note, "to" => "groups/smiths"}, alice) end,
    "groups/smiths/made/notes/7"
  ),
  cut_short.(
    "bob accepts the note alice gave him, and the server stops partway",
    :bob,
    fn -> Permissions.call("accept", %{"artifact" => note}, bob) end,
    "users/bob/made/notes/7"
  )
])
