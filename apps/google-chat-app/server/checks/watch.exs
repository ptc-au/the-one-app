# Watching a space, in every interleaving: `elixir apps/google-chat-app/server/checks/watch.exs`.
#
# People watch and stop watching a space from two servers at once, beside the clock's `renew_subscriptions`, with the
# real `GoogleChatApp` over the model checker's SQLite fake of its database, and a fake of Google Workspace Events,
# Google Chat and Pub/Sub that keeps to `apps/board-google-chat/server/checks/assumptions.exs` and nothing more: a
# subscription is made, renewed and deleted by one call each, which the network may lose, hold up or send twice; nothing
# stops two subscriptions of one space; one lapses at its expire time and is gone; an event in a lapse is never sent; and
# a list says what Google holds as it answers. A server may stop at any step.
#
# After each interleaving, once Pub/Sub has pushed again what wasn't answered 200, and the clock's `renew_subscriptions` has run
# with Google answering, twice, three hours apart: Google holds exactly one subscription of a space while anyone watches it, the one the app
# says, and none once nobody does; and each message posted in Chat is kept as one event for each watcher, whether it
# came while the space was watched or in a lapse.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

defmodule OneCore.Call do
  defstruct [:actor, :subject, :installed, :app, :caller]
  def app(_call, "database"), do: Database
  def app(_call, "vault"), do: Vault
  def owns?(_call), do: true
  def fetch(_call, request), do: Google.fetch(request)
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

defmodule OneCore.Apps do
  def running(_subject), do: %{"google-chat-app" => %{events: [%{name: "message_created"}]}}
end

defmodule OneCore.Hooks do
  def hooking(_name, _subject), do: [{"network", "board-google-chat"}]
  def observe(_installed, _name, _data, _principal), do: :ok
end

# The Chat app's service account key, as the Vault keeps it: made once, as Google's are.
defmodule Vault do
  def value(_call, _item, "service_account_json") do
    with [] <- :ets.lookup(:vault, :key) do
      pem = :public_key.pem_encode([:public_key.pem_entry_encode(:RSAPrivateKey, :public_key.generate_key({:rsa, 1024, 65_537}))])
      key = JSON.encode!(%{"client_email" => "chat@example.iam.gserviceaccount.com", "private_key" => pem})
      :ets.insert(:vault, {:key, key})
      key
    else
      [{:key, key}] -> key
    end
  end
end

# Google as `checks/assumptions.exs` has it. Each Workspace Events and Chat call is one ask the network may lose, hold up
# or send twice; a token is no step, as it changes nothing at Google.
defmodule Google do
  @topic "projects/p/topics/t"
  def topic, do: @topic

  def fetch(%{url: "https://oauth2.googleapis.com/token"}), do: %{status: 200, body: ~s({"access_token":"t"})}

  def fetch(%{url: url, method: method} = request) do
    uri = URI.parse(url)
    query = URI.decode_query(uri.query || "")
    touches = if method == "GET", do: {:read, :google}, else: {:write, :google}

    case Explore.ask("#{method} #{uri.path}", touches, fn -> done(method, uri.path, query, request[:body] && JSON.decode!(request.body)) end) do
      {:ok, {status, body}} -> %{status: status, body: JSON.encode!(body)}
      :timeout -> raise "Google didn't answer in time"
    end
  end

  def now, do: System.system_time(:millisecond)
  def iso(ms), do: ms |> DateTime.from_unix!(:millisecond) |> DateTime.to_iso8601()

  # The subscriptions Google holds: one past its expire time is gone (`workspace-events-lifetime`).
  def live, do: for({{:sub, name}, sub} <- :ets.tab2list(:google), sub.expire > now(), do: Map.put(sub, :name, name))
  def live(space), do: for(sub <- live(), sub.space == space, do: sub)

  def subscribe(space, topic) do
    n = :ets.update_counter(:google, :made, 1, {:made, 0})
    name = "subscriptions/s#{n}"
    :ets.insert(:google, {{:sub, name}, %{space: space, topic: topic, expire: now() + :timer.hours(4)}})
    name
  end

  defp json(sub), do: %{"name" => sub.name, "targetResource" => "//chat.googleapis.com/" <> sub.space, "expireTime" => iso(sub.expire), "state" => "ACTIVE", "notificationEndpoint" => %{"pubsubTopic" => sub.topic}}
  defp found(name), do: Enum.find(live(), &(&1.name == name))

  defp done("POST", "/v1/subscriptions", _query, body) do
    name = subscribe(String.replace_prefix(body["targetResource"], "//chat.googleapis.com/", ""), body["notificationEndpoint"]["pubsubTopic"])
    {200, %{"done" => true, "response" => json(found(name))}}
  end

  defp done("PATCH", "/v1/" <> name, _query, _body) do
    case found(name) do
      nil ->
        {404, %{"error" => %{"message" => "Requested entity was not found."}}}

      sub ->
        :ets.insert(:google, {{:sub, name}, %{Map.delete(sub, :name) | expire: now() + :timer.hours(4)}})
        {200, %{"done" => true, "response" => json(found(name))}}
    end
  end

  defp done("DELETE", "/v1/" <> name, query, _body) do
    cond do
      found(name) -> :ets.delete(:google, {:sub, name}) && {200, %{"done" => true}}
      query["allowMissing"] == "true" -> {200, %{"done" => true}}
      true -> {404, %{"error" => %{"message" => "Requested entity was not found."}}}
    end
  end

  # `filter` is required, with an event type, and may name the target (`workspace-events-list`).
  defp done("GET", "/v1/subscriptions", %{"filter" => filter}, _body) do
    if not (filter =~ ~s(event_types:"google.workspace.chat.message.v1.created")), do: raise("a list's filter names no event type: #{filter}")

    subs =
      case Regex.run(~r/target_resource="\/\/chat\.googleapis\.com\/([^"]+)"/, filter) do
        [_, space] -> live(space)
        nil -> live()
      end

    {200, %{"subscriptions" => Enum.map(subs, &json/1)}}
  end

  # A space's messages, oldest first unless said, from `createTime > "…"` where the filter says it (`chat-messages-list`).
  defp done("GET", "/v1/" <> path, query, _body) do
    [space, "messages"] = String.split(path, "/messages", parts: 2) |> then(fn [s, _] -> [s, "messages"] end)
    since = with [_, at] <- Regex.run(~r/createTime > "([^"]+)"/, query["filter"] || ""), {:ok, at, _} <- DateTime.from_iso8601(at), do: DateTime.to_unix(at, :millisecond), else: (_ -> nil)

    messages =
      for {{:msg, name}, m} <- :ets.tab2list(:google), m.space == space, since == nil or m.at > since do
        {m.at, %{"name" => name, "text" => m.text, "createTime" => iso(m.at), "sender" => %{"name" => "users/1", "type" => "HUMAN"}, "thread" => %{"name" => space <> "/threads/" <> name}}}
      end
      |> Enum.sort()
      |> Enum.map(&elem(&1, 1))

    messages = if query["orderBy"] == "createTime desc", do: Enum.reverse(messages), else: messages
    {200, %{"messages" => messages}}
  end

  # A person posts `text` in `space`: each live subscription of it publishes it, to be pushed (`pubsub-at-least-once`).
  def post(space, text) do
    n = :ets.update_counter(:google, :posted, 1, {:posted, 0})
    name = "#{space}/messages/m#{n}"
    at = now() + n
    :ets.insert(:google, {{:msg, name}, %{space: space, text: text, at: at}})
    message = %{"name" => name, "text" => text, "createTime" => iso(at), "sender" => %{"name" => "users/1", "type" => "HUMAN"}, "space" => %{"name" => space}}

    for sub <- live(space) do
      id = "e#{:ets.update_counter(:google, :published, 1, {:published, 0})}"
      push = push(id, sub.name, message)
      :ets.insert(:google, {{:push, id}, push, false})
      push
    end
  end

  defp push(id, sub, message) do
    %{
      method: "POST",
      name: "events",
      body:
        JSON.encode!(%{
          "message" => %{
            "data" => Base.encode64(JSON.encode!(%{"message" => message})),
            "messageId" => id,
            "attributes" => %{"ce-type" => "google.workspace.chat.message.v1.created", "ce-id" => id, "ce-source" => "//workspaceevents.googleapis.com/" <> sub}
          }
        })
    }
  end

  # Pub/Sub sends a push again till it's answered 200 (`pubsub-push-ack`).
  def pushed(push, answer) do
    with {:ok, %{status: 200}} <- answer, do: :ets.match_delete(:google, {{:push, :_}, push, false})
    answer
  end

  def unanswered, do: for({{:push, _id}, push, false} <- :ets.tab2list(:google), do: push)
  def messages, do: for({{:msg, name}, _m} <- :ets.tab2list(:google), do: name)
end

defmodule Database do
  @alarms "network/alarms/network/google-chat-app/"
  def alarms, do: @alarms
  def transaction(call, fun), do: transaction(call, GoogleChatApp.Store.schema(), fun)
  def transaction(_call, schema, fun, _options \\ []), do: Database.Timers.transaction(&Explore.Database.transaction(nil, schema, &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(db, tool, inputs, at, every \\ nil), do: Database.Timers.set(db, tool, inputs, at, every)
end

defmodule OneCore.Events.Sender do
  def wake(call), do: OneCore.Events.redeliver(call)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/json.ex apps/database/server/database/timers.ex core/server/lib/one_core/events.ex) ++
                Enum.map(Path.wildcard(Path.join(root, "apps/google-chat-app/server/**/*.ex")), &Path.relative_to(&1, root)),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)
network = struct(OneCore.Call, actor: nil, subject: "network", installed: "network", app: "google-chat-app")
as = fn who -> %{network | actor: who, subject: who, caller: "board-google-chat"} end
rows = &Explore.Database.query(nil, &1, &2)
space = "spaces/S"

# Watched by alice, with a subscription Google holds or has let lapse, and what the app knew when it last heard.
world = fn watched ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()
    for table <- [:google, :vault], do: if(:ets.whereis(table) != :undefined, do: :ets.delete_all_objects(table), else: :ets.new(table, [:named_table, :public]))

    Explore.once(fn ->
      GoogleChatApp.Store.save_config(network, %{"pubsub_topic" => Google.topic(), "vault_item" => "Google Chat App"})

      if watched != :nobody do
        GoogleChatApp.call("watch_space", %{"space" => space}, as.("users/alice"))
      end

      if watched == :lapsed do
        # Google let it lapse while every server was down, and a message was posted in Chat meanwhile.
        Explore.jump(:timer.hours(5))
        Google.post(space, "in the lapse")
      end
    end)
  end
end

watch = fn who -> fn _world -> GoogleChatApp.call("watch_space", %{"space" => space}, as.(who)) end end
unwatch = fn who -> fn _world -> GoogleChatApp.call("unwatch_space", %{"space" => space}, as.(who)) end end
clock = fn _world -> GoogleChatApp.call("renew_subscriptions", %{}, network) end

# A person posts in Chat, and Pub/Sub pushes each event it was published as.
post = fn _world ->
  pushes = Explore.ask("a person posts", {:write, :google}, fn -> Google.post(space, "while watched") end)

  with {:ok, pushes} <- pushes,
       do: for(push <- pushes, do: Google.pushed(push, GoogleChatApp.webhook(network, push)))
end

kept = fn message ->
  if rows.("select 1 from sqlite_master where name = 'events_log'", []) != [],
    do: length(rows.("select seq from events_log where name = 'google-chat-app.message_created' and instr(occurrence, ?) > 0", [~s("#{message}")])),
    else: 0
end

# Whether an answer is as its tool's output schema says: an object with each required property of a type it names.
answered_as = fn tool, answer ->
  schema = Enum.find(GoogleChatApp.tools(), &(&1.name == tool)).outputs
  type = fn value -> cond do is_binary(value) -> "string"; is_nil(value) -> "null"; is_boolean(value) -> "boolean"; true -> "other" end end

  if is_map(answer) do
    Enum.find_value(schema.required, fn key ->
      allowed = List.wrap(schema.properties[String.to_existing_atom(key)].type)
      if type.(Map.get(answer, key)) not in allowed, do: "#{tool} answered #{inspect(Map.get(answer, key))} for #{key}, which its schema says is #{Enum.join(allowed, " or ")}"
    end)
  else
    "#{tool} answered #{inspect(answer)}, which its schema says is an object"
  end
end

# What's wrong with the subscriptions of the space beside who watches it, or nil.
subscribed = fn moment ->
  watchers = for %{"owner" => owner} <- rows.("select owner from watchers where space = ?", [space]), do: owner
  held = Google.live(space)
  named = for %{"name" => name} <- rows.("select name from subscriptions where space = ? and name is not null", [space]), do: name

  cond do
    watchers != [] and length(held) != 1 -> "#{moment}, #{Enum.join(watchers, ", ")} watch #{space}, and Google holds #{length(held)} subscriptions of it"
    watchers != [] and named != Enum.map(held, & &1.name) -> "#{moment}, Google holds #{inspect(Enum.map(held, & &1.name))} of #{space}, and the app says #{inspect(named)}"
    watchers == [] and held != [] -> "#{moment}, nobody watches #{space}, and Google holds #{length(held)} subscriptions of it"
    true -> nil
  end
end

# Where every call answered, and the network sent nothing twice or late, the space is as its watchers want at once.
# Otherwise it is once the clock has run twice, three hours apart: a create the network delivered to Google late, after
# the last look, leaves a subscription the app never heard of, which nobody renews, so Google ends it within four hours.
always = fn run ->
  schema =
    Enum.find_value(run.results, fn
      {:watch, {:ok, answer}} -> answered_as.("watch_space", JSON.decode!(JSON.encode!(answer)))
      _other -> nil
    end)

  answered = Enum.all?(run.results, &match?({_who, {:ok, _answer}}, &1)) and not (inspect(run.trace) =~ ~r/twice|late/)

  with nil <- schema,
       nil <- if(answered, do: subscribed.("as the calls answered")) do
    for push <- Google.unanswered(), do: Google.pushed(push, GoogleChatApp.webhook(network, push))

    for _run <- 1..2 do
      Explore.jump(:timer.hours(3))
      GoogleChatApp.call("renew_subscriptions", %{}, network)
    end

    watchers = for %{"owner" => owner} <- rows.("select owner from watchers where space = ?", [space]), do: owner

    subscribed.("once the clock ran") ||
      Enum.find_value(Google.messages(), fn message ->
        n = kept.(message)
        if watchers != [] and n != length(watchers), do: "#{message} was kept as #{n} events, for #{length(watchers)} watchers"
      end)
  end
end

# Each has a preemption bound of one (`preemptions`, CHESS's iterative context bounding, `Explore`), the smallest that
# still finds each bug the check is for: every interleaving within it is run.
Explore.main([
  %{
    name: "two people watch a space at once",
    world: world.(:nobody),
    requests: %{alice: watch.("users/alice"), bob: watch.("users/bob")},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "the last watcher stops as another starts",
    world: world.(:watched),
    requests: %{alice: unwatch.("users/alice"), bob: watch.("users/bob")},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "the only watcher stops as they watch again",
    world: world.(:watched),
    requests: %{stop: unwatch.("users/alice"), watch: watch.("users/alice")},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "the last watcher stops, as the clock renews",
    world: world.(:watched),
    requests: %{alice: unwatch.("users/alice"), clock: clock},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  },
  %{
    name: "a lapse, then the clock, as a person posts",
    world: world.(:lapsed),
    requests: %{clock: clock, post: post},
    crashes: 1,
    loses: 1,
    preemptions: 1,
    always: always
  }
])
