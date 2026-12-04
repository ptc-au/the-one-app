# A person watching a space, in every interleaving: `elixir apps/google-chat/server/checks/watch.exs`.
#
# A person watches and stops watching a space from two servers at once, beside their timer's `renew_subscriptions`,
# with the real `GoogleChat` over the model checker's SQLite, one database for each person and one for the network, and a
# fake of Google Workspace Events, Google Chat and Pub/Sub that keeps to
# `apps/agent-board-google-chat/server/checks/assumptions.exs` and nothing more: a subscription is made, renewed and deleted as
# its person by one call each, which the network may lose, hold up or send twice; nothing stops two subscriptions of
# one space; one lapses at its expire time and is gone; an event in a lapse is never sent; and a list says what Google
# holds of the person's as it answers. A server may stop at any step.
#
# After each interleaving, once Pub/Sub has pushed again what wasn't answered 200, and the clock has fired what's due,
# each person's timers and the app's jobs, twice, three hours apart, with Google answering: Google holds
# exactly one subscription of a space while its person watches it, the one the app says, whose events the network
# says to them, and none once they don't; and each message posted in Chat is kept as one event for its watcher, whether
# it came while the space was watched or in a lapse.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:exqlite, "~> 0.43"}])

defmodule OneCore.Call do
  defstruct [:actor, :subject, :for, :app, :caller, :app_artifact]
  def app(_call, "database"), do: Database
  def owns?(_call), do: true

  # What a tool answers, as JSON, the way One Core hands it back.
  def tool(call, "google-account", "request", inputs), do: Google.request(call, inputs)
  def tool(call, "google-chat", tool, inputs), do: GoogleChat.call(tool, inputs, %{call | caller: call.app_artifact}) |> JSON.encode!() |> JSON.decode!()
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

defmodule OneCore.Apps do
  def running(_subject), do: %{"google-chat" => %{events: GoogleChat.events()}}
end

defmodule OneCore.Hooks do
  def hooking(_name, _subject), do: []
end

defmodule OneCore.Events.Sender do
  def wake(_call), do: :ok
end

# Google as `checks/assumptions.exs` has it, each person's subscriptions their own. Each Workspace Events and Chat call
# is one ask the network may lose, hold up or send twice.
defmodule Google do
  @topic "projects/p/topics/t"
  def topic, do: @topic

  # google-account's request, as its person: an answer that isn't a success raises.
  def request(call, inputs) do
    query = for {key, value} <- inputs["query"] || %{}, value not in [nil, ""], do: {key, value}
    uri = URI.parse(inputs["url"])
    method = inputs["method"]
    touches = if method == "GET", do: {:read, :google}, else: {:write, :google}

    case Explore.ask("#{method} #{uri.path}", touches, fn -> done(call.subject, method, uri.path, Map.new(query, fn {k, v} -> {k, to_string(v)} end), inputs["json"]) end) do
      {:ok, {status, body}} when status in 200..299 -> %{"status" => status, "body" => body}
      {:ok, {status, body}} -> raise "Google answered #{status}: #{JSON.encode!(body)}"
      :timeout -> raise "Google didn't answer in time"
    end
  end

  def now, do: System.system_time(:millisecond)
  def iso(ms), do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  # The subscriptions Google holds: one past its expire time is gone (`workspace-events-lifetime`).
  def live, do: for({{:sub, name}, sub} <- :ets.tab2list(:google), sub.expire > now(), do: Map.put(sub, :name, name))
  def live(user, space), do: for(sub <- live(), sub.user == user, sub.space == space, do: sub)

  defp json(sub), do: %{"name" => sub.name, "targetResource" => "//chat.googleapis.com/" <> sub.space, "expireTime" => iso(sub.expire), "state" => "ACTIVE", "notificationEndpoint" => %{"pubsubTopic" => sub.topic}}
  defp found(user, name), do: Enum.find(live(), &(&1.name == name and &1.user == user))

  defp done(user, "POST", "/v1/subscriptions", _query, body) do
    n = :ets.update_counter(:google, :made, 1, {:made, 0})
    name = "subscriptions/s#{n}"
    space = String.replace_prefix(body["targetResource"], "//chat.googleapis.com/", "")
    :ets.insert(:google, {{:sub, name}, %{user: user, space: space, topic: body["notificationEndpoint"]["pubsubTopic"], expire: now() + :timer.hours(4)}})
    {200, %{"done" => true, "response" => json(found(user, name))}}
  end

  defp done(user, "PATCH", "/v1/" <> name, _query, _body) do
    case found(user, name) do
      nil ->
        {404, %{"error" => %{"message" => "Requested entity was not found."}}}

      sub ->
        :ets.insert(:google, {{:sub, name}, %{Map.delete(sub, :name) | expire: now() + :timer.hours(4)}})
        {200, %{"done" => true, "response" => json(found(user, name))}}
    end
  end

  defp done(user, "DELETE", "/v1/" <> name, query, _body) do
    cond do
      found(user, name) -> :ets.delete(:google, {:sub, name}) && {200, %{"done" => true}}
      query["allowMissing"] == "true" -> {200, %{"done" => true}}
      true -> {404, %{"error" => %{"message" => "Requested entity was not found."}}}
    end
  end

  # `filter` is required, with an event type, and may name the target; as a user, it's the subscriptions they
  # authorized the app to make (`workspace-events-list`).
  defp done(user, "GET", "/v1/subscriptions", %{"filter" => filter}, _body) do
    if not (filter =~ ~s(event_types:"google.workspace.chat.message.v1.created")), do: raise("a list's filter names no event type: #{filter}")
    [_, space] = Regex.run(~r/target_resource="\/\/chat\.googleapis\.com\/([^"]+)"/, filter)
    {200, %{"subscriptions" => Enum.map(live(user, space), &json/1)}}
  end

  # A space's messages, oldest first unless said, from `createTime > "…"` where the filter says it (`chat-messages-list`).
  defp done(_user, "GET", "/v1/" <> path, query, _body) do
    [space, ""] = String.split(path, "/messages")
    since = with [_, at] <- Regex.run(~r/createTime > "([^"]+)"/, query["filter"] || ""), {:ok, at, _} <- DateTime.from_iso8601(at), do: DateTime.to_unix(at, :millisecond), else: (_ -> nil)

    messages =
      for {{:msg, name}, m} <- :ets.tab2list(:google), m.space == space, since == nil or m.at > since do
        {m.at, message(name, m)}
      end
      |> Enum.sort()
      |> Enum.map(&elem(&1, 1))

    {200, %{"messages" => if(query["orderBy"] == "createTime desc", do: Enum.reverse(messages), else: messages)}}
  end

  defp message(name, m),
    do: %{"name" => name, "text" => m.text, "createTime" => iso(m.at), "sender" => %{"name" => "users/1", "type" => "HUMAN"}, "space" => %{"name" => m.space}}

  # Someone posts `text` in `space`: each live subscription of it publishes it, to be pushed (`pubsub-at-least-once`).
  def post(space, text) do
    n = :ets.update_counter(:google, :posted, 1, {:posted, 0})
    name = "#{space}/messages/m#{n}"
    m = %{space: space, text: text, at: now() + n}
    :ets.insert(:google, {{:msg, name}, m})

    for sub <- live(), sub.space == space do
      id = "e#{:ets.update_counter(:google, :published, 1, {:published, 0})}"
      push = push(id, sub.name, message(name, m))
      :ets.insert(:google, {{:push, id}, push, false})
      push
    end
  end

  defp push(id, sub, message) do
    data = Base.encode64(JSON.encode!(%{"message" => message}))
    attributes = %{"ce-type" => "google.workspace.chat.message.v1.created", "ce-id" => id, "ce-source" => "//workspaceevents.googleapis.com/" <> sub}
    %{method: "POST", name: "events", body: JSON.encode!(%{"message" => %{"data" => data, "messageId" => id, "attributes" => attributes}})}
  end

  # Pub/Sub sends a push again till it's answered 200 (`pubsub-push-ack`).
  def pushed(push, answer) do
    with {:ok, %{status: 200}} <- answer, do: :ets.match_delete(:google, {{:push, :_}, push, false})
    answer
  end

  def unanswered, do: for({{:push, _id}, push, false} <- :ets.tab2list(:google), do: push)
  def messages, do: for({{:msg, name}, _m} <- :ets.tab2list(:google), do: name)
end

# Each subject's database, as `Database` has it: a transaction is one step, committed whole or not at all. Each is
# kept as SQLite's bytes in an ETS table, which the model checker keeps and puts back as it does its own (`Explore.once/1`).
defmodule Database do
  def transaction(call, fun), do: transaction(call, [], fun)

  def transaction(call, schema, fun, _options \\ []) do
    Explore.step("transaction", {:write, {:database, call.subject}})
    opened(call.subject, fn db ->
      [%{"user_version" => ran}] = query(db, "pragma user_version")
      for statement <- Enum.drop(schema, ran), do: query(db, statement)
      if length(schema) > ran, do: query(db, "pragma user_version = #{length(schema)}")
      query(db, "begin")
      result = fun.(db)
      query(db, "commit")
      {:ok, data} = Exqlite.Sqlite3.serialize(db)
      :ets.insert(:databases, {call.subject, data})
      result
    end)
  end

  def opened(subject, fun) do
    {:ok, db} = Exqlite.Sqlite3.open(":memory:")
    with [{_, data}] <- :ets.lookup(:databases, subject), do: :ok = Exqlite.Sqlite3.deserialize(db, data)

    try do
      fun.(db)
    after
      Exqlite.Sqlite3.close(db)
    end
  end

  def query(db, sql, values \\ []) do
    {:ok, statement} = Exqlite.Sqlite3.prepare(db, sql)
    :ok = Exqlite.Sqlite3.bind(statement, values)
    {:ok, columns} = Exqlite.Sqlite3.columns(db, statement)
    {:ok, rows} = Exqlite.Sqlite3.fetch_all(db, statement)
    Exqlite.Sqlite3.release(db, statement)
    for row <- rows, do: Map.new(Enum.zip(columns, row))
  end

  def timer(db, tool, inputs, at, every \\ nil), do: Database.Timers.set(db, tool, inputs, at, every)

  # The rows `sql` gives in `subject`'s database, with no step, as an invariant reads.
  def rows(subject, sql, values \\ []), do: opened(subject, &query(&1, sql, values))
  def subjects, do: for({subject, _data} <- :ets.tab2list(:databases), do: subject)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/json.ex apps/database/server/database/timers.ex core/server/lib/one_core/events.ex
                 core/server/lib/one_core/workspace_events.ex) ++
                Enum.map(Path.wildcard(Path.join(root, "apps/google-chat/server/**/*.ex")), &Path.relative_to(&1, root)),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)
network = struct(OneCore.Call, actor: nil, subject: "network", for: "network", app: "google-chat", app_artifact: "google-chat@1")
as = fn who -> %{network | actor: who, subject: who} end
space = "spaces/S"
alice = "users/alice"

# What One Core's clock does, twice, three hours apart, with Google answering: each subject's timers that are due fire
# (`Database.timer/5`), and the app's jobs run for whoever it's deployed for (`OneCore.Jobs`). Each repeating timer
# fires once and is due next at its first time after now, as after an outage. What raises is tried again at the next.
clock = fn ->
  for _tick <- 1..2 do
    Explore.jump(:timer.hours(3))
    now = div(System.system_time(:millisecond), 1000)

    for subject <- Database.subjects(),
        Database.rows(subject, "select 1 from sqlite_master where name = 'database_timers'") != [],
        %{"job" => job, "tool" => tool, "inputs" => inputs, "at" => at} <- Database.rows(subject, "select * from database_timers where at <= ?", [now]),
        tool != OneCore.Events.retry() do
      try do
        GoogleChat.call(tool, JSON.decode!(inputs), %{network | subject: subject})
      rescue
        _failed -> :tried
      end

      call = %{network | subject: subject}
      Database.transaction(call, [], fn db ->
        Database.query(db, "update database_timers set at = at + every * ((? - at) / every + 1) where job = ? and every is not null", [now, job])
        Database.query(db, "delete from database_timers where job = ? and at = ? and every is null", [job, at])
      end)
    end

    jobs = if function_exported?(GoogleChat, :jobs, 0), do: GoogleChat.jobs(), else: []

    for %{tool: tool} <- jobs do
      try do
        GoogleChat.call(tool, %{}, network)
      rescue
        _failed -> :tried
      end
    end
  end
end

# Watched by alice, with a subscription Google holds or has let lapse.
world = fn watched ->
  fn ->
    for table <- [:google, :databases], do: if(:ets.whereis(table) != :undefined, do: :ets.delete_all_objects(table), else: :ets.new(table, [:named_table, :public]))

    Explore.once(fn ->
      GoogleChat.Store.save_config(network, %{"pubsub_topic" => Google.topic(), "webhook_path" => "/webhooks/network/google-chat/x"})
      if watched != :nobody, do: GoogleChat.call("watch_space", %{"space" => space}, as.(alice))

      if watched == :lapsed do
        # Google let it lapse while every server was down, and a message was posted in Chat meanwhile.
        Explore.jump(:timer.hours(5))
        Google.post(space, "in the lapse")
      end
    end)
  end
end

watch = fn _world -> GoogleChat.call("watch_space", %{"space" => space}, as.(alice)) end
unwatch = fn _world -> GoogleChat.call("unwatch_space", %{"space" => space}, as.(alice)) end
timer = fn _world -> GoogleChat.call("renew_subscriptions", %{}, %{network | subject: alice}) end

# Someone posts in Chat, and Pub/Sub pushes each event it was published as.
post = fn _world ->
  with {:ok, pushes} <- Explore.ask("someone posts", {:write, :google}, fn -> Google.post(space, "while watched") end),
       do: for(push <- pushes, do: Google.pushed(push, GoogleChat.webhook(network, push)))
end

# Whether alice watches the space: her row says so, or, before rows kept whether, is there.
watching? = fn ->
  watched = Database.rows(alice, "select 1 from pragma_table_info('subscriptions') where name = 'watched'") != []
  Database.rows(alice, "select 1 from subscriptions where space = ?" <> if(watched, do: " and watched = 1", else: ""), [space]) != []
end

kept = fn message ->
  if Database.rows(alice, "select 1 from sqlite_master where name = 'events_log'") != [],
    do: length(Database.rows(alice, "select seq from events_log where name = 'google-chat.message_created' and instr(occurrence, ?) > 0", [~s("#{message}")])),
    else: 0
end

# What's wrong with alice's subscriptions of the space beside whether she watches it, or nil.
subscribed = fn moment ->
  held = Enum.map(Google.live(alice, space), & &1.name)
  named = for %{"subscription" => name, "space" => ^space} <- GoogleChat.call("status", %{}, as.(alice)).subscriptions |> JSON.encode!() |> JSON.decode!(), do: name
  routed = for name <- held, %{"owner" => owner} <- Database.rows("network", "select owner from routes where subscription = ?", [name]), do: {name, owner}

  cond do
    watching?.() and length(held) != 1 -> "#{moment}, alice watches #{space}, and Google holds #{length(held)} subscriptions of it"
    watching?.() and named != held -> "#{moment}, Google holds #{inspect(held)} of #{space}, and the app says #{inspect(named)}"
    watching?.() and routed != [{hd(held), alice}] -> "#{moment}, Google holds #{inspect(held)} of #{space}, and the network says its events to #{inspect(routed)}"
    not watching?.() and held != [] -> "#{moment}, alice doesn't watch #{space}, and Google holds #{length(held)} subscriptions of it"
    true -> nil
  end
end

# Where every call answered, and the network sent nothing twice or late, the space is as alice wants at once.
# Otherwise it is once the clock has run: a create the network delivered to Google late, after the last look, leaves a
# subscription the app never heard of, which nobody renews, so Google ends it within four hours.
always = fn run ->
  answered = Enum.all?(run.results, &match?({_who, {:ok, _answer}}, &1)) and not (inspect(run.trace) =~ ~r/twice|late/)

  with nil <- if(answered, do: subscribed.("as the calls answered")) do
    for push <- Google.unanswered(), do: Google.pushed(push, GoogleChat.webhook(network, push))
    clock.()

    subscribed.("once the clock ran twice, 3 h apart") ||
      Enum.find_value(Google.messages(), fn message ->
        n = kept.(message)
        if watching?.() and n != 1, do: "#{message} was kept as #{n} events, for alice who watches #{space}"
      end)
  end
end

# Each has a preemption bound of one (`preemptions`, CHESS's iterative context bounding, `Explore`), the smallest that
# still finds each bug the check is for: every interleaving within it is run.
Explore.main([
  %{
    name: "a person watches a space from two servers at once",
    world: world.(:nobody),
    requests: %{one: watch, two: watch},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "a person stops watching as they watch again",
    world: world.(:watched),
    requests: %{unwatch: unwatch, watch: watch},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "a person stops watching, as their timer renews",
    world: world.(:watched),
    requests: %{unwatch: unwatch, timer: timer},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "a lapse, then the timer, as someone posts",
    world: world.(:lapsed),
    requests: %{timer: timer, post: post},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "a person's watch outlives 4 h",
    world: world.(:watched),
    requests: %{post: post},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  }
])
