# Agent Board messages mirrored in Google Chat, in every interleaving:
# `elixir apps/agent-board-google-chat/server/checks/outbox.exs`.
#
# Agent Board posts, edits and deletes a message in a mapped channel and tells the bridge (its hooks), beside the database's
# timer retrying the outbox (`retry_outbox`), over the model checker's SQLite fake for the bridge's database with the
# database's own timers (`Database.Timers`), and a fake for Google Chat that keeps to `checks/assumptions.exs`: a
# create with a request ID it has seen gives the message it made. A server may stop at any step, and a send, an edit or
# a delete may be lost, have its answer lost, be held up past its caller's timeout or be done twice.
#
# After each interleaving, Chat holds each part of a message at most once; whatever's still to do is in the outbox
# with the timer set no later than it; and once that timer has run, and One Core's has told again each hook a stop
# cut short, with Google answering, Chat holds what Agent Board says: each message once, with its latest text, and nothing
# of a deleted one.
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
  def owns?(_call), do: true
  def tool(_call, "google-chat-app", tool, inputs), do: Chat.call(tool, inputs)
end

defmodule OneCore.Call.Refused do
  defexception [:message]
end

# Google Chat as `checks/assumptions.exs` has it: each call is one ask the network may lose, hold up or send twice. A
# create with a request ID it has seen makes nothing and gives what that one made.
defmodule Chat do
  def call(tool, inputs) do
    case Explore.ask("#{tool} #{inputs["request_id"] || inputs["message"] || inputs["text"]}", {:write, :chat}, fn -> done(tool, inputs) end) do
      {:ok, {:error, why}} -> raise why
      {:ok, answer} -> answer
      :timeout -> raise "Google Chat didn't answer in time"
    end
  end

  defp done("send", %{"request_id" => id} = inputs) when is_binary(id) do
    case :ets.lookup(Explore.Database, {:request, id}) do
      [{_, name}] -> answer(name)
      [] -> made(inputs, id)
    end
  end

  defp done("send", inputs), do: made(inputs, nil)

  defp done(tool, %{"message" => name} = inputs) do
    case :ets.lookup(Explore.Database, {:chat, name}) do
      [{_, %{deleted: false} = message}] when tool == "edit" ->
        :ets.insert(Explore.Database, {{:chat, name}, %{message | text: inputs["text"]}})
        answer(name)

      [{_, %{deleted: false} = message}] when tool == "delete" ->
        :ets.insert(Explore.Database, {{:chat, name}, %{message | deleted: true}})
        %{"name" => name, "deleted" => true}

      _gone ->
        {:error, "Google answered #{tool} #{name} with 404: not found"}
    end
  end

  defp made(inputs, id) do
    n = :ets.update_counter(Explore.Database, :chat_made, 1, {:chat_made, 0})
    name = "spaces/S/messages/m#{n}"
    thread = inputs["thread"] || "spaces/S/threads/t#{n}"
    :ets.insert(Explore.Database, {{:chat, name}, %{text: inputs["text"], thread: thread, deleted: false}})
    if id, do: :ets.insert(Explore.Database, {{:request, id}, name})
    answer(name)
  end

  defp answer(name) do
    [{_, message}] = :ets.lookup(Explore.Database, {:chat, name})
    %{"name" => name, "thread" => message.thread, "text" => message.text}
  end

  def live, do: for({{:chat, name}, %{deleted: false} = message} <- :ets.tab2list(Explore.Database), do: Map.put(message, :name, name))
end

# The bridge's database, as `Database` is: the model checker's fake, with its timers set as `Database.Timers` does.
defmodule Database do
  @alarms "users/alice/alarms/users/alice/agent-board-google-chat/"
  def alarms, do: @alarms
  def transaction(_call, schema, fun), do: Database.Timers.transaction(&Explore.Database.transaction(nil, schema, &1), @alarms, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
  def timer(call_or_db, tool, inputs, at, every \\ nil)
  def timer(%OneCore.Call{} = call, tool, inputs, at, every), do: transaction(call, AgentBoardGoogleChat.Store.schema(), &Database.Timers.set(&1, tool, inputs, at, every))
  def timer(db, tool, inputs, at, every), do: Database.Timers.set(db, tool, inputs, at, every)
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 apps/database/server/database/timers.ex) ++ Enum.map(Path.wildcard(Path.join(root, "apps/agent-board-google-chat/server/**/*.ex")), &Path.relative_to(&1, root)),
      do: Code.require_file(file, root)
end)

Logger.configure(level: :error)
call = struct(OneCore.Call, actor: "users/alice", subject: "users/alice", for: "users/alice", app: "agent-board-google-chat")
clock = %{call | actor: nil}
rows = &Explore.Database.query(nil, &1, &2)
text = fn body -> "*claude*\n#{body}" end

# What Agent Board held of each message, in turn, each with the request that told the bridge of it: `:absent` before it was
# posted, its text, or `:deleted`.
history = fn id -> with([{_, states}] <- :ets.lookup(Explore.Database, {:board, id}), do: states, else: (_ -> [])) end
board = fn id, state, by -> :ets.insert(Explore.Database, {{:board, id}, history.(id) ++ [{state, by}]}) end

world = fn posted ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()

    Explore.once(fn ->
      AgentBoardGoogleChat.Store.transaction(call, fn db ->
        AgentBoardGoogleChat.Store.query(db, Database.Timers.table())
        AgentBoardGoogleChat.Store.query(db, "insert into mappings (space_name, channel, created_at) values ('spaces/S', 'dev', '2026-01-01')")
      end)
    end)

    # Agent Board posted these, and is yet to tell the bridge; every text each will have, by its parts, so a message in Chat
    # is known by what it says.
    for {id, by, [body | _] = bodies} <- posted do
      board.(id, :absent, nil)
      board.(id, text.(body), by)
      :ets.insert(Explore.Database, {{:said, id}, Enum.flat_map(bodies, &AgentBoardGoogleChat.Outbox.split(text.(&1)))})
    end
  end
end

about = fn id, root, body, revision ->
  %{"id" => id, "root_id" => root, "channel" => "dev", "profile" => "claude", "display_author" => "claude", "body" => body, "revision" => revision, "no_sync" => false}
end

# The hooks Agent Board kept with a change, by the request that tells them, until they all answered: One Core tells them
# again till they do (`events-hooks`, `checks/assumptions.exs`), which the timer, an hour on, does below.
untold = fn by, hooks -> :ets.insert(Explore.Database, {{:untold, by}, hooks}) end

told = fn by, hooks ->
  untold.(by, hooks)
  for {hook, about} <- hooks, do: AgentBoardGoogleChat.hook(hook, about, call)
  :ets.delete(Explore.Database, {:untold, by})
end

# Agent Board tells the bridge it posted these, in turn, from one server.
post = fn posts ->
  fn _world -> told.(:post, for({id, root, body} <- posts, do: {"agent-board.message_posted", about.(id, root, body, 1)})) end
end

edit = fn id, body, by ->
  fn _world ->
    Explore.step("Agent Board edits #{id}", {:write, {:board, id}})
    board.(id, text.(body), by)
    told.(by, [{"agent-board.message_edited", about.(id, nil, body, 2)}])
  end
end

delete = fn id, by ->
  fn _world ->
    Explore.step("Agent Board deletes #{id}", {:write, {:board, id}})
    board.(id, :deleted, by)
    told.(by, [{"agent-board.message_deleted", %{"id" => id, "channel" => "dev"}}])
  end
end

timer = fn _world -> AgentBoardGoogleChat.call("retry_outbox", %{}, clock) end

# Which message each of Chat's is, by the texts Agent Board's messages ever had.
said = fn -> for({{:said, id}, texts} <- :ets.tab2list(Explore.Database), text <- texts, do: {text, id}) |> Map.new() end

# What Chat holds of message `id`: the parts it holds of each text, or `:absent`.
holds = fn id, live -> for({said, ^id} <- said.(), Map.has_key?(live, said), do: said) end

matches? = fn
  [], :absent -> true
  [], :deleted -> true
  holds, text when is_binary(text) -> Enum.sort(holds) == Enum.sort(AgentBoardGoogleChat.Outbox.split(text))
  _holds, _state -> false
end

# What's wrong with Chat beside Agent Board, or nil: each part at most once; what's still to do in the outbox with its timer
# and an alarm; and, once that timer has run with Google answering, Chat holding what Agent Board says.
always = fn _run ->
  twice = Chat.live() |> Enum.frequencies_by(& &1.text) |> Enum.find(fn {_text, n} -> n > 1 end)
  due = with [%{"at" => at}] <- rows.("select min(next_attempt_at) as at from outbox where status = 'pending'", []), do: at
  timed = with [%{"at" => at}] <- rows.("select at from database_timers where job = 'retry_outbox {}'", []), do: at
  alarms = for key <- Explore.Bucket.list_all(Database.alarms()), do: key |> String.replace_prefix(Database.alarms(), "") |> Integer.parse() |> elem(0)

  cond do
    twice ->
      "Chat holds #{inspect(elem(twice, 0))} #{elem(twice, 1)} times"

    due && (timed == nil or timed > due) ->
      "the outbox's first row is due at #{due} and its timer is at #{inspect(timed)}"

    due && not Enum.any?(alarms, &(&1 <= timed)) ->
      "the timer is at #{timed} and the alarms are at #{inspect(alarms)}: nothing fires it"

    true ->
      # One Core's timer and the bridge's, an hour on, with Google answering: by then they've done whatever's left.
      Explore.jump(:timer.hours(2))
      for {{:untold, _by}, hooks} <- :ets.tab2list(Explore.Database), {hook, about} <- hooks, do: AgentBoardGoogleChat.hook(hook, about, call)
      AgentBoardGoogleChat.call("retry_outbox", %{}, clock)
      live = Map.new(Chat.live(), &{&1.text, &1})

      Enum.find_value(:ets.tab2list(Explore.Database), fn
        {{:board, id}, states} ->
          holds = holds.(id, live)
          {board, _by} = List.last(states)
          if not matches?.(holds, board), do: "Chat holds #{inspect(holds)} of #{id}, where Agent Board's is #{inspect(board)}"

        _other ->
          nil
      end)
  end
end

long = String.duplicate("word ", 1000)

Explore.main([
  %{
    name: "a message posted, as the timer retries the outbox",
    world: world.([{"m1", :post, ["hello"]}]),
    requests: %{post: post.([{"m1", nil, "hello"}]), timer: timer},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a message posted and edited, told from two servers",
    world: world.([{"m1", :post, ["hello", "hello again"]}]),
    requests: %{post: post.([{"m1", nil, "hello"}]), edit: edit.("m1", "hello again", :edit)},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a message posted and deleted, told from two servers",
    world: world.([{"m1", :post, ["hello"]}]),
    requests: %{post: post.([{"m1", nil, "hello"}]), delete: delete.("m1", :delete)},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a message in two parts, as the timer retries the outbox",
    world: world.([{"m1", :post, [long]}]),
    requests: %{post: post.([{"m1", nil, long}]), timer: timer},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a thread's first message and a reply, as the timer retries the outbox",
    world: world.([{"m1", :post, ["hello"]}, {"m2", :post, ["hi back"]}]),
    requests: %{post: post.([{"m1", nil, "hello"}, {"m2", "m1", "hi back"}]), timer: timer},
    crashes: 1,
    loses: 1,
    always: always
  }
])
