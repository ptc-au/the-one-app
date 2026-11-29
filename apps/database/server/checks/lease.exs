# A database's lease, checked two ways: `elixir apps/database/server/checks/lease.exs`.
#
# 1. Two servers that each think they may write the log's next entry, the one holding the lease committing a
#    transaction and one that couldn't reach it taking the lease over, in every order the bucket could take their
#    calls, with the internet losing one and a server stopping partway. It runs `Database.Log` and
#    `Database.Lease.Rules` on One Core's own `Artifact` and `Bucket`, over the explorer's bucket
#    (`tooling/explore/explore.ex`).
# 2. Whether a copy answers only what's still the database, by `Rules.proved?/2` and `Rules.wait/3`, for every time,
#    on a grid, that the server losing the lease last saw the log's next entry free, the other took it and began
#    reading the log, and the first answered, with each server's clocks at a speed and a jump.
Mix.install([{:fuse, "~> 2.5"}])
root = Path.expand("../../../..", __DIR__)

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/lib/one_core/artifact.ex
           tooling/explore/explore.ex apps/database/server/database/log.ex apps/database/server/database/lease/rules.ex),
      do: Code.require_file(file, root)
end)

alias Database.{Log, Lease.Rules}

artifact = struct(OneCore.Artifact, prefix: "users/alice/made/notes/db/")
entry = fn number -> with(data when is_binary(data) <- Explore.Bucket.get(artifact.prefix <> "log/" <> String.pad_leading("#{number}", 16, "0")), do: :erlang.binary_to_term(data)) end
commit = %{server: "h1", size: 1, pages: [{1, "a page"}]}

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: "h1"}))
end

# The holder logs a transaction's write as entry 2, and the transaction is answered only if that's `:ok`.
holder = fn _world -> Log.write(artifact, 2, commit) end

# A server that couldn't reach the holder reads what it logged after entry 1, takes the lease if that's nothing, and
# reads the log again: it holds the lease where the log names it. Only entry 2 is read (`Log.since/2` reads it
# first, then 32 more at once, which are none here), so the explorer has one step for each.
taker = fn _world ->
  entries = List.wrap(Log.entry(artifact, 2))

  case Rules.taken(entries, "h1", :unanswered, "h2", true, false, nil) do
    :take ->
      Log.write(artifact, 2, %{server: "h2"})
      Rules.found(Log.entry(artifact, 2), "h2", true)

    other ->
      other
  end
end

results =
  Explore.explore(%{
    name: "the holder logs a write as another server takes the lease",
    world: world,
    requests: %{h1: holder, h2: taker},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        run.results[:h1] == {:ok, :ok} and run.results[:h2] == {:ok, :hold} -> "both servers hold the lease at entry 2"
        run.results[:h1] == {:ok, :ok} and entry.(2) != commit -> "a write was answered that isn't the log's entry 2: #{inspect(entry.(2))}"
        run.results[:h2] == {:ok, :hold} and entry.(2) != %{server: "h2"} -> "h2 holds the lease the log doesn't give it"
        true -> nil
      end
    end
  })

# Part 2. Times are in ms: on a 50 ms grid over the first 3 s for when h1 looked, h2 took and h2 began, and every 10 ms
# after for when each wrote and answered. h1 last saw entry 2 free at `seen` (when that look began), before h2's
# take of it landed at `landed`; h2 began reading the log that names it at `began`, after that, and writes once its
# monotonic clock has passed `Rules.wait/3` since; h1 answers from its copy at `answered` if `Rules.proved?/2` says so.
# A copy answered after h2's first write landed answered what's no longer the database. Each clock is a speed and a
# jump at `at`: `{speed, jump, at}`, the system clock also going on through a sleep the monotonic one stops for.
clock = fn {speed, jump, at} -> fn t -> trunc(t * speed + if(t >= at, do: jump, else: 0)) end end
grid = for t <- 0..3_000//50, do: t
wait = Rules.wait([%{server: "h1"}, %{server: "h2"}], 0, "h2")

stale = fn h1_monotonic, h1_system, h2_monotonic ->
  Enum.find_value(grid, fn seen ->
    Enum.find_value(grid, fn landed ->
      Enum.find_value(grid, fn began ->
        if seen < landed and landed <= began do
          wrote = Enum.find(began..20_000//10, &(h2_monotonic.(&1) >= h2_monotonic.(began) + wait))
          proved = {h1_monotonic.(seen), h1_system.(seen)}
          answered = Enum.find((wrote + 10)..(wrote + 2_000)//10, &Rules.proved?(proved, {h1_monotonic.(&1), h1_system.(&1)}))
          if answered, do: "h1 saw it free at #{seen} ms, h2 took it at #{landed} and wrote at #{wrote}, and h1 answered from its copy at #{answered}"
        end
      end)
    end)
  end)
end

steady = {1.0, 0, 0}

clocks = [
  {"both clocks steady", steady, steady, steady},
  {"h1's system clock jumps back 3 s", steady, {1.0, -3000, 2000}, steady},
  {"h1's system clock jumps ahead 3 s", steady, {1.0, 3000, 2000}, steady},
  {"h1 sleeps 6 s: its monotonic clock stops, its system clock goes on", {1.0, -6000, 3000}, steady, steady},
  {"h1's monotonic clock runs 1% slow (Erlang's no-time-warp bound)", {0.99, 0, 0}, steady, steady},
  {"h1's monotonic clock runs 20% slow", {0.8, 0, 0}, {0.8, 0, 0}, steady},
  {"h1's clocks run 25% slow", {0.75, 0, 0}, {0.75, 0, 0}, steady},
  {"h2's monotonic clock runs 30% fast", steady, steady, {1.3, 0, 0}}
]

swept =
  for {name, h1_monotonic, h1_system, h2_monotonic} <- clocks do
    {name, stale.(clock.(h1_monotonic), clock.(h1_system), clock.(h2_monotonic))}
  end

{orders, broken} = results
IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} the holder logs a write as another server takes the lease: #{orders} orders")
for {rule, run} <- broken, do: IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

for {name, why} <- swept, do: IO.puts("#{if why, do: "STALE ", else: "ok    "} #{name}#{if why, do: ": " <> why}")

# Clocks a quarter apart in speed are outside what any doc promises (`checks/promises.exs`): a stale answer there is
# the outside world's free move, said here, not a failure of this check.
promised = Enum.reject(swept, fn {name, _} -> name =~ ~r/20% slow|25% slow|30% fast/ end)
System.halt(if broken != %{} or Enum.any?(promised, &elem(&1, 1)), do: 1, else: 0)
