# An app's timers and their alarms, in every order: `elixir apps/database/server/checks/timers.exs`.
#
# Transactions that set, move and take away timers run beside a schedule's call removing the alarms that are due
# (`Database.Timers.reconcile/2`), over the explorer's bucket and its SQLite stand-in for the database
# (`tooling/explore`), with a server stopping partway and the bucket losing a call. After each order, while
# the database has a timer, an alarm must be there no later than the first one, or nothing would ever fire it.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# What `Database.Timers` asks of its database, as the explorer's stand-in answers it.
defmodule Database do
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 apps/database/server/database/timers.ex),
      do: Code.require_file(file, root)
end)

alias Database.Timers

prefix = "users/alice/alarms/users/alice/board/"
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

scenarios = [
  %{
    # Board's lease lapsed at 100 and its alarm fired; as the schedule's call removes it, a new claim's lease is set
    # for 150 and a schedule moved to 40.
    name: "a timer set earlier and another later as a schedule's call removes the alarm that fired",
    world: world.([{"lease", 100}], [100], 100),
    requests: %{claim: set.("lease", 150), schedule: set.("tick", 40), fired: reconcile},
    crashes: 1,
    loses: 1,
    # Every order, with a stop and a lost call, is about five minutes; two switches, a minute and a half.
    switches: 1,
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
    # Every order, with a stop and a lost call, is about an hour; two switches, seven minutes.
    switches: 1,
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
  }
]

Explore.main(scenarios)
