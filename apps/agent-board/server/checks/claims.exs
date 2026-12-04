# A task's claims, and schedules, in every interleaving: `elixir apps/agent-board/server/checks/claims.exs`.
#
# Two agents claim one task and complete it, while a server's clock passes the first one's lease, as a clock running
# fast does: no doc bounds how far one runs from another, so a lease may lapse at any step (`checks/assumptions.exs`). It
# runs the real `AgentBoard` and `OneCore.Events` over the model checker's SQLite fake for its database, with the database's
# own timers (`Database.Timers`), and a server may stop at any step. After each interleaving, at most one agent
# completed it, and an agent's completion was refused only where another had claimed it since: the claim's number (`epoch`)
# decides, as a fencing token does, never a clock. And always: a lease or a schedule has the database's timer set no
# later than it, with an alarm no later than that; and each event a change implies (a task completed, ready, a reply
# posted) was kept with it, and told the apps hooking into it, or is still to be, with the timer set within a minute;
# and a file in the bucket is a message's, or kept to be removed with the timer set within a minute, as one whose message
# was deleted is.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}, {:ex_json_schema, "~> 0.11"}])

# The server's clock, which `Database.Timers` tells of each alarm it writes.
defmodule OneCore.Jobs do
  def armed(_key), do: :ok
  def none?(_prefix), do: false
end

# What Agent Board asks of One Core, as a network of one person with Agent Board answers it.
defmodule OneCore.Call do
  defstruct [:actor, :subject, :app, :own]
  def app(_call, "database"), do: Database
  def app(_call, "notifications"), do: Notifications
  def changed(_call), do: :ok
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

defmodule OneCore.Apps do
  @events ~w(message_posted task_ready task_completed task_blocked message_edited message_deleted)
  def running(_subject), do: %{"agent-board" => %{events: for(name <- @events, do: %{name: name})}}
end

# An app hooking into Agent Board's events: what it was told, by the event and the id it's about.
defmodule OneCore.Hooks do
  def hooking(_name, _subject), do: [{"users/alice", "notifications"}]

  def observe(_installed, name, data, _principal) do
    :ets.insert(Explore.Database, {{:told, name, data["id"]}})
    :ok
  end
end

# The bucket's files: removing one is a step, which a server may stop before.
defmodule OneCore.Artifact do
  def remove(_artifact, name) do
    Explore.step("remove #{name}", {:write, {:file, name}})
    :ets.delete(Explore.Database, {:file, name})
    :ok
  end
end

defmodule Notifications do
  def send(_call, _notification), do: :ok
end

# Agent Board's database, as `Database` is: the model checker's fake, with its timers set as `Database.Timers` does.
defmodule Database do
  @alarms "users/alice/alarms/users/alice/agent-board/"
  def alarms, do: @alarms
  def transaction(call, fun), do: transaction(call, AgentBoard.Store.schema(), fun)
  def transaction(_call, schema, fun), do: Database.Timers.transaction(&Explore.Database.transaction(nil, schema, &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(call_or_db, tool, inputs, at, every \\ nil)
  def timer(%OneCore.Call{} = call, tool, inputs, at, every), do: transaction(call, &Database.Timers.set(&1, tool, inputs, at, every))
  def timer(db, tool, inputs, at, every), do: Database.Timers.set(db, tool, inputs, at, every)
end

# What tells an app's events once its call answered is a process of its own (`OneCore.Events.Sender`), which
# `core/server/checks/events.exs` checks; here it's the request itself, as the model checker's interleavings are the
# requests'.
defmodule OneCore.Events.Sender do
  def wake(call), do: OneCore.Events.redeliver(call)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/json.ex apps/database/server/database/timers.ex core/server/lib/one_core/events.ex
                 apps/agent-board/server/agent_board/store.ex apps/agent-board/server/agent_board.ex),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)

call = struct(OneCore.Call, actor: "users/alice", subject: "users/alice", app: "agent-board")
rows = &Explore.Database.query(nil, &1, &2)

# A world with a task and one that needs it, and what `more` adds.
world = fn more ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()

    Explore.once(fn ->
      Database.transaction(call, fn db -> Database.query(db, Database.Timers.table()) end)
      %{id: id} = AgentBoard.call("task_create", %{"channel" => "work", "body" => "Do it", "profile" => "owner"}, call)
      %{id: after_it} = AgentBoard.call("task_create", %{"channel" => "work", "body" => "Then this", "profile" => "owner", "needs" => [id]}, call)
      :ets.insert(Explore.Database, [{:task, id}, {:after, after_it}])
      more.()
    end)
  end
end

task = fn -> :ets.lookup_element(Explore.Database, :task, 2) end

# A message with a file attached, as `attach` leaves it.
attached = fn ->
  %{id: id} = AgentBoard.call("post", %{"channel" => "work", "body" => "A picture", "profile" => "owner"}, call)

  Database.transaction(call, fn db ->
    Database.query(db, "insert into attachments (id, message_id, blob, name, mime_type, size, created_at) values ('a1', ?, 'files/a.png', 'a.png', 'image/png', 1, '2026-01-01')", [id])
  end)

  :ets.insert(Explore.Database, [{:message, id}, {{:file, "files/a.png"}}])
end

# What's wrong with the files a deleted message leaves, or nil: each file in the bucket is attached to a message, or
# kept to be removed with Agent Board's timer set within a minute.
files = fn ->
  bucket = for [name] <- :ets.match(Explore.Database, {{:file, :"$1"}}), do: name
  attachments = for %{"blob" => blob} <- rows.("select blob from attachments", []), do: blob
  kept = if rows.("select 1 from sqlite_master where name = 'removed_files'", []) != [], do: for(%{"blob" => blob} <- rows.("select blob from removed_files", []), do: blob), else: []
  timer = Enum.find_value(rows.("select at from database_timers where job = 'tick_schedules {}'", []), & &1["at"])

  cond do
    leftover = Enum.find(bucket, &(&1 not in attachments and &1 not in kept)) -> "#{leftover} is in the bucket, no message's, and nothing will remove it"
    kept != [] and (timer == nil or timer > System.system_time(:second) + 61) -> "#{inspect(kept)} are still to be removed, and Agent Board's timer is at #{inspect(timer)}"
    true -> nil
  end
end

# An agent claims the task, and completes it if that's given to it.
agent = fn profile ->
  fn _world ->
    case AgentBoard.call("task_claim", %{"id" => task.(), "profile" => profile}, call) do
      %{epoch: epoch, token: token} ->
        AgentBoard.call("task_complete", %{"id" => task.(), "result" => profile, "epoch" => epoch, "token" => token, "profile" => profile}, call)

      refused ->
        refused
    end
  end
end

# A server's clock passes the lease: one step, as any clock may at any moment. Then the database's timer has Agent Board
# write that it ran out, as it does once it's due.
clock = fn _world ->
  Explore.step("clock passes the lease", {:write, {Explore.Database}})
  Explore.jump(:timer.hours(2))
  AgentBoard.call("tick_schedules", %{}, call)
end

now = fn -> System.system_time(:second) end

# What's wrong with the timers and events Agent Board keeps, or nil.
kept = fn ->
  [%{"at" => first}] =
    rows.("select min(at) as at from (select min(lease_until) as at from tasks where state = 'claimed' and lease_until is not null union all select min(next_run_at) from schedules where failed is null)", [])

  at = fn job -> Enum.find_value(rows.("select at from database_timers where job = ?", [job]), & &1["at"]) end
  timer = at.("tick_schedules {}")
  told = at.("events/deliver {}")
  alarms = for key <- Explore.Bucket.list_all(Database.alarms()), do: key |> String.replace_prefix(Database.alarms(), "") |> Integer.parse() |> elem(0)
  log = for %{"occurrence" => o} <- rows.("select occurrence from events_log", []), do: (o = JSON.decode!(o); {o["name"], o["data"]["id"]})
  untold = for %{"name" => name, "data" => data} <- rows.("select name, data from events_hooks", []), do: {name, JSON.decode!(data)["id"]}
  heard = for [name, id] <- :ets.match(Explore.Database, {{:told, :"$1", :"$2"}}), do: {name, id}
  messages = for %{"id" => id} <- rows.("select id from messages", []), do: {"agent-board.message_posted", id}
  completed = for %{"root_id" => id} <- rows.("select root_id from tasks where state = 'completed'", []), do: {"agent-board.task_completed", id}
  first_timer = Enum.min([timer, told] |> Enum.reject(&is_nil/1), fn -> nil end)

  cond do
    first && (timer == nil or timer * 1000 < first - 999) -> "the first lease or schedule is at #{first} ms and Agent Board's timer at #{inspect(timer)} s"
    missing = Enum.find(messages ++ completed, &(&1 not in log)) -> "#{inspect(missing)} happened, and no event of it was kept"
    missing = Enum.find(log, &(&1 not in heard and &1 not in untold)) -> "#{inspect(missing)} was kept, never told, and isn't to be"
    untold != [] and (told == nil or told > now.() + 60) -> "#{inspect(untold)} are still to be told, and the timer is at #{inspect(told)}"
    first_timer && not Enum.any?(alarms, &(&1 <= first_timer)) -> "the timer is at #{first_timer} and the alarms are at #{inspect(alarms)}: nothing fires it"
    true -> nil
  end
end

# A schedule made, as the tick runs.
schedule = fn _world -> AgentBoard.call("schedule_create", %{"target" => "work", "body" => "Standup", "in_seconds" => 60, "every_seconds" => 3600, "profile" => "owner"}, call) end
tick = fn _world ->
  Explore.step("clock passes two minutes", {:write, {Explore.Database}})
  Explore.jump(:timer.minutes(2))
  AgentBoard.call("tick_schedules", %{}, call)
end

Explore.main([
  %{
    name: "two agents claim and complete one task as a clock passes the first's lease",
    world: world.(fn -> nil end),
    requests: %{a: agent.("a"), b: agent.("b"), clock: clock},
    crashes: 1,
    loses: 1,
    always: fn run ->
      completed = for {who, %{state: "completed"}} <- run.results, do: who
      [%{"claim_epoch" => epoch}] = rows.("select claim_epoch from tasks where root_id = ?", [task.()])

      refused =
        for {who, {:raised, "claim_lost" <> _ = why}} <- run.results, do: {who, why}

      cond do
        length(completed) > 1 -> "both agents completed it"
        # Each claim takes the next epoch: an agent refused where no other claimed after it lost its work to a clock.
        refused != [] and epoch < 2 -> "#{inspect(refused)}, though no other agent claimed it"
        true -> kept.()
      end
    end
  },
  %{
    name: "a schedule made as the tick runs, and an agent claims the task",
    world: world.(fn -> nil end),
    requests: %{schedule: schedule, tick: tick, a: agent.("a")},
    crashes: 1,
    loses: 1,
    always: fn _run -> kept.() end
  },
  %{
    name: "a message with a file deleted, as the tick runs",
    world: world.(attached),
    requests: %{delete: fn _world -> AgentBoard.call("delete", %{"id" => :ets.lookup_element(Explore.Database, :message, 2), "profile" => "owner"}, call) end, tick: tick},
    crashes: 1,
    loses: 1,
    always: fn _run -> files.() || kept.() end
  }
])
