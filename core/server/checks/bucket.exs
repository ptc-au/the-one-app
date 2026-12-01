# The bucket's conditional writes, checked in every interleaving its calls could take, with the internet losing a write on
# its way or its answer after it landed: `elixir core/server/checks/bucket.exs`. It runs One Core's own `Bucket` over
# the model checker's bucket (`core/server/checks/explore/bucket.ex`), which keeps the assumptions in `assumptions.exs`
# and no more.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex),
      do: Code.require_file(file, root)
end)

world = fn blobs ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    for {key, data} <- blobs, do: Explore.Bucket.put(key, data)
  end
end

said = fn run, answer -> Enum.count(run.results, fn {_who, result} -> match?(^answer, result) end) end
# A request that raised, or whose server stopped, may have changed it or not: it was told nothing.
unsure = fn run -> Enum.count(run.results, &match?({_who, r} when r == :cut or elem(r, 0) == :raised, &1)) end

# Adds one to the count at `count`, as an app's `Bucket.update` changes what's there.
add = fn _world -> OneCore.Bucket.update("count", &Integer.to_string(String.to_integer(&1) + 1)) end

Explore.main([
  %{
    # Two servers write the same bytes where there's nothing, as two claims or two log entries could be, and the
    # internet loses one of them.
    name: "two servers write the same bytes where there's none, and one write is lost",
    world: world.([]),
    requests: %{a: fn _ -> OneCore.Bucket.write("claim", "same") end, b: fn _ -> OneCore.Bucket.write("claim", "same") end},
    crashes: 1,
    loses: 1,
    always: fn run -> if said.(run, {:ok, :ok}) > 1, do: "both servers were told they wrote it, where only one write can" end
  },
  %{
    # A write lands, and its answer is lost: it's sent again, and refused, as its own first send got there. Or the
    # server stops, and answers nothing.
    name: "a write whose answer is lost",
    world: world.([]),
    requests: %{a: fn _ -> OneCore.Bucket.write("claim", "mine") end},
    crashes: 1,
    loses: 1,
    always: fn run -> if run.results.a not in [{:ok, :ok}, :cut], do: "a write that landed was answered #{inspect(run.results.a)}" end
  },
  %{
    # Two servers each add one to a count, and the internet loses one request: a server told it added one did, once.
    name: "two servers add one each to a count, and one request is lost",
    world: world.([{"count", "0"}]),
    requests: %{a: add, b: add},
    crashes: 1,
    loses: 1,
    always: fn run ->
      count = String.to_integer(Explore.Bucket.get("count"))
      told = said.(run, {:ok, :ok})

      cond do
        count < told -> "#{told} servers were told they added one, and the count is #{count}"
        count > told + unsure.(run) -> "the count is #{count}, though #{told} were told they added one and the rest raised or stopped"
        true -> nil
      end
    end
  }
])
