defmodule GoogleChatApp.Store do
  @moduledoc """
  Google Chat App's SQLite schema, and the rows it keeps for whoever it's installed for: what the network set it up
  with, each space it watches with its Workspace Events subscription, whose its events are and the newest message
  caught up on, and the events it has already handled, so one Google sends twice is followed once.
  """
  alias OneCore.Call

  @schema [
    "create table config (name text primary key, value text not null)",
    "create table subscriptions (space text primary key, name text not null unique, expire_time text, created_at text not null)",
    "create table watchers (space text not null, owner text not null, primary key (space, owner)) without rowid",
    "create table seen_events (id text primary key, seen_at integer not null)",
    "create index seen_events_by_seen_at on seen_events (seen_at)",
    "alter table subscriptions add column last_event_at text",
    # A space's row is kept from before its subscription is made, so the name is null till then, with when the
    # messages caught up on reach, and how many times it was settled.
    "alter table subscriptions rename to watched_before",
    "create table subscriptions (space text primary key, name text unique, expire_time text, created_at text not null, last_event_at text, caught_up_to text not null, settled integer not null default 0)",
    "insert into subscriptions (space, name, expire_time, created_at, last_event_at, caught_up_to) select space, name, expire_time, created_at, last_event_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from watched_before",
    "drop table watched_before"
  ]

  def schema, do: @schema

  # How long an event is remembered, and how many at most: Pub/Sub sends one twice now and then, and the table never
  # grows without end.
  @seen_for 7 * 24 * 60 * 60 * 1000
  @seen_most 10_000

  def transaction(call, fun, options \\ []) do
    database = Call.app(call, "database")
    database.transaction(call, @schema, &fun.({database, &1}), options)
  end

  def query({database, db}, sql, values \\ []), do: database.query(db, sql, values)

  @doc "What it's set up with, each value by its name: `vault_item`, `pubsub_topic`, `display_name` and `webhook_path`."
  def config(call) do
    transaction(call, fn db ->
      for %{"name" => name, "value" => value} <- query(db, "select name, value from config"), into: %{}, do: {name, value}
    end)
  end

  @doc "Keeps `values` by name, or forgets those whose value is nil or empty."
  def save_config(call, values) do
    transaction(call, fn db ->
      for {name, value} <- values, do: put_value(db, name, value)
    end)
  end

  defp put_value(db, name, value) when value in [nil, ""],
    do: query(db, "delete from config where name = ?", [name])

  defp put_value(db, name, value),
    do: query(db, "insert into config (name, value) values (?, ?) on conflict (name) do update set value = excluded.value", [name, value])

  @doc "Every space it watches, by its name, with the subscription it watches it with."
  def subscriptions(call) do
    transaction(call, fn db ->
      for row <- query(db, "select space, name, expire_time, last_event_at from subscriptions where name is not null order by space"), do: row(row)
    end)
  end

  @doc "Every space someone watches, or whose subscription at Google may still be there: those `reconcile` looks at."
  def spaces(call) do
    transaction(call, fn db ->
      for %{"space" => space} <- query(db, "select space from subscriptions union select space from watchers order by space"), do: space
    end)
  end

  @doc "The space's row: the subscription it was last seen with (nil before one's made), or nil where it has none."
  def subscription(call, space) do
    transaction(call, fn db ->
      case query(db, "select space, name, expire_time, last_event_at from subscriptions where space = ?", [space]) do
        [row] -> row(row)
        [] -> nil
      end
    end)
  end

  defp row(%{"space" => space, "name" => name, "expire_time" => expire, "last_event_at" => last_event_at}),
    do: %{space: space, subscription: name, expire_time: expire, last_event_at: last_event_at}

  @doc "Records when `subscription` last delivered an event."
  def touch_event(db, name) when is_binary(name),
    do: query(db, "update subscriptions set last_event_at = ? where name = ?", [DateTime.utc_now() |> DateTime.to_iso8601(), name])

  def touch_event(_db, _name), do: :ok

  @doc """
  Keeps that `space`'s events are for `owner` too, a user, a group or the network, with the space's row, before Google
  is asked anything: so a subscription a stop leaves at Google is one the app knows to look for. Messages are caught up
  on from now.
  """
  def watch(call, space, owner) do
    transaction(call, fn db ->
      query(db, "insert or ignore into watchers (space, owner) values (?, ?)", [space, owner])
      now = DateTime.utc_now() |> DateTime.to_iso8601()
      query(db, "insert or ignore into subscriptions (space, created_at, caught_up_to) values (?, ?, ?)", [space, now, now])
    end)
  end

  @doc "Stops `space`'s events being for `owner`, and says whether they were."
  def unwatch(call, space, owner) do
    transaction(call, fn db -> query(db, "delete from watchers where space = ? and owner = ? returning 1", [space, owner]) != [] end)
  end

  @doc """
  What `reconcile` starts from for `space`, as the database is now (`latest`, `Database.transaction/4`): whether
  anyone watches it, and how many times what Google holds of it was settled (`settle/4`).
  """
  def look(call, space), do: transaction(call, &looked(&1, space), latest: true)

  defp looked(db, space) do
    %{
      watched: query(db, "select 1 from watchers where space = ? limit 1", [space]) != [],
      settled: with([%{"settled" => n}] <- query(db, "select settled from subscriptions where space = ?", [space]), do: n, else: (_ -> nil))
    }
  end

  @doc """
  Keeps what Google was brought to for `space`, `kept` (a subscription, or nil), where nothing changed since `look/2`
  gave `seen`: nobody started or stopped watching, and nobody else settled it. Says `:settled`, or `:changed` where
  something did, keeping nothing, as what Google holds is then to be looked at again. A space nobody watches, with
  nothing at Google, is forgotten.
  """
  def settle(call, space, seen, kept) do
    transaction(call, fn db ->
      cond do
        looked(db, space) != seen ->
          :changed

        seen.watched ->
          query(db, "update subscriptions set name = ?, expire_time = ?, settled = settled + 1 where space = ?", [kept.subscription, kept.expire_time, space])
          :settled

        true ->
          query(db, "delete from subscriptions where space = ?", [space])
          :settled
      end
    end)
  end

  @doc "When the newest message caught up on in `space` was posted: messages after it are listed to catch up on."
  def caught_up_to(call, space) do
    transaction(call, fn db ->
      with [%{"caught_up_to" => at}] <- query(db, "select caught_up_to from subscriptions where space = ?", [space]), do: at, else: (_ -> nil)
    end)
  end

  @doc """
  Handles each of `messages` (what `GoogleChatApp.Api.payload/1` makes of one) posted in `space` that wasn't handled
  as it came, with `fun` given the transaction's database, whose events are for, and the message, and keeps the newest's
  time as what's caught up to. Says whether it handled any.
  """
  def caught_up(call, space, messages, fun) do
    transaction(call, fn {_database, raw} = db ->
      watchers = for %{"owner" => owner} <- query(db, "select owner from watchers where space = ?", [space]), do: owner
      handled = for message <- messages, first?(db, created(message["message"])), whose <- watchers, do: fun.(raw, whose, message)

      with [%{"caught_up_to" => since}] <- query(db, "select caught_up_to from subscriptions where space = ?", [space]) do
        latest = Enum.max_by([since | Enum.map(messages, & &1["create_time"])], &time/1, DateTime)
        query(db, "update subscriptions set caught_up_to = ? where space = ?", [latest, space])
      end

      handled != []
    end)
  end

  defp time(at) do
    {:ok, time, _offset} = DateTime.from_iso8601(at)
    time
  end

  @doc """
  What an event is known by, to handle it once: a message's creation by the message, however it came (a push, or
  being caught up on), and anything else by Google's id for the event.
  """
  def created(message), do: "created:" <> message

  @doc "Whose the events of the space the subscription `name` watches are."
  def watchers(call, subscription: name) do
    transaction(call, fn db ->
      for %{"owner" => owner} <- query(db, "select w.owner from watchers w join subscriptions s on s.space = w.space where s.name = ? order by w.owner", [name]),
          do: owner
    end)
  end

  @doc """
  Handles the event `id` where it hasn't been, with `fun` given the transaction's database: it's remembered as handled
  in that same transaction, so it's handled once, or, where its server stops first, not at all, and Pub/Sub sends it
  again (`pubsub-push-ack`). The ones it needn't keep any more are forgotten. Says whether it handled it.
  """
  def unseen(call, id, fun) do
    transaction(call, fn db ->
      if first?(db, id) do
        fun.(db)
        true
      else
        false
      end
    end)
  end

  # Whether the event `id` is handled for the first time, in the transaction that handles it: it's remembered as
  # handled there, and the ones it needn't keep any more are forgotten.
  defp first?(db, id) do
    now = System.system_time(:millisecond)

    case query(db, "select id from seen_events where id = ?", [id]) do
      [] ->
        query(db, "insert into seen_events (id, seen_at) values (?, ?)", [id, now])
        query(db, "delete from seen_events where seen_at < ?", [now - @seen_for])
        query(db, "delete from seen_events where id in (select id from seen_events order by seen_at desc limit -1 offset ?)", [@seen_most])
        true

      [_seen] ->
        false
    end
  end
end
