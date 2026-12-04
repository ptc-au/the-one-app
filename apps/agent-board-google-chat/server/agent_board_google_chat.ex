defmodule AgentBoardGoogleChat do
  @moduledoc """
  Agent Board Google Chat Sync: an Agent Board channel mirrored in a Google Chat space, both ways, through the network's Chat app
  (Google Chat App), so nothing it does in Google Chat shows as a person. `map` says which channel is which space and
  starts watching the space for whoever it's installed for; where Workspace admin approval for reading is still pending,
  it maps one way (Agent Board → Chat) and says so. From then on each message or task posted in either is mirrored in the
  other, and edits and deletions follow. Messages over Google Chat's 4,096-character limit are split across replies in
  the same thread. Outbound sends are kept in an outbox and retried with backoff until sent or clearly failed, and
  failed messages are marked on Agent Board.
  """
  @behaviour OneCore.App
  require Logger
  alias OneCore.Call
  alias AgentBoardGoogleChat.{Outbox, Store}

  @space ~r{\Aspaces/[A-Za-z0-9_-]+\z}
  @channel ~r{\A[a-z0-9_-]+(?:/[a-z0-9_-]+)*\z}
  # Bounded retry backoff in seconds after the initial attempt fails transiently (5 retries over ~48 minutes).
  @backoff [15, 60, 300, 900, 1800]

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires do
    %{
      "core" => ">= 0.35.10",
      "database" => "to keep which channel is mirrored in which space and the outbound retry queue",
      "agent-board" => "to read and write each mirrored channel",
      "google-chat-app" => "to send, edit and delete in a space as the network's Chat app, and to watch it"
    }
  end

  @impl true
  def hooks do
    [
      "agent-board.message_posted",
      "agent-board.message_edited",
      "agent-board.message_deleted",
      "agent-board.channel_status",
      "agent-board.message_status",
      "google-chat-app.message_created",
      "google-chat-app.message_updated",
      "google-chat-app.message_deleted",
      "google-chat-app.reaction_created",
      "google-chat-app.reaction_deleted"
    ]
  end

  @impl true
  def tools do
    nullable = &Map.update!(&1, :type, fn type -> [type, "null"] end)

    mapped = %{
      type: "object",
      properties: %{
        space: %{type: "string", description: "The space, as Google Chat names it: spaces/..."},
        channel: %{type: "string", description: "The Agent Board channel, such as dev or work/checkout"},
        created_at: %{type: "string", description: "When it was mapped, as ISO 8601"},
        watching: %{type: "boolean", description: "Whether Chat → Agent Board is currently active (space watched)"},
        state: %{type: "string", description: "The mapping's current state in words, both directions"},
        expires: nullable.(%{type: "string", description: "When the Chat subscription expires, if watched"}),
        last_event_at: nullable.(%{type: "string", description: "When Google last sent an event for this space"}),
        pending: %{type: "integer", description: "Agent Board messages waiting to be retried to Chat"},
        failed: %{type: "integer", description: "Agent Board messages that failed to reach Chat"},
        last_error: nullable.(%{type: "string", description: "Why the last outbound message failed, if any"})
      },
      required: ["space", "channel", "created_at", "watching", "state"]
    }

    [
      %{
        name: "map",
        description:
          "Mirrors an Agent Board channel in a Google Chat space, both ways, and watches the space for its messages. If Workspace admin approval for reading is still pending, maps one way (Agent Board → Chat) and says so",
        inputs: %{
          type: "object",
          required: ["space", "channel"],
          properties: %{
            space: %{type: "string", description: "The space, as Google Chat names it: spaces/..."},
            channel: %{type: "string", description: "The Agent Board channel, such as dev or work/checkout"},
            watch: %{type: "boolean", description: "Whether to watch the space for its messages. True unless said"}
          }
        },
        outputs: %{
          type: "object",
          properties: Map.take(mapped.properties, [:space, :channel, :created_at, :watching, :state]),
          required: ["space", "channel", "created_at", "watching", "state"]
        }
      },
      %{
        name: "unmap",
        description: "Stops mirroring a space or a channel",
        inputs: %{
          type: "object",
          properties: %{
            space: %{type: "string", description: "The space to stop mirroring, as Google Chat names it: spaces/..."},
            channel: %{type: "string", description: "The Agent Board channel to stop mirroring"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            space: %{type: "string"},
            channel: %{type: "string"},
            unmapped: %{type: "boolean"}
          },
          required: ["space", "channel", "unmapped"]
        }
      },
      %{
        name: "mappings",
        read_only: true,
        description: "Which Agent Board channels are mirrored in which Google Chat spaces, and each one's live sync state",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{mappings: %{type: "array", items: mapped}},
          required: ["mappings"]
        }
      },
      %{
        name: "retry_outbox",
        description:
          "Retries Agent Board messages queued to reach Google Chat. Called by the database timer on backoff, or manually with force: true to retry failed messages too",
        inputs: %{
          type: "object",
          properties: %{
            force: %{type: "boolean", description: "Also retry messages already marked failed. False if left out"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            sent: %{type: "integer"},
            pending: %{type: "integer"},
            failed: %{type: "integer"}
          },
          required: ["sent", "pending", "failed"]
        }
      }
    ]
  end

  @impl true
  def call(tool, inputs, call) do
    owner_only = tool in ["map", "unmap"] or (tool == "retry_outbox" and call.actor != nil)

    if owner_only and not Call.owns?(call),
      do: raise(Call.Refused, "Only the owners of whoever it runs for, a group or the network, map, unmap or retry channels.")

    case dispatch(tool, inputs, call) do
      {:error, why} -> raise Call.Refused, why
      result -> result
    end
  end

  defp dispatch("map", inputs, call) do
    with {:ok, space} <- space_name(inputs["space"]),
         {:ok, channel} <- channel_name(inputs["channel"]),
         {:ok, _created_at} <- Store.transaction(call, fn db -> mapped(db, space, channel) end) do
      {watching, watch_state, watch_error} =
        if inputs["watch"] == false do
          {false, "unwatched", nil}
        else
          try_watch(call, space)
        end

      with {:ok, mapping} <- Store.transaction(call, fn db -> put_mapping(db, space, channel, watch_state, watch_error) end) do
        {state, _tone} = describe_state(watching, nil, watch_state, 0, 0)
        %{space: mapping.space, channel: mapping.channel, created_at: mapping.created_at, watching: watching, state: state}
      end
    end
  end

  defp dispatch("unmap", %{"space" => space}, call) when is_binary(space) and space != "" do
    with {:ok, space} <- space_name(space) do
      unwrap(
        Store.transaction(call, fn db ->
          case Store.query(db, "select space_name, channel from mappings where space_name = ?", [space]) do
            [%{"space_name" => space, "channel" => channel}] -> unmap(db, space, channel)
            [] -> {:error, "Nothing is mirrored from #{space}."}
          end
        end),
        call
      )
    end
  end

  defp dispatch("unmap", %{"channel" => channel}, call) when is_binary(channel) and channel != "" do
    with {:ok, channel} <- channel_name(channel) do
      unwrap(
        Store.transaction(call, fn db ->
          case Store.query(db, "select space_name, channel from mappings where channel = ?", [channel]) do
            [%{"space_name" => space, "channel" => channel}] -> unmap(db, space, channel)
            [] -> {:error, "Nothing is mirrored in ##{channel}."}
          end
        end),
        call
      )
    end
  end

  defp dispatch("unmap", _inputs, _call), do: {:error, "Say the space or the channel to stop mirroring."}

  defp dispatch("mappings", _inputs, call) do
    %{mappings: list_mappings(call)}
  end

  defp dispatch("retry_outbox", inputs, call) do
    if inputs["force"] == true do
      Store.transaction(call, fn db ->
        Store.query(db, "update outbox set status = 'pending', attempts = 0, next_attempt_at = ? where status = 'failed'", [Store.now_sec()])
        timed(db)
      end)
    end

    sent = deliver(call)

    [counts] =
      Store.transaction(call, fn db ->
        Store.query(db, "select coalesce(sum(status = 'pending'), 0) as pending, coalesce(sum(status = 'failed'), 0) as failed from outbox")
      end)

    %{sent: sent, pending: counts["pending"], failed: counts["failed"]}
  end

  defp unwrap({:ok, %{space: space} = answer}, call) do
    Call.tool(call, "google-chat-app", "unwatch_space", %{"space" => space})
    answer
  end

  defp unwrap({:error, why}, _call), do: {:error, why}

  defp mapped(db, space, channel) do
    case Store.query(db, "select channel, created_at from mappings where space_name = ?", [space]) do
      [%{"channel" => ^channel, "created_at" => created_at}] ->
        {:ok, created_at}

      [%{"channel" => other}] ->
        {:error, "#{space} is already mirrored in ##{other}. `unmap` it first."}

      [] ->
        case Store.query(db, "select space_name from mappings where channel = ?", [channel]) do
          [%{"space_name" => other}] -> {:error, "##{channel} is already mirrored in #{other}. `unmap` it first."}
          [] -> {:ok, nil}
        end
    end
  end

  defp put_mapping(db, space, channel, watch_state, watch_error) do
    with {:ok, existing} <- mapped(db, space, channel) do
      created_at = existing || Store.now_iso()

      if existing == nil do
        Store.query(
          db,
          "insert into mappings (space_name, channel, created_at, watch_state, watch_error) values (?, ?, ?, ?, ?)",
          [space, channel, created_at, watch_state, watch_error]
        )
      else
        Store.query(
          db,
          "update mappings set watch_state = ?, watch_error = ? where space_name = ?",
          [watch_state, watch_error, space]
        )
      end

      {:ok, %{space: space, channel: channel, created_at: created_at}}
    end
  end

  # What was mirrored stays where it is, and nothing of it is linked any more: a space mapped again starts afresh.
  defp unmap(db, space, channel) do
    for table <- ["outbox", "message_links", "thread_links", "mappings"],
        do: Store.query(db, "delete from #{table} where space_name = ?", [space])

    timed(db)
    {:ok, %{space: space, channel: channel, unmapped: true}}
  end

  # Watches the space for Chat → Agent Board. Where Workspace admin approval for reading is still pending, falls back to
  # one-way mapping (Agent Board → Chat) and records why so `map`, `mappings` and Agent Board's screen say so in words.
  defp try_watch(call, space) do
    try do
      Call.tool(call, "google-chat-app", "watch_space", %{"space" => space})
      {true, "watching", nil}
    rescue
      error ->
        msg = Exception.message(error)

        if admin_approval_error?(msg) do
          {false, "waiting_for_admin_approval", short_error(msg)}
        else
          reraise error, __STACKTRACE__
        end
    end
  end

  defp admin_approval_error?(msg) when is_binary(msg) do
    down = String.downcase(msg)
    (down =~ ~r/workspace admin|administrator approval|app authentication|chat\.app\.messages\.readonly/) and not (down =~ ~r/not a member|not in (this|the) space/)
  end

  defp list_mappings(call) do
    subs = live_subscriptions(call)
    now = DateTime.utc_now()

    Store.transaction(call, fn db ->
      rows =
        Store.query(
          db,
          "select space_name, channel, created_at, watch_state, watch_error from mappings order by created_at, space_name"
        )

      for %{"space_name" => space, "channel" => channel, "created_at" => created_at, "watch_state" => watch_state} <- rows do
        sub = Map.get(subs, space)
        expired? = sub != nil and sub_expired?(sub["expire_time"], now)
        watching = sub != nil and not expired?

        [%{"pending" => pending, "failed" => failed}] =
          Store.query(
            db,
            "select sum(case when status = 'pending' then 1 else 0 end) as pending, sum(case when status = 'failed' then 1 else 0 end) as failed from outbox where space_name = ?",
            [space]
          )

        last_error =
          case Store.query(db, "select last_error from outbox where space_name = ? and last_error is not null order by updated_at desc limit 1", [space]) do
            [%{"last_error" => err}] -> err
            [] -> nil
          end

        pending = pending || 0
        failed = failed || 0
        {state, tone} = describe_state(watching, expired?, watch_state, pending, failed)

        %{
          space: space,
          channel: channel,
          created_at: created_at,
          watching: watching,
          state: state,
          tone: tone,
          expires: sub && sub["expire_time"],
          last_event_at: sub && sub["last_event_at"],
          pending: pending,
          failed: failed,
          last_error: last_error
        }
      end
    end)
  end

  defp live_subscriptions(call) do
    try do
      status = Call.tool(call, "google-chat-app", "status", %{})
      for sub <- status["subscriptions"] || [], into: %{}, do: {sub["space"], sub}
    rescue
      _ -> %{}
    end
  end

  defp sub_expired?(expire_time, now) when is_binary(expire_time) do
    case DateTime.from_iso8601(expire_time) do
      {:ok, dt, _} -> DateTime.compare(dt, now) == :lt
      _ -> false
    end
  end

  defp sub_expired?(_, _), do: false

  defp describe_state(watching, expired?, watch_state, pending, failed) do
    inbound =
      cond do
        watching -> "Chat → Agent Board on"
        expired? -> "Chat → Agent Board paused (subscription expired)"
        watch_state == "waiting_for_admin_approval" -> "Chat → Agent Board waiting for your Workspace admin's approval"
        watch_state == "unwatched" -> "Chat → Agent Board off (not watching)"
        true -> "Chat → Agent Board off (not watching — run map again once your Workspace admin approves the Chat app)"
      end

    suffix =
      cond do
        failed > 0 -> "; #{failed} failed to send"
        pending > 0 -> "; #{pending} retrying"
        true -> ""
      end

    tone =
      cond do
        failed > 0 -> "error"
        not watching -> "warn"
        true -> "ok"
      end

    {"Agent Board → Chat on; #{inbound}#{suffix}", tone}
  end

  # --- Agent Board status hooks (shown on Agent Board's screens) ---

  @impl true
  def hook("agent-board.channel_status", about, call) do
    wanted = about["channel"]

    for m <- list_mappings(call), wanted == nil or m.channel == wanted, into: %{} do
      {m.channel, %{"label" => "Google Chat", "state" => m.state, "tone" => m.tone}}
    end
  end

  def hook("agent-board.message_status", %{"ids" => ids}, call) when is_list(ids) and ids != [] do
    placeholders = Enum.map_join(ids, ", ", fn _ -> "?" end)

    Store.transaction(call, fn db ->
      for %{"board_message_id" => id, "status" => status, "last_error" => err} <-
            Store.query(
              db,
              "select board_message_id, status, last_error from outbox where board_message_id in (#{placeholders}) and status in ('pending', 'failed')",
              ids
            ),
          into: %{} do
        text =
          case status do
            "failed" -> "Couldn't send to Google Chat: #{err || "unknown error"}"
            "pending" -> if(err, do: "Sending to Google Chat… (retrying: #{err})", else: "Sending to Google Chat…")
          end

        {id, %{"label" => "Google Chat", "status" => status, "text" => text}}
      end
    end)
  end

  def hook("agent-board.message_status", _about, _call), do: %{}

  # --- Google Chat to the board ---

  def hook("google-chat-app.message_created", %{"sender_type" => "BOT"}, _call), do: :ok

  def hook("google-chat-app.message_created", about, call) do
    if text?(about["text"]) do
      case inbound_state(call, about["space"], about["message"], about["thread"]) do
        nil -> :ok
        state -> post_from_chat(call, state, about)
      end
    else
      :ok
    end
  end

  def hook("google-chat-app.message_updated", %{"sender_type" => "BOT"}, _call), do: :ok

  def hook("google-chat-app.message_updated", about, call) do
    if text?(about["text"]) do
      case chat_message_link(call, about["message"]) do
        nil -> :ok
        link -> edit_from_chat(call, link, about["text"])
      end
    else
      :ok
    end
  end

  def hook("google-chat-app.message_deleted", about, call) do
    case chat_message_link(call, about["message"]) do
      nil ->
        :ok

      # Deleted on Agent Board first: a server that stops between them leaves the link, so the event sent again finds it.
      link ->
        Call.tool(call, "agent-board", "delete", %{"id" => link.board_message_id})
        forget(call, link.board_message_id)
        :ok
    end
  end

  def hook("google-chat-app.reaction_created", about, call), do: reaction_from_chat(call, about, false)

  def hook("google-chat-app.reaction_deleted", about, call), do: reaction_from_chat(call, about, true)

  # --- The board to Google Chat ---

  # A message's hooks may come in any order, from two servers: each change is kept by its revision, and a deletion
  # stays as a tombstone (`deleted` status), so nothing told late brings back what came after it.
  def hook("agent-board.message_posted", about, call) do
    told(call, about, 1)
    :ok
  end

  # An edit with nothing kept of its message yet came first: it's posted as it now is. One that doesn't say whether
  # its message is to be mirrored isn't.
  def hook("agent-board.message_edited", about, call) do
    told(call, about, about["revision"])
    :ok
  end

  def hook("agent-board.message_deleted", about, call) do
    id = about["id"]

    Store.transaction(call, fn db ->
      case {link_of(db, id), Store.query(db, "select status from outbox where board_message_id = ?", [id])} do
        # A message from Chat stays there: only its link goes.
        {%{origin: "chat"}, _} ->
          Store.query(db, "delete from message_links where board_message_id = ?", [id])

        {nil, []} ->
          with [%{"space_name" => space}] <- Store.query(db, "select space_name from mappings where channel = ?", [about["channel"]]),
               do: queue(db, %{id: id, root: about["root_id"] || id, space: space, channel: about["channel"], text: "", revision: 0, status: "deleted", deleted: true})

        # Google refused it, so nothing of it is in Chat.
        {nil, [%{"status" => "failed"}]} ->
          Store.query(db, "update outbox set deleted = 1, status = 'deleted', next_attempt_at = null where board_message_id = ?", [id])

        {link, []} ->
          queue(db, %{id: id, root: link.root, space: link.space, channel: about["channel"], text: "", revision: link.revision, deleted: true})

        {_link, [_]} ->
          due(db, id, "deleted = 1, status = case when status = 'deleted' then status else 'pending' end", [])
      end

      timed(db)
    end)

    deliver(call)
  end

  # A hook this app names but isn't told, as a newer version of it offers: nothing to do.
  def hook(_hook, _about, _call), do: :ok

  defp post_from_chat(call, state, about) do
    profile = profile_for(about["sender_name"] || about["sender"])
    text = about["text"]

    posted =
      if state.root do
        Call.tool(call, "agent-board", "reply", %{"id" => state.root, "body" => text, "profile" => profile, "no_sync" => true})
      else
        Call.tool(call, "agent-board", "post", %{
          "channel" => state.channel,
          "body" => text,
          "profile" => profile,
          "no_sync" => true
        })
      end

    Store.transaction(call, fn db ->
      if state.root == nil do
        Store.query(
          db,
          "insert or ignore into thread_links (board_root_id, space_name, chat_thread_name) values (?, ?, ?)",
          [posted["id"], about["space"], about["thread"]]
        )
      end

      Store.query(
        db,
        "insert or ignore into message_links (board_message_id, chat_message_name, board_root_id, space_name, origin) values (?, ?, ?, ?, 'chat')",
        [posted["id"], about["message"], posted["root_id"] || posted["id"], about["space"]]
      )
    end)

    :ok
  end

  defp edit_from_chat(call, link, text) do
    Call.tool(call, "agent-board", "edit", %{"id" => link.board_message_id, "body" => text})
    :ok
  end

  defp reaction_from_chat(_call, %{"sender_type" => "BOT"}, _remove), do: :ok

  defp reaction_from_chat(call, about, remove) do
    case chat_message_link(call, about["message"]) do
      nil ->
        :ok

      link ->
        Call.tool(call, "agent-board", "react", %{
          "id" => link.board_message_id,
          "emoji" => about["emoji"],
          "remove" => remove,
          "profile" => profile_for(about["sender_name"] || about["sender"]),
          "no_sync" => true
        })

        :ok
    end
  end

  # What Agent Board says of a message posted or edited at `revision`, kept where it's newer than what's kept.
  defp told(call, %{"id" => id} = about, revision) do
    root = about["root_id"] || id
    text = chat_text(about["profile"], about["display_author"], about["body"])
    mirrored = if revision == 1, do: about["no_sync"] != true, else: about["no_sync"] == false

    Store.transaction(call, fn db ->
      case {link_of(db, id), Store.query(db, "select revision from outbox where board_message_id = ?", [id])} do
        {%{origin: "chat"}, _} ->
          :ok

        {_link, [%{"revision" => kept}]} ->
          if revision > kept, do: due(db, id, "text = ?, revision = ?", [text, revision])

        {nil, []} ->
          # A reply whose thread isn't in Chat, nor on its way there, is left out, so it never lands there on its own.
          with true <- mirrored,
               [%{"space_name" => space}] <- Store.query(db, "select space_name from mappings where channel = ?", [about["channel"]]),
               true <- root == id or root_state(db, root, space) != :failed,
               do: queue(db, %{id: id, root: root, space: space, channel: about["channel"], text: text, revision: revision, deleted: false})

        {link, []} ->
          if revision > link.revision,
            do: queue(db, %{id: id, root: link.root, space: link.space, channel: about["channel"], text: text, revision: revision, deleted: false})
      end
    end)

    deliver(call)
  end

  # A message for Chat to hold, due now, in the transaction that decides it, with the timer that sends it again.
  # One that's linked already was sent: what Chat holds of it is unknown here (`sent` nil).
  defp queue(db, row) do
    now = Store.now_iso()
    status = Map.get(row, :status, "pending")

    Store.query(
      db,
      """
      insert into outbox (board_message_id, board_root_id, space_name, channel, text, revision, deleted, tried, status, attempts, next_attempt_at, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?)
      """,
      [row.id, row.root, row.space, row.channel || "", row.text, row.revision, if(row.deleted, do: 1, else: 0), status, if(status == "pending", do: Store.now_sec()), now, now]
    )

    timed(db)
  end

  # What Agent Board now says of a row, due now where it's pending.
  defp due(db, id, set, values) do
    Store.query(
      db,
      "update outbox set #{set}, next_attempt_at = case when status = 'pending' then ? else next_attempt_at end, updated_at = ? where board_message_id = ?",
      values ++ [Store.now_sec(), Store.now_iso(), id]
    )

    timed(db)
  end

  # How long a claimed row waits before another delivery takes it, as its server may have stopped mid-send, in seconds.
  @claimed 60

  # Brings Chat closer to the outbox, a row at a time, until none is due, and says how many steps Chat took. Each row
  # is claimed by moving it on a minute in the transaction that reads it, so another delivery passes it by, and one
  # that stops mid-send leaves it to the timer. A send of it twice still makes one message (`AgentBoardGoogleChat.Outbox`).
  defp deliver(call, done \\ 0) do
    case Store.transaction(call, &claim(&1, Store.now_sec())) do
      nil ->
        done

      :again ->
        deliver(call, done)

      {row, step} ->
        answer = act(call, row, step)
        Store.transaction(call, &answered(&1, row, step, answer, Store.now_sec()))
        deliver(call, done + if(match?({:ok, _}, answer), do: 1, else: 0))
    end
  end

  defp claim(db, now) do
    case Store.query(db, "select * from outbox where status = 'pending' and next_attempt_at <= ? order by created_at, rowid limit 1", [now]) do
      [] ->
        nil

      [found] ->
        row = row(found)
        root = if row.root != row.id, do: root_state(db, row.root, row.space)

        case Outbox.next(row, link_of(db, row.id), root) do
          {:wait, at} ->
            Store.query(db, "update outbox set next_attempt_at = ? where board_message_id = ?", [max(at || 0, now + 1), row.id])
            timed(db)
            :again

          {:fail, why} ->
            failed(db, row, why)
            timed(db)
            :again

          :done ->
            Store.query(db, "update message_links set revision = ? where board_message_id = ?", [row.revision, row.id])
            Store.query(db, "delete from outbox where board_message_id = ?", [row.id])
            timed(db)
            :again

          :drop ->
            tombstone(db, row.id)
            timed(db)
            :again

          step ->
            Store.query(db, "update outbox set tried = 1, next_attempt_at = ? where board_message_id = ?", [now + @claimed, row.id])
            timed(db)
            {row, step}
        end
    end
  end

  defp act(call, row, step) do
    {:ok, acted(call, row, step)}
  rescue
    error -> {:error, Exception.message(error), match?(%Call.Refused{}, error) or permanent_error?(Exception.message(error))}
  end

  defp acted(call, row, {:create, [first | rest], thread}) do
    made = send_message(call, row.space, first, thread, Outbox.request_id(row.id, 0))
    thread = thread || made["thread"]
    extras = for {part, n} <- Enum.with_index(rest, 1), do: send_message(call, row.space, part, thread, Outbox.request_id(row.id, n))["name"]
    # Sent once only, Chat holds what this send said; sent before, it may hold what an earlier one said.
    %{name: made["name"], thread: made["thread"], extras: extras, sent: if(row.tried, do: made["text"], else: first)}
  end

  defp acted(call, _row, {:edit, name, text}) do
    Call.tool(call, "google-chat-app", "edit", %{"message" => name, "text" => text})
    text
  end

  # A message already gone from Chat (404) is as good as deleted.
  defp acted(call, _row, {:delete, names}) do
    for name <- names do
      try do
        Call.tool(call, "google-chat-app", "delete", %{"message" => name})
      rescue
        error -> unless Exception.message(error) =~ ~r/with 404:/, do: reraise(error, __STACKTRACE__)
      end
    end

    nil
  end

  defp answered(db, row, step, answer, now) do
    # Unmapped meanwhile: what was sent stays in Chat, as everything mirrored before does.
    if Store.query(db, "select 1 from outbox where board_message_id = ?", [row.id]) != [] do
      recorded(db, row, step, answer, now)
      timed(db)
    end
  end

  defp recorded(db, row, {:create, _parts, _thread}, {:ok, made}, now) do
    if row.id == row.root,
      do: Store.query(db, "insert or ignore into thread_links (board_root_id, space_name, chat_thread_name) values (?, ?, ?)", [row.id, row.space, made.thread])

    Store.query(
      db,
      "insert or ignore into message_links (board_message_id, chat_message_name, board_root_id, space_name, origin, extra_chat_messages, revision) values (?, ?, ?, ?, 'board', ?, ?)",
      [row.id, made.name, row.root, row.space, if(made.extras != [], do: JSON.encode!(made.extras)), row.revision]
    )

    sent(db, row.id, made.sent, now)
    # Its thread's replies waiting for it go now.
    Store.query(db, "update outbox set next_attempt_at = ? where board_root_id = ? and board_message_id != ? and status = 'pending'", [now, row.id, row.id])
  end

  defp recorded(db, row, {:edit, _name, _text}, {:ok, text}, now), do: sent(db, row.id, text, now)

  defp recorded(db, row, {:delete, _names}, {:ok, nil}, _now) do
    Store.query(db, "delete from message_links where board_message_id = ?", [row.id])
    tombstone(db, row.id)
  end

  defp recorded(db, row, _step, {:error, why, permanent}, now) do
    attempts = row.attempts + 1

    if permanent or attempts > length(@backoff) do
      Logger.warning("agent-board-google-chat: couldn't send #{row.id} to #{row.space}: #{short_error(why)}")
      failed(db, row, short_error(why))
    else
      Store.query(
        db,
        "update outbox set attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? where board_message_id = ?",
        [attempts, now + Enum.at(@backoff, attempts - 1), short_error(why), Store.now_iso(), row.id]
      )
    end
  end

  # What Chat now holds of a row's first part; it's looked at again at once, and goes once Chat holds what Agent Board says.
  defp sent(db, id, text, now) do
    Store.query(
      db,
      "update outbox set sent = ?, attempts = 0, last_error = null, next_attempt_at = ?, updated_at = ? where board_message_id = ?",
      [text, now, Store.now_iso(), id]
    )
  end

  # What Agent Board deleted stays, done, so a hook told late, of its post or an edit, brings nothing back.
  defp tombstone(db, id),
    do: Store.query(db, "update outbox set status = 'deleted', next_attempt_at = null, last_error = null, updated_at = ? where board_message_id = ?", [Store.now_iso(), id])

  # A row Google refused, and the replies in its thread that were waiting for it.
  defp failed(db, row, why) do
    now = Store.now_iso()
    Store.query(db, "update outbox set status = 'failed', next_attempt_at = null, last_error = ?, updated_at = ? where board_message_id = ?", [why, now, row.id])

    if row.id == row.root do
      Store.query(
        db,
        "update outbox set status = 'failed', next_attempt_at = null, last_error = ?, updated_at = ? where board_root_id = ? and board_message_id != ? and status = 'pending' and board_message_id not in (select board_message_id from message_links)",
        ["The thread's first message couldn't be sent to Google Chat.", now, row.id, row.id]
      )
    end
  end

  # Sets the database's timer, in the transaction, for the outbox's first row due, or takes it away where none is.
  defp timed({database, db} = transaction) do
    [%{"at" => at}] = Store.query(transaction, "select min(next_attempt_at) as at from outbox where status = 'pending'")
    database.timer(db, "retry_outbox", %{}, at)
  end

  defp row(found) do
    %{
      id: found["board_message_id"],
      root: found["board_root_id"],
      space: found["space_name"],
      channel: found["channel"],
      text: found["text"],
      revision: found["revision"],
      sent: found["sent"],
      deleted: found["deleted"] == 1,
      tried: found["tried"] == 1,
      attempts: found["attempts"]
    }
  end

  # Where a reply's thread is in Chat: there, on its way, or nowhere it'll be.
  defp root_state(db, root, space) do
    case Store.query(db, "select chat_thread_name from thread_links where board_root_id = ? and space_name = ?", [root, space]) do
      [%{"chat_thread_name" => thread}] ->
        {:thread, thread}

      [] ->
        case Store.query(db, "select status, next_attempt_at from outbox where board_message_id = ?", [root]) do
          [%{"status" => "pending", "next_attempt_at" => at}] -> {:wait, at}
          _ -> :failed
        end
    end
  end

  defp link_of(db, id) do
    case Store.query(db, "select * from message_links where board_message_id = ?", [id]) do
      [link] ->
        %{
          name: link["chat_message_name"],
          root: link["board_root_id"],
          space: link["space_name"],
          origin: link["origin"],
          revision: link["revision"],
          extras: if(link["extra_chat_messages"] in [nil, ""], do: [], else: JSON.decode!(link["extra_chat_messages"]))
        }

      [] ->
        nil
    end
  end

  defp permanent_error?(msg), do: msg =~ ~r/with (400|403|404):/

  defp short_error(msg) when is_binary(msg) do
    msg |> String.split("\n", parts: 2) |> hd() |> String.trim() |> String.slice(0, 240)
  end

  defp send_message(call, space, text, thread, request_id) do
    inputs = %{"space" => space, "text" => text, "request_id" => request_id}
    inputs = if thread, do: Map.put(inputs, "thread", thread), else: inputs
    Call.tool(call, "google-chat-app", "send", inputs)
  end

  defp chat_text(profile, display_author, body) do
    who = if is_binary(profile) and profile != "", do: profile, else: display_author
    "*#{who}*\n#{body}"
  end

  defp inbound_state(call, space, message, thread) do
    Store.transaction(call, fn db ->
      with [%{"channel" => channel}] <- Store.query(db, "select channel from mappings where space_name = ?", [space]),
           [] <- Store.query(db, "select 1 from message_links where chat_message_name = ?", [message]) do
        root =
          case Store.query(db, "select board_root_id from thread_links where chat_thread_name = ? and space_name = ?", [
                 thread,
                 space
               ]) do
            [%{"board_root_id" => root}] -> root
            [] -> nil
          end

        %{channel: channel, root: root}
      else
        _ -> nil
      end
    end)
  end

  defp chat_message_link(call, message) do
    case Store.transaction(call, fn db ->
           Store.query(
             db,
             "select board_message_id, chat_message_name from message_links where chat_message_name = ?",
             [message]
           )
         end) do
      [%{"board_message_id" => id, "chat_message_name" => name}] ->
        %{board_message_id: id, chat_message_name: name}

      [] ->
        nil
    end
  end

  defp forget(call, board_message_id) do
    Store.transaction(call, fn db ->
      Store.query(db, "delete from message_links where board_message_id = ?", [board_message_id])
    end)
  end

  defp space_name(space) when is_binary(space) do
    if Regex.match?(@space, space),
      do: {:ok, space},
      else: {:error, "A space is named as Google Chat names it, spaces/..., and #{inspect(space)} isn't."}
  end

  defp space_name(_), do: {:error, "A space is required, named as Google Chat names it: spaces/..."}

  defp channel_name(channel) when is_binary(channel) do
    clean = String.trim_trailing(channel, "/")

    if Regex.match?(@channel, clean),
      do: {:ok, clean},
      else: {:error, "A channel is lowercase letters, digits, _ or - separated by / (e.g. dev, work/checkout)."}
  end

  defp channel_name(_), do: {:error, "A channel is required."}

  defp text?(text), do: is_binary(text) and text != ""

  defp profile_for(name) do
    clean =
      name
      |> to_string()
      |> String.replace(~r/[^A-Za-z0-9-]+/, "-")
      |> String.trim("-")

    String.slice("chat-" <> clean, 0, 32) |> String.trim_trailing("-")
  end
end
