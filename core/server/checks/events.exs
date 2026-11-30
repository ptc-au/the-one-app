# An event's webhook deliveries, in every order: `elixir core/server/checks/events.exs`.
#
# An app emits an event that a webhook is subscribed to (`OneCore.Events.emit/3`), beside the database's timer trying
# again a delivery that's due (`redeliver/1`), over the explorer's bucket and its SQLite stand-in for the app's
# database, with the database's own timers (`Database.Timers`), and with a server stopping at any step and the
# internet losing a send or its answer. After each order, every event kept was received, or is still in the outbox
# with the database's timer set no later than it and an alarm no later than that, so it's sent again.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# What `OneCore.Events` asks of the rest of One Core, as a network with one app that has the event answers it.
defmodule OneCore.Call do
  defstruct [:app, :actor, :subject]
  def app(_call, "database"), do: Database
end

defmodule OneCore.Apps do
  def running(_subject), do: %{"board" => %{events: [%{name: "message_posted", inputs: %{}, outputs: %{}}]}}
end

# The apps hooking into it: what they were told, by the event's data.
defmodule OneCore.Hooks do
  def observe(_name, data, _principal), do: :ets.insert(Explore.Database, {{:told, data["body"]}})
end

# The receiver: a send is one step, which the internet may lose on the way (`:dropped`) or lose the answer of
# (`:lost`), as it does. It's named by the event's cursor, as its id is random.
defmodule OneCore.Events.Webhook do
  def send(subscription, id, body) do
    case Explore.step("send #{JSON.decode!(body)["cursor"]} to #{subscription["id"]}", {:write, :receiver}, true) do
      :dropped ->
        {:error, "the connection was lost"}

      move ->
        :ets.insert(Explore.Database, {{:received, JSON.decode!(body)["cursor"]}, id})
        if move == :lost, do: {:error, "the answer was lost"}, else: :ok
    end
  end
end

# The app's database, as `Database` is: the explorer's stand-in, with its timers set as `Database.Timers` does.
defmodule Database do
  @alarms "users/alice/alarms/users/alice/board/"
  def alarms, do: @alarms
  def transaction(_call, fun), do: Database.Timers.transaction(&Explore.Database.transaction(nil, [], &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(db, tool, inputs, at, every \\ nil), do: Database.Timers.set(db, tool, inputs, at, every)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/json.ex apps/database/server/database/timers.ex core/server/lib/one_core/events.ex),
      do: Code.require_file(file, root)
end)

{:ok, _} = Task.Supervisor.start_link(name: OneCore.Asks)
call = struct(OneCore.Call, app: "board", actor: "users/alice", subject: "users/alice")
secret = "whsec_" <> Base.encode64(:binary.copy("k", 32))
rows = &Explore.Database.query(nil, &1, &2)

subscription = %{
  "id" => "sub_1",
  "actor" => "users/alice",
  "name" => "board.message_posted",
  "url" => "https://example.com/hook",
  "secret" => secret,
  "arguments" => "{}",
  "cursor" => 0,
  "active" => 1
}

# A world where the webhook is subscribed, and, with `pending`, an earlier event's delivery is in the outbox and due,
# its timer and alarm set.
world = fn pending ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()

    Database.transaction(call, fn db ->
      # The tables, as `OneCore.Events` makes them.
      Database.query(db, "create table events_log (seq integer primary key, at integer not null, name text not null, occurrence text not null)")
      Database.query(db, "create table events_subscriptions (id text primary key, actor text, name text not null, url text not null, secret text not null, previous_secret text, previous_until integer, arguments text not null, expires_at integer, cursor integer not null, active integer not null, last_delivery_at integer, last_error text, failed_since integer)")
      Database.query(db, Database.Timers.table())
      Database.query(db, "create table events_outbox (id text primary key, subscription text not null, body text not null, tries integer not null, at integer not null)")
      Database.query(db, "create table events_untold (seq integer primary key, name text not null, data text not null, actor text, subject text not null)")
      Database.query(db, "create table posts (body text)")
      columns = Map.keys(subscription)
      Database.query(db, "insert into events_subscriptions (#{Enum.join(columns, ", ")}) values (#{Enum.map_join(columns, ", ", fn _ -> "?" end)})", Enum.map(columns, &subscription[&1]))

      if pending do
        Database.query(db, "insert into events_log (seq, at, name, occurrence) values (1, 0, 'board.message_posted', '{}')")
        Database.query(db, "insert into events_outbox (id, subscription, body, tries, at) values ('msg_0', 'sub_1', ?, 0, 0)", [JSON.encode!(%{"cursor" => "ev_1"})])
        Database.timer(db, "events/deliver", %{}, 0)
      end
    end)
  end
end

# What's wrong with what was kept and sent, or nil.
lost = fn _run ->
  received = for [cursor] <- :ets.match(Explore.Database, {{:received, :"$1"}, :_}), do: cursor
  kept = for %{"seq" => seq} <- rows.("select seq from events_log", []), do: "ev_#{seq}"
  outbox = rows.("select o.at, l.seq from events_outbox o, events_log l where o.body like '%\"ev_' || l.seq || '\"%'", [])
  pending = for %{"seq" => seq} <- outbox, do: "ev_#{seq}"
  first = with [%{"at" => at}] <- rows.("select min(at) as at from events_outbox", []), do: at
  timer = with [%{"at" => at}] <- rows.("select at from database_timers where job = 'events/deliver {}'", []), do: at

  alarms =
    for key <- Explore.Bucket.list_all(Database.alarms()),
        do: key |> String.replace_prefix(Database.alarms(), "") |> Integer.parse() |> elem(0)

  # What the app kept with its event, which the apps hooking into it must hear of (`emit/4`).
  posted = for %{"body" => body} <- rows.("select body from posts", []), do: body
  told = for [body] <- :ets.match(Explore.Database, {{:told, :"$1"}}), do: body
  untold = for %{"data" => data} <- rows.("select data from events_untold", []), do: JSON.decode!(data)["body"]

  cond do
    missing = Enum.find(posted, &(&1 not in told and &1 not in untold)) -> "the app kept #{missing}, and no app hooking into it was told, nor will be"
    untold != [] and (timer == nil or timer > 1_767_225_660) -> "#{inspect(untold)} are yet to be told, and the timer is at #{inspect(timer)}"
    missing = Enum.find(kept, &(&1 not in received and &1 not in pending)) -> "#{missing} was kept, never received, and isn't in the outbox"
    first && (timer == nil or timer > first) -> "the outbox's first delivery is at #{first} and its timer at #{inspect(timer)}"
    first && not Enum.any?(alarms, &(&1 <= timer)) -> "the timer is at #{timer} and the alarms at #{inspect(alarms)}: nothing fires it"
    true -> nil
  end
end

emit = fn _world -> OneCore.Events.emit(call, "message_posted", %{"body" => "hello"}) end

# An app keeps a change and its event in one transaction, then has what it implies told (`emit/4`).
change = fn _world ->
  Database.transaction(call, fn db ->
    Database.query(db, "insert into posts (body) values ('kept')")
    OneCore.Events.emit(call, "message_posted", %{"body" => "kept"}, db)
  end)

  OneCore.Events.redeliver(call)
end

Explore.main([
  %{
    name: "an event emitted to a webhook, with a server stopping at any step",
    world: world.(false),
    requests: %{emit: emit},
    crashes: 1,
    loses: 1,
    always: lost
  },
  %{
    name: "an event emitted as the timer sends an earlier one again",
    world: world.(true),
    requests: %{emit: emit, timer: fn _world -> OneCore.Events.redeliver(call) end},
    crashes: 1,
    loses: 1,
    always: lost
  },
  %{
    name: "a change kept with its event, as the timer runs",
    world: world.(false),
    requests: %{change: change, timer: fn _world -> OneCore.Events.redeliver(call) end},
    crashes: 1,
    loses: 1,
    always: lost
  }
])
