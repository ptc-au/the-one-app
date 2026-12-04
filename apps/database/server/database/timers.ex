defmodule Database.Timers do
  @moduledoc """
  An app's timers (`Database.timer/5`), kept in its database, and the alarms that have One Core's clock fire them
  (`OneCore.Jobs`): keys `<prefix><due>-<id>`, which the clock lists, under whose data it is, each minute or when one is known to be due.

  Whatever order a transaction, the bucket's calls and a server stopping take, while the database has a timer there's
  an alarm no later than the first one, so none is left with nothing to fire it, and no clock decides that. An alarm
  that's early is only a wasted look: it fires, finds nothing due, and goes.

  - The database says how early an alarm is sure to be there, `armed` in `database_alarm`. A transaction that leaves
    its first timer earlier than that isn't committed: an alarm for it is written first, with an id of its own, and the
    transaction is run again, which says so (`transaction/4`).
  - Alarms are removed only once they're due, by `reconcile/2`, as a schedule's call does: it lists them, reads when
    the first timer is, writes an alarm for that where none is, and removes those before it. Its transaction counts
    in `epoch` that it's removing them, so a transaction whose alarm was written before it is run again, writing
    another (`R2's DeleteObject takes no condition`, `core/server/checks/assumptions.exs`).

  `reconcile/2` lists the alarms unless the network's active server knows there are none (`OneCore.Jobs.none?/1`): where
  it wrongly thinks so, an alarm that's early is left until it fires, and one at the first timer is written again.

  Checked in every interleaving with a server stopping and the bucket losing a call: `apps/database/server/checks/timers.exs`.
  """

  @doc false
  def table,
    do: "create table if not exists database_timers (job text primary key, tool text not null, inputs text not null, at integer not null, every integer) without rowid"

  @alarm "create table if not exists database_alarm (id integer primary key, armed integer, epoch integer not null)"

  defmodule Unarmed do
    @moduledoc false
    # A transaction that left its first timer earlier than any alarm the database is sure of, at `at`, which wasn't
    # committed: `epoch` is how many times alarms had been removed as it read.
    defexception [:at, :epoch]

    @impl true
    def message(%{at: at}), do: "no alarm is set for the timer at #{at}"
  end

  @doc """
  In a transaction, sets the app's `tool` to be called with `inputs` at `at`, in seconds since 1970, and with `every`
  every that many seconds after, or with `at` nil, takes it away (`Database.timer/5`).
  """
  def set(db, tool, inputs, at, every) do
    job = "#{tool} #{JSON.encode!(inputs)}"
    Database.query(db, table())

    if at do
      Database.query(
        db,
        "insert into database_timers (job, tool, inputs, at, every) values (?, ?, ?, ?, ?) on conflict (job) do update set at = excluded.at, every = excluded.every",
        [job, tool, JSON.encode!(inputs), at, every]
      )
    else
      Database.query(db, "delete from database_timers where job = ?", [job])
    end

    Process.put(__MODULE__, true)
    :ok
  end

  @doc """
  In a transaction, the app's scheduled `jobs` and its timers that are due at `now`, each `{job, at, called}`: its name
  here, the time it was due at, and what to call. Each is marked as run as it's found, in this same transaction: so
  whichever server holds the lease next finds it run, and it's called once, by the server that found it, even while
  its call runs on after the lease moved or that server stopped. A call cut short, as its server stops, isn't made
  again: a job's next is at its next time, and a timer's at its next `every`, or never.

  A job is due at each whole multiple of its `every` seconds, and the newest of those that passed is the one that's
  made up for. One that's new is first due at the next. A timer is due at its `at` (`Database.timer/5`), and one that
  repeats is next due at the first of its times after `now`.
  """
  def due(db, jobs, now), do: jobs_due(db, jobs, now) ++ timers_due(db, now)

  defp jobs_due(db, jobs, now) do
    Database.query(db, "create table if not exists database_scheduled (job text primary key, fired integer not null) without rowid")
    fired = Map.new(Database.query(db, "select job, fired from database_scheduled"), &{&1["job"], &1["fired"]})

    Enum.flat_map(jobs, fn called ->
      job = "#{called.tool} #{JSON.encode!(called.inputs)}"
      at = div(now, called.every) * called.every

      case fired[job] do
        fired when fired != nil and fired >= at ->
          []

        fired ->
          Database.query(db, "insert into database_scheduled (job, fired) values (?, ?) on conflict (job) do update set fired = excluded.fired", [job, at])
          if fired, do: [{job, at, called}], else: []
      end
    end)
  end

  defp timers_due(db, now) do
    Database.query(db, table())

    for %{"job" => job, "tool" => tool, "inputs" => inputs, "at" => at} <-
          Database.query(db, "select job, tool, inputs, at from database_timers where at <= ?", [now]) do
      Database.query(db, "update database_timers set at = at + every * ((? - at) / every + 1) where job = ? and every is not null", [now, job])
      Database.query(db, "delete from database_timers where job = ? and every is null", [job])
      {"timer " <> job, at, %{tool: tool, inputs: JSON.decode!(inputs)}}
    end
  end

  @doc """
  Runs `fun` in a transaction by `transact`, which runs a function with the database in one. Where `fun` sets a timer
  earlier than any alarm the database is sure of, an alarm under `prefix` is written for it, and it's run again.
  """
  def transaction(transact, prefix, fun, written \\ nil) do
    transact.(fn db ->
      Process.delete(__MODULE__)
      result = fun.(db)
      if Process.delete(__MODULE__), do: armed!(db, written)
      result
    end)
  rescue
    unarmed in Unarmed ->
      transaction(transact, prefix, fun, {write(prefix, unarmed.at), unarmed.epoch})
  end

  # Commits only where an alarm is sure to be there no later than the first timer: one the database said, or the one
  # written for this transaction, where no alarm was removed since it read.
  defp armed!(db, written) do
    first = first(db)
    {armed, epoch} = alarm(db)

    cond do
      first == nil or (armed != nil and armed <= first) -> :ok
      match?({at, ^epoch} when at <= first, written) -> armed(db, elem(written, 0), epoch)
      true -> raise Unarmed, at: first, epoch: epoch
    end
  end

  @doc """
  Leaves the alarms under `prefix` at one no later than the first timer, and none before it, by `transact`, as
  `transaction/4` takes it: a schedule's call does this once what's due was made.
  """
  def reconcile(transact, prefix) do
    # Where the clock knows there's none, none is listed.
    keys = if OneCore.Jobs.none?(prefix), do: [], else: OneCore.Bucket.list(prefix)
    alarms = for key <- keys, do: {key, due(prefix, key)}

    {first, early} =
      transact.(fn db ->
        Database.query(db, table())
        first = first(db)
        early = for {key, due} <- alarms, first == nil or due < first, do: key
        if early != [], do: armed(db, first, elem(alarm(db), 1) + 1)
        {first, early}
      end)

    if first && not Enum.any?(alarms, &(elem(&1, 1) == first)), do: write(prefix, first)
    for key <- early, do: OneCore.Bucket.remove(key)
    :ok
  end

  defp first(db), do: with([%{"first" => first}] <- Database.query(db, "select min(at) as first from database_timers"), do: first)

  defp alarm(db) do
    Database.query(db, @alarm)

    case Database.query(db, "select armed, epoch from database_alarm where id = 0") do
      [%{"armed" => armed, "epoch" => epoch}] -> {armed, epoch}
      [] -> {nil, 0}
    end
  end

  defp armed(db, at, epoch) do
    Database.query(db, @alarm)

    Database.query(
      db,
      "insert into database_alarm (id, armed, epoch) values (0, ?, ?) on conflict (id) do update set armed = excluded.armed, epoch = excluded.epoch",
      [at, epoch]
    )
  end

  # Writes an alarm at `at`, with an id no other has, and gives `at`. The id is `:rand`'s, which a check draws the
  # same in every run. The clock is told, as it looks for alarms only when it knows one is due (`OneCore.Jobs`).
  defp write(prefix, at) do
    key = "#{prefix}#{at}-#{Base.encode16(:rand.bytes(4), case: :lower)}"
    OneCore.Bucket.write(key, "")
    OneCore.Jobs.armed(key)
    at
  end

  defp due(prefix, key) do
    {due, _id} = Integer.parse(String.replace_prefix(key, prefix, ""))
    due
  end
end
