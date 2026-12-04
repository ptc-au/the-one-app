# An event's webhook deliveries and the apps hooking into it, in every interleaving: `elixir core/server/checks/events.exs`.
#
# An app emits an event that a webhook is subscribed to and two apps hook into (`OneCore.Events.emit/3`, `emit/4`),
# beside the database's timer trying again what's due (`redeliver/1`), over the model checker's bucket and its SQLite
# fake for the app's database, with the database's own timers (`Database.Timers`), and with a server stopping at
# any step, the internet losing a send or its answer, and a hook raising. After each interleaving, every event kept was
# received and told to each app hooking into it, or is still to be, with the database's timer set no later than a
# minute after it's due and an alarm no later than that, so it's done again; none was sent or told twice where nothing
# failed; and no hook, nor send, was waited for by
# the call that emitted the event, as one that's slow, or never answers, is a step that goes last (`deliver/1`, the
# app's sender).
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# The server's clock, which `Database.Timers` tells of each alarm it writes.
defmodule OneCore.Jobs do
  def armed(_key), do: :ok
  def none?(_prefix), do: false
end

# What `OneCore.Events` asks of the rest of One Core, as a network with one app that has the event answers it.
defmodule OneCore.Call do
  defstruct [:app, :actor, :subject, :own]
  def app(_call, "database"), do: Database
end

defmodule OneCore.Apps do
  def running(_subject), do: %{"agent-board" => %{events: [%{name: "message_posted", inputs: %{}, outputs: %{}}]}}
end

# The apps hooking into it: what each was told, by the event's data. Telling one is a step, at which its hook may
# raise (`:dropped`), or be told and its answer lost (`:lost`), as a server stopping or a timeout does.
defmodule OneCore.Hooks do
  @apps [{"users/alice", "bridge"}, {"users/alice", "notifications"}]
  def apps, do: @apps
  def hooking("agent-board.message_posted", "users/alice"), do: @apps

  def observe({_at, app}, _name, data, _principal) do
    case Explore.step("tell #{app} #{data["body"]}", {:write, {:hook, app}}, true) do
      :dropped ->
        {:error, "#{app} raised"}

      move ->
        held(app, data["body"])
        :ets.insert(Explore.Database, {{:told, app, data["body"]}})
        :ets.update_counter(Explore.Database, {:times, app, data["body"]}, 1, {{:times, app, data["body"]}, 0})
        if move == :lost, do: {:error, "#{app} didn't answer within 10 seconds"}, else: :ok
    end
  end

  # An app told an event, or a send made, while the call that emitted it hadn't answered: it waited for the hook.
  def held(who, body) do
    if body != nil and not :ets.member(Explore.Database, {:answered, body}), do: :ets.insert(Explore.Database, {{:held, who, body}})
  end

  # As main told them before `observe/4`: each app in turn, from memory, what one raised raised.
  def observe(name, data, {_actor, subject} = principal) do
    for installed <- hooking(name, subject), do: :ok = observe(installed, name, data, principal)
    :ok
  end
end

# The receiver: a send is one step, which the internet may lose on the way (`:dropped`) or lose the answer of
# (`:lost`), as it does. It's named by the event's cursor, as its id is random.
defmodule OneCore.Events.Webhook do
  def send(subscription, id, body) do
    case Explore.step("send #{JSON.decode!(body)["cursor"]} to #{subscription["id"]}", {:write, :receiver}, true) do
      :dropped ->
        {:error, "the connection was lost"}

      move ->
        OneCore.Hooks.held("the send to #{subscription["id"]}", JSON.decode!(body)["data"]["body"])
        :ets.insert(Explore.Database, {{:received, JSON.decode!(body)["cursor"]}, id})
        :ets.update_counter(Explore.Database, {:times, :receiver, id}, 1, {{:times, :receiver, id}, 0})
        if move == :lost, do: {:error, "the answer was lost"}, else: :ok
    end
  end
end

# The app's database, as `Database` is: the model checker's fake, with its timers set as `Database.Timers` does.
defmodule Database do
  @alarms "users/alice/alarms/users/alice/agent-board/"
  def alarms, do: @alarms
  def transaction(_call, fun), do: Database.Timers.transaction(&Explore.Database.transaction(nil, [], &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(db, tool, inputs, at, every \\ nil), do: Database.Timers.set(db, tool, inputs, at, every)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/json.ex apps/database/server/database/timers.ex core/server/lib/one_core/events/sender.ex
                 core/server/lib/one_core/events.ex),
      do: Code.require_file(file, root)
end)

{:ok, _} = Task.Supervisor.start_link(name: OneCore.Asks)
{:ok, _} = Registry.start_link(keys: :unique, name: OneCore.Events.Sender.Registry)
{:ok, _} = DynamicSupervisor.start_link(name: OneCore.Events.Sender.Supervisor)
call = struct(OneCore.Call, app: "agent-board", actor: "users/alice", subject: "users/alice", own: %{prefix: "users/alice/agent-board/"})
secret = "whsec_" <> Base.encode64(:binary.copy("k", 32))
rows = &Explore.Database.query(nil, &1, &2)

subscription = %{
  "id" => "sub_1",
  "actor" => "users/alice",
  "name" => "agent-board.message_posted",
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
      Database.query(db, "create table events_hooks (seq integer not null, installed text not null, app text not null, name text not null, data text not null, actor text, subject text not null, tries integer not null, at integer not null, primary key (seq, installed, app))")
      # Main's, where an event was kept for the apps hooking into it before `events_hooks`.
      Database.query(db, "create table events_untold (seq integer primary key, name text not null, data text not null, actor text, subject text not null)")
      Database.query(db, "create table posts (body text)")
      columns = Map.keys(subscription)
      Database.query(db, "insert into events_subscriptions (#{Enum.join(columns, ", ")}) values (#{Enum.map_join(columns, ", ", fn _ -> "?" end)})", Enum.map(columns, &subscription[&1]))

      if pending do
        Database.query(db, "insert into events_log (seq, at, name, occurrence) values (1, 0, 'agent-board.message_posted', '{}')")
        Database.query(db, "insert into events_outbox (id, subscription, body, tries, at) values ('msg_0', 'sub_1', ?, 0, 0)", [JSON.encode!(%{"cursor" => "ev_1"})])
        Database.timer(db, "events/deliver", %{}, 0)
      end
    end)
  end
end

# What's wrong with what was kept and sent, or nil.
lost = fn run ->
  received = for [cursor] <- :ets.match(Explore.Database, {{:received, :"$1"}, :_}), do: cursor
  kept = for %{"seq" => seq} <- rows.("select seq from events_log", []), do: "ev_#{seq}"
  outbox = rows.("select o.at, l.seq from events_outbox o, events_log l where o.body like '%\"ev_' || l.seq || '\"%'", [])
  pending = for %{"seq" => seq} <- outbox, do: "ev_#{seq}"
  first = with [%{"at" => at}] <- rows.("select min(at) as at from (select at from events_outbox union all select at from events_hooks)", []), do: at
  timer = with [%{"at" => at}] <- rows.("select at from database_timers where job = 'events/deliver {}'", []), do: at

  alarms =
    for key <- Explore.Bucket.list_all(Database.alarms()),
        do: key |> String.replace_prefix(Database.alarms(), "") |> Integer.parse() |> elem(0)

  # What each app hooking into an event kept must hear of: told, or still to be. The model checker's clock stands still, so
  # whatever's due is due a minute after now at the latest.
  happened = for %{"occurrence" => kept} <- rows.("select occurrence from events_log", []), body = JSON.decode!(kept)["data"]["body"], body != nil, do: body
  told = for [app, body] <- :ets.match(Explore.Database, {{:told, :"$1", :"$2"}}), do: {app, body}
  hooks = for %{"app" => app, "data" => data} <- rows.("select app, data from events_hooks", []), do: {app, JSON.decode!(data)["body"]}
  untold = for %{"data" => data} <- rows.("select data from events_untold", []), {_at, app} <- OneCore.Hooks.apps(), do: {app, JSON.decode!(data)["body"]}
  now = div(System.system_time(:millisecond), 1000)

  held = :ets.match(Explore.Database, {{:held, :"$1", :"$2"}})
  # At least once, so twice only where a server stopped or the internet lost something: two tries never take one at once.
  faulted = Enum.any?(run.trace, &(&1 =~ ~r/, (cut|dropped|lost|late|twice)$/))
  twice = for [who, what, times] <- :ets.match(Explore.Database, {{:times, :"$1", :"$2"}, :"$3"}), times > 1, do: {who, what, times}

  cond do
    not faulted and twice != [] ->
      {who, what, times} = hd(twice)
      "#{if who == :receiver, do: "the receiver was sent #{what}", else: "#{who} was told #{what}"} #{times} times, with nothing failing"

    held != [] -> "#{hd(hd(held))} was told #{List.last(hd(held))} before the call that emitted it answered: it waited for the hook"

    missing = Enum.find(for(body <- happened, {_at, app} <- OneCore.Hooks.apps(), do: {app, body}), &(&1 not in told and &1 not in hooks and &1 not in untold)) ->
      "#{elem(missing, 1)} was kept, and #{elem(missing, 0)}, which hooks into it, wasn't told it, nor will be"

    (hooks != [] or untold != []) and (timer == nil or timer > max(first || now, now) + 60) ->
      "#{inspect(hooks ++ untold)} are yet to be told, and the timer is at #{inspect(timer)}"

    missing = Enum.find(kept, &(&1 not in received and &1 not in pending)) -> "#{missing} was kept, never received, and isn't in the outbox"
    first && (timer == nil or timer > max(first, now + 60)) -> "the first delivery or hook is at #{first} and the timer at #{inspect(timer)}"
    first && not Enum.any?(alarms, &(&1 <= timer)) -> "the timer is at #{timer} and the alarms at #{inspect(alarms)}: nothing fires it"
    true -> nil
  end
end

# What a call has answered: nothing it does after is waiting for a hook or a send.
answered = &:ets.insert(Explore.Database, {{:answered, &1}})

emit = fn _world ->
  OneCore.Events.emit(call, "message_posted", %{"body" => "hello"})
  answered.("hello")
end

# An app keeps a change and its event in one transaction, then has what it implies told (`emit/4`).
change = fn _world ->
  Database.transaction(call, fn db ->
    Database.query(db, "insert into posts (body) values ('kept')")
    OneCore.Events.emit(call, "message_posted", %{"body" => "kept"}, db)
  end)

  OneCore.Events.deliver(call)
  answered.("kept")
end

Logger.configure(level: :critical)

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
    name: "an event emitted as the timer sends an earlier one again, with nothing failing",
    world: world.(true),
    requests: %{emit: emit, timer: fn _world -> OneCore.Events.redeliver(call) end},
    crashes: 0,
    loses: 0,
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
