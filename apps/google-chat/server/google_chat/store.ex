defmodule GoogleChat.Store do
  @moduledoc """
  Google Chat's SQLite schema, and the rows it keeps. A person's are each space they watch, or stopped watching while
  its subscription at Google may still be there, with the account it's watched as, its Workspace Events subscription,
  the newest message caught up on, and the events they've already been told, so one Google sends twice is told once.
  Whoever the app is installed for keeps what the network set it up with, and whose each subscription is.
  """
  alias OneCore.Call

  @schema [
    "create table config (name text primary key, value text not null)",
    "create table subscriptions (space text primary key, name text not null, account text, expire_time text, created_at text not null)",
    "create table routes (subscription text primary key, owner text not null)",
    "create table seen_events (id text primary key, seen_at integer not null)",
    "create index seen_events_by_seen_at on seen_events (seen_at)",
    # A space's row is kept from before its subscription is made, so the name is null till then, with whether its
    # person still watches it, when the messages caught up on reach, and how many times it was settled.
    "alter table subscriptions rename to watched_before",
    "create table subscriptions (space text primary key, name text unique, account text, expire_time text, created_at text not null, watched integer not null default 1, caught_up_to text not null, settled integer not null default 0)",
    "insert into subscriptions (space, name, account, expire_time, created_at, caught_up_to) select space, name, account, expire_time, created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') from watched_before",
    "drop table watched_before"
  ]

  def schema, do: @schema

  # How long an event is remembered, and how many at most: Pub/Sub sends one twice now and then, and the table never
  # grows without end.
  @seen_for 7 * 24 * 60 * 60 * 1000
  @seen_most 10_000

  # How often a person's watches are looked at: Google ends a subscription four hours after it was last renewed, and
  # one is renewed once it ends within two.
  @every 1800

  def transaction(call, fun, options \\ []) do
    database = Call.app(call, "database")
    database.transaction(call, @schema, &fun.({database, &1}), options)
  end

  def query({database, db}, sql, values \\ []), do: database.query(db, sql, values)

  @doc "What it's set up with, each value by its name: `pubsub_topic` and `webhook_path`."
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

  @doc "Every space its person watches that has a subscription, by its name."
  def subscriptions(call) do
    transaction(call, fn db ->
      for row <- query(db, "select space, name, account, expire_time from subscriptions where watched = 1 and name is not null order by space"),
          do: row(row)
    end)
  end

  @doc "Every space its person watches, or whose subscription at Google may still be there: those `reconcile` looks at."
  def spaces(call) do
    transaction(call, fn db -> for %{"space" => space} <- query(db, "select space from subscriptions order by space"), do: space end)
  end

  defp row(%{"space" => space, "name" => name, "account" => account, "expire_time" => expire}),
    do: %{space: space, subscription: name, account: account, expire_time: expire}

  @doc """
  Keeps that its person watches `space`, as `account` (or the account it's already watched as), before Google is asked
  anything: so a subscription a stop leaves at Google is one the app knows to look for. Messages are caught up on from
  now, and their watches are looked at every half hour from the next, by a timer kept with them (`Database.timer/5`).
  """
  def watch(call, space, account) do
    transaction(call, fn {database, raw} = db ->
      now = DateTime.utc_now()
      at = DateTime.to_iso8601(now)

      query(
        db,
        "insert into subscriptions (space, account, created_at, caught_up_to) values (?, ?, ?, ?) on conflict (space) do update set watched = 1",
        [space, account, at, at]
      )

      database.timer(raw, "renew_subscriptions", %{}, (div(DateTime.to_unix(now), @every) + 1) * @every, @every)
    end)
  end

  @doc "Keeps that its person stops watching `space`, and says whether they were."
  def unwatch(call, space) do
    transaction(call, fn db -> query(db, "update subscriptions set watched = 0 where space = ? and watched = 1 returning 1", [space]) != [] end)
  end

  @doc """
  What `reconcile` starts from for `space`, as the database is now (`latest`, `Database.transaction/4`): whether its
  person watches it, as which account, the subscription it was last settled on and how many times it was (`settle/4`),
  nil where it has no row.
  """
  def look(call, space), do: transaction(call, &looked(&1, space), latest: true)

  defp looked(db, space) do
    case query(db, "select watched, account, name, settled from subscriptions where space = ?", [space]) do
      [row] -> %{watched: row["watched"] == 1, account: row["account"], subscription: row["name"], settled: row["settled"]}
      [] -> %{watched: false, account: nil, subscription: nil, settled: nil}
    end
  end

  @doc """
  Keeps what Google was brought to for `space`, `kept` (a subscription, or nil), where nothing changed since `look/2`
  gave `seen`: its person didn't start or stop watching it, and nobody else settled it. Says `:settled`, or `:changed`
  where something did, keeping nothing, as what Google holds is then to be looked at again. A space they don't watch,
  with nothing at Google, is forgotten, and with their last, the timer that looks at them.
  """
  def settle(call, space, seen, kept) do
    transaction(call, fn {database, raw} = db ->
      cond do
        looked(db, space) != seen ->
          :changed

        seen.watched ->
          query(db, "update subscriptions set name = ?, expire_time = ?, settled = settled + 1 where space = ?", [kept.subscription, kept.expire_time, space])
          :settled

        true ->
          query(db, "delete from subscriptions where space = ?", [space])
          if query(db, "select 1 from subscriptions limit 1") == [], do: database.timer(raw, "renew_subscriptions", %{}, nil)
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
  Handles each of `messages` (what `GoogleChat.Api.payload/1` makes of one) posted in `space` that wasn't handled as it
  came, with `fun` given the transaction's database and the message, where its person still watches it, and keeps the
  newest's time as what's caught up to. Says whether it handled any.
  """
  def caught_up(call, space, messages, fun) do
    transaction(call, fn {_database, raw} = db ->
      case query(db, "select caught_up_to from subscriptions where space = ? and watched = 1", [space]) do
        [%{"caught_up_to" => since}] ->
          handled = for message <- messages, first?(db, created(message["message"])), do: fun.(raw, message)
          latest = Enum.max_by([since | Enum.map(messages, & &1["create_time"])], &time/1, DateTime)
          query(db, "update subscriptions set caught_up_to = ? where space = ?", [latest, space])
          handled != []

        [] ->
          false
      end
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

  @doc """
  Handles the event `id`, from the subscription `name`, with `fun` given the transaction's database, where `name` is
  the one its person watches a space with and it hasn't been handled: it's remembered as handled in that same
  transaction, so it's handled once, or, where its server stops first, not at all, and Pub/Sub sends it again
  (`pubsub-push-ack`). Says whether it handled it.
  """
  def delivered(call, name, id, fun) do
    transaction(call, fn {_database, raw} = db ->
      if query(db, "select 1 from subscriptions where name = ? and watched = 1", [name]) != [] and first?(db, id) do
        fun.(raw)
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

  @doc "Keeps whose the subscription `name` is, a user, or forgets it where that's nil."
  def save_route(call, name, nil), do: transaction(call, fn db -> query(db, "delete from routes where subscription = ?", [name]) end)

  def save_route(call, name, owner) do
    transaction(call, fn db ->
      query(db, "insert into routes (subscription, owner) values (?, ?) on conflict (subscription) do update set owner = excluded.owner", [name, owner])
    end)
  end

  @doc "Whose the subscription `name` is, or nil where it's nobody's."
  def route(_call, nil), do: nil

  def route(call, name) do
    transaction(call, fn db ->
      case query(db, "select owner from routes where subscription = ?", [name]) do
        [%{"owner" => owner}] -> owner
        [] -> nil
      end
    end)
  end
end
