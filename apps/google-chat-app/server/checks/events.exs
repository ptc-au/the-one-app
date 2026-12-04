# A message posted in a watched space, as Pub/Sub pushes it, in every interleaving:
# `elixir apps/google-chat-app/server/checks/events.exs`.
#
# Pub/Sub pushes one event twice, as it may (`pubsub-at-least-once`, `apps/agent-board-google-chat/server/checks/assumptions.exs`),
# to two servers at once, which run the real `GoogleChatApp.webhook/2` and `OneCore.Events` over the model checker's
# SQLite fake for the app's database, with its own timers, and a server may stop at any step. A push answered 200 is
# never sent again; any other is (`pubsub-push-ack`). After each interleaving, it was kept as one event at most, and
# the app hooking into it (Agent Board Google Chat Sync) was told it, or will be (the timer set), or its push wasn't
# answered 200, so Pub/Sub sends it again.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

# The server's clock, which `Database.Timers` tells of each alarm it writes.
defmodule OneCore.Jobs do
  def armed(_key), do: :ok
  def none?(_prefix), do: false
end

defmodule OneCore.Call do
  defstruct [:actor, :subject, :for, :app, :caller]
  def app(_call, "database"), do: Database
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

defmodule OneCore.Apps do
  def running(_subject), do: %{"google-chat-app" => %{events: [%{name: "message_created"}]}}
end

# The app hooking into it: each time it's told, by the message.
defmodule OneCore.Hooks do
  def hooking(_name, _subject), do: [{"network", "agent-board-google-chat"}]

  def observe(_installed, _name, data, _principal) do
    :ets.update_counter(Explore.Database, {:told, data["message"]}, 1, {{:told, data["message"]}, 0})
    :ok
  end
end

defmodule Database do
  @alarms "network/alarms/network/google-chat-app/"
  def alarms, do: @alarms
  def transaction(call, fun), do: transaction(call, GoogleChatApp.Store.schema(), fun)
  def transaction(_call, schema, fun, _options \\ []), do: Database.Timers.transaction(&Explore.Database.transaction(nil, schema, &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(db, tool, inputs, at, every \\ nil), do: Database.Timers.set(db, tool, inputs, at, every)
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
                 apps/google-chat-app/server/google_chat_app/store.ex apps/google-chat-app/server/google_chat_app/api.ex
                 apps/google-chat-app/server/google_chat_app.ex),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)
call = struct(OneCore.Call, actor: nil, subject: "network", for: "network", app: "google-chat-app")
rows = &Explore.Database.query(nil, &1, &2)
message = "spaces/S/messages/m1"

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Database.start()

  Explore.once(fn ->
    GoogleChatApp.Store.transaction(call, fn db ->
      GoogleChatApp.Store.query(db, Database.Timers.table())
      GoogleChatApp.Store.query(db, "insert into subscriptions (space, name, created_at, caught_up_to) values ('spaces/S', 'subscriptions/s1', '2026-01-01', '2026-01-01T00:00:00Z')")
      GoogleChatApp.Store.query(db, "insert into watchers (space, owner) values ('spaces/S', 'users/alice')")
    end)
  end)
end

event = %{"message" => %{"name" => message, "text" => "hi", "sender" => %{"name" => "users/1", "type" => "HUMAN"}, "space" => %{"name" => "spaces/S"}}}

push = %{
  method: "POST",
  name: "events",
  body:
    JSON.encode!(%{
      "message" => %{
        "data" => Base.encode64(JSON.encode!(event)),
        "messageId" => "p1",
        "attributes" => %{"ce-type" => "google.workspace.chat.message.v1.created", "ce-id" => "e1", "ce-source" => "//workspaceevents.googleapis.com/subscriptions/s1"}
      }
    })
}

pushed = fn _world -> GoogleChatApp.webhook(call, push) end

always = fn run ->
  told = Enum.find_value(:ets.lookup(Explore.Database, {:told, message}), 0, &elem(&1, 1))
  # Kept by `OneCore.Events`, which makes its tables as it first keeps one.
  untold = if rows.("select 1 from sqlite_master where name = 'events_hooks'", []) != [], do: rows.("select seq from events_hooks", []), else: []
  # What's told is told at least once, so twice where a server stops between telling it and its answer (`events-hooks`):
  # what mustn't be twice is the event.
  kept = if rows.("select 1 from sqlite_master where name = 'events_log'", []) != [], do: length(rows.("select seq from events_log", [])), else: 0
  timer = Enum.find_value(rows.("select at from database_timers where job = 'events/deliver {}'", []), & &1["at"])
  answered = for {_who, {:ok, {:ok, %{status: 200}}}} <- run.results, do: true

  cond do
    kept > 1 -> "it was kept as #{kept} events"
    untold != [] and timer == nil -> "it's still to be told, and no timer is set"
    told == 0 and untold == [] and answered != [] -> "a push of it was answered 200, and nobody was or will be told it"
    true -> nil
  end
end

Explore.main([
  %{
    name: "Pub/Sub pushes one event twice, to two servers",
    world: world,
    requests: %{a: pushed, b: pushed},
    crashes: 1,
    loses: 1,
    always: always
  }
])
