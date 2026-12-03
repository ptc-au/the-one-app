# A call holding the latest version of its app, read without asking `OneCore.Apps` (`OneCore.Apps.View`), while deploys
# replace it, in every interleaving: `elixir core/server/checks/view.exs`.
#
# `View.held/3` and `View.put/2` are run unchanged. What they ask of `OneCore.Apps.LoadedVersion` is its rule, ours:
# a hold of a version that isn't loaded is refused, and one nobody holds or has installed is unloaded. Of every run:
# - each call runs on a version that's loaded, from its hold till it lets go;
# - each call reads the view at most once more than it's replaced meanwhile, so a refused hold is never of the view
#   that's there now.
#
# `MUTANT=<name>` runs it on a changed `view.ex`, and each must say BROKEN, or this check can't tell:
# - `let-go-first`: what the view no longer runs is let go of before the new view is put, so a call reads the view
#   that names what was let go, again and again, till it's put;
# - `no-read-again`: a refused hold is the call's answer, so a call that began as a deploy landed fails.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])

mutants = %{
  "let-go-first" =>
    {"    if get() != view, do: :persistent_term.put(@key, view)\n    let_go.()\n",
     "    let_go.()\n    if get() != view, do: :persistent_term.put(@key, view)\n"},
  "no-read-again" => {"{:error, _let_go} -> held(read, pick, hold)", "{:error, _let_go} = refused -> refused"}
}

view = File.read!(Path.join(root, "core/server/lib/one_core/apps/view.ex"))

view =
  case System.get_env("MUTANT", "") do
    "" ->
      view

    name ->
      {from, to} = Map.fetch!(mutants, name)
      if not String.contains?(view, from), do: raise("#{name}'s code isn't in view.ex any more: #{from}")
      String.replace(view, from, to)
  end

Code.compile_string(view)
alias OneCore.Apps.View

# Version 1 runs, installed for its owner: each version is a row, `{version, installed?, holds}`.
world = fn ->
  if :ets.whereis(:loaded) != :undefined, do: :ets.delete(:loaded)
  :ets.new(:loaded, [:named_table, :public])
  :ets.insert(:loaded, {1, true, 0})
  View.put(%{v: 1}, fn -> :ok end)
end

# One nobody holds or has installed is unloaded.
used = fn
  {_v, false, 0} = row -> :ets.delete(:loaded, elem(row, 0))
  row -> :ets.insert(:loaded, row)
end

hold = fn [v] ->
  Explore.step("hold #{v}", {:write, :loaded})

  case :ets.lookup(:loaded, v) do
    [{^v, installed, holds}] ->
      used.({v, installed, holds + 1})
      :ok

    [] ->
      {:error, "#{v} isn't loaded here"}
  end
end

release = fn v ->
  Explore.step("release #{v}", {:write, :loaded})
  [{^v, installed, holds}] = :ets.lookup(:loaded, v)
  used.({v, installed, holds - 1})
end

# A deploy of version `v`, as a sync has it run (`OneCore.Apps.published/2`): loaded and held by whoever loaded it,
# the view put, and then it's installed in place of the one before, and the loader lets go of it.
deploy = fn v ->
  Explore.step("load #{v}", {:write, :loaded})
  :ets.insert(:loaded, {v, false, 1})
  Explore.step("publish #{v}", {:write, :view})

  View.put(%{v: v}, fn ->
    Explore.step("install #{v}", {:write, :loaded})
    [{^v, false, holds}] = :ets.lookup(:loaded, v)
    used.({v, true, holds - 1})
    [{old, true, held}] = :ets.lookup(:loaded, v - 1)
    used.({old, false, held})
    # Its answer, which comes back after it's done.
    Explore.step("installed #{v}")
  end)
end

# A call: it reads the view and holds what it names, runs on it, and lets go. One that reads the view more often than
# it could have been replaced raises, as it would go on forever.
call = fn deploys ->
  read = fn ->
    Explore.step("read the view", {:read, :view})
    reads = Process.put(:reads, (Process.get(:reads) || 0) + 1) || 0
    if reads > deploys, do: raise("read the view #{reads + 1} times, where it was replaced #{deploys} times")
    View.get()
  end

  case View.held(read, &{:ok, [&1.v], &1.v}, hold) do
    {:ok, v} ->
      Explore.step("run on #{v}", {:read, :loaded})
      loaded = :ets.member(:loaded, v)
      release.(v)
      {v, loaded}

    refused ->
      refused
  end
end

ran = fn run ->
  Enum.find_value(run.results, fn
    {who, {:ok, {_v, true}}} when who != :deploy -> nil
    {:deploy, _} -> nil
    {who, {:ok, {v, false}}} -> "#{who} ran on #{v}, which wasn't loaded"
    {who, other} -> "#{who} didn't run: #{inspect(other)}"
  end)
end

Explore.main([
  %{
    name: "a deploy while two calls begin",
    world: world,
    requests: %{deploy: fn _ -> deploy.(2) end, a: fn _ -> call.(1) end, b: fn _ -> call.(1) end},
    always: ran
  },
  %{
    name: "two deploys, one after the other, while a call begins",
    world: world,
    requests: %{deploy: fn _ -> deploy.(2) && deploy.(3) end, a: fn _ -> call.(2) end},
    always: ran
  }
])
