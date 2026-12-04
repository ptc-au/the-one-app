# An app's timers and their alarms, in every interleaving: `elixir apps/database/server/checks/timers.exs`.
#
# Transactions that set, move and take away timers run beside a schedule's call removing the alarms that are due
# (`Database.Timers.reconcile/2`), over the model checker's bucket and its SQLite fake for the database
# (`tooling/explore`), with a server stopping partway and the bucket losing a call. After each interleaving, while
# the database has a timer, an alarm must be there no later than the first one, or nothing would ever fire it.
#
# And two servers' schedule calls, as the lease moves from one to the other, or one stops and starts again, each
# calling what its transaction found due (`Database.Timers.due/3`) and that call running on: no job or timer is called
# twice for the time it was due at. Today's call marked as run only as it ended, which this must fail, as it did on
# 3 Dec when soft-delete's `expire` ran on two servers 18 s apart.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# The server's clock, which `Database.Timers` tells of each alarm it writes.
defmodule OneCore.Jobs do
  def armed(_key), do: :ok
  def none?(_prefix), do: false
end

# What `Database.Timers` asks of its database, as the model checker's fake answers it.
defmodule Database do
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 apps/database/server/database/timers.ex),
      do: Code.require_file(file, root)
end)

alias Database.Timers

prefix = "users/alice/alarms/users/alice/agent-board/"
transact = fn fun -> Explore.Database.transaction(nil, [], fun) end
set = fn job, at -> fn _world -> Timers.transaction(transact, prefix, &Timers.set(&1, job, %{}, at, nil)) end end
reconcile = fn _world -> Timers.reconcile(transact, prefix) end

# A world whose timers are `timers`, `{job, at}`, with an alarm at each of `alarms`, the database sure of `armed`.
world = fn timers, alarms, armed ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()

    Explore.Database.transaction(nil, [], fn db ->
      for {job, at} <- timers, do: Timers.set(db, job, %{}, at, nil)
      Explore.Database.query(db, "create table database_alarm (id integer primary key, armed integer, epoch integer not null)")
      Explore.Database.query(db, "insert into database_alarm (id, armed, epoch) values (0, ?, 0)", [armed])
    end)

    for at <- alarms, do: Explore.Bucket.put("#{prefix}#{at}-0", "")
  end
end

stranded = fn _run ->
  first = with [%{"first" => first}] <- Explore.Database.query(nil, "select min(at) as first from database_timers"), do: first

  dues =
    for key <- Explore.Bucket.list_all(prefix), do: key |> String.replace_prefix(prefix, "") |> Integer.parse() |> elem(0)

  if first && not Enum.any?(dues, &(&1 <= first)),
    do: "the first timer is at #{first} and the alarms are at #{inspect(Enum.sort(dues))}: nothing fires it"
end

# A server's schedule call at `now`: what it finds due is called, each call running on, as it's kept in the bucket
# under `runs/<job> <at>/<server>`.
scheduled = fn server, now ->
  fn _world ->
    jobs = [%{tool: "expire", inputs: %{}, every: 60}]
    due = Explore.Database.transaction(nil, [], &Timers.due(&1, jobs, now))
    for {job, at, _called} <- due, do: Explore.Bucket.put("runs/#{job} #{at}/#{server}", "")
  end
end

# A world where `expire` last ran for 0, and `timers` are set.
ran = fn timers ->
  fn ->
    world.(timers, [], nil).()
    Explore.Database.transaction(nil, [], &Timers.due(&1, [%{tool: "expire", inputs: %{}, every: 60}], 0))
  end
end

twice = fn _run ->
  runs = for key <- Explore.Bucket.list_all("runs/"), do: key |> String.replace_prefix("runs/", "") |> Path.split()

  case for {job, servers} <- Enum.group_by(runs, &hd/1, &List.last/1), length(servers) > 1, do: {job, servers} do
    [] -> nil
    [{job, servers} | _] -> "#{job} was called by #{Enum.join(servers, " and ")}"
  end
end

scenarios = [
  %{
    # Agent Board's lease lapsed at 100 and its alarm fired; as the schedule's call removes it, a new claim's lease is set
    # for 150 and a schedule moved to 40.
    name: "a timer set earlier and another later as a schedule's call removes the alarm that fired",
    world: world.([{"lease", 100}], [100], 100),
    requests: %{claim: set.("lease", 150), schedule: set.("tick", 40), fired: reconcile},
    crashes: 1,
    loses: 1,
    always: stranded
  },
  %{
    # The timer that fired is gone, and as its alarm is removed, another is set for the very time it was due.
    name: "a timer set for the time of the alarm being removed",
    world: world.([], [100], 100),
    requests: %{set: set.("retry", 100), fired: reconcile},
    crashes: 1,
    loses: 1,
    always: stranded
  },
  %{
    name: "two schedule calls at once, as a timer is set earlier than both",
    world: world.([{"lease", 100}], [60, 100], 60),
    requests: %{one: reconcile, other: reconcile, set: set.("tick", 30)},
    crashes: 1,
    loses: 1,
    always: stranded
  },
  %{
    # Timers made before the database said what alarm it's sure of: the first transaction to set one writes one.
    name: "a database with timers and no alarm it's sure of",
    world: world.([{"lease", 100}], [100], nil),
    requests: %{set: set.("lease", 200), fired: reconcile},
    crashes: 1,
    loses: 1,
    always: stranded
  },
  %{
    # The lease moves from one server to the other, or one stops and starts again, as a long call runs on.
    name: "two schedule calls for the same times, as the first's calls run on",
    world: ran.([{"lease", 100}, {"tick", 90}]),
    requests: %{a: scheduled.("a", 120), b: scheduled.("b", 125)},
    crashes: 1,
    loses: 1,
    always: twice
  },
  %{
    name: "a schedule call after the next time",
    world: ran.([]),
    requests: %{a: scheduled.("a", 120), b: scheduled.("b", 185)},
    crashes: 1,
    loses: 1,
    always: twice
  }
]

Explore.main(scenarios)
