defmodule GreptimeDB.Rules do
  @moduledoc """
  The network's alert rules, kept in the app's database, and their evaluation each minute (the job `evaluate`): each
  rule's query is run on GreptimeDB, what it gave is decided on (`GreptimeDB.Alerts`), each candidate is judged
  (`GreptimeDB.Judge`), and an alert that fires or resolves is said as an event, `greptimedb.alert_firing` or
  `greptimedb.alert_resolved`, which an agent subscribes to (`events/subscribe`). Every candidate is kept with its
  verdict for 30 days (`alert_candidates`), so whoever tunes the rules and the judge reads what was sent and what
  wasn't, and why.
  """
  alias GreptimeDB.{Alerts, Judge}
  alias OneCore.{Call, Events}
  require Logger

  # Applied in order, once each, by position: a new one goes at the end, never between.
  @schema [
    "create table if not exists alert_rules (name text primary key, sql text not null, for_seconds integer not null, keep_firing_for integer not null, description text not null, updated_at integer not null, last_error text)",
    "create table if not exists alert_instances (rule text not null, key text not null, alert text not null, primary key (rule, key))",
    "create table if not exists alert_candidates (id integer primary key autoincrement, at integer not null, rule text not null, labels text not null, value real, sent integer, kind text, reason text, model text)",
    "create table if not exists alert_settings (id integer primary key, model text, prompt text, notes text)",
    "alter table alert_candidates add column answers text",
    "alter table alert_settings drop column prompt",
    "alter table alert_settings drop column notes",
    "alter table alert_candidates add column judged integer"
  ]

  # How long candidates are kept, in seconds.
  @kept 30 * 86_400

  # The rule no query can be: GreptimeDB not taking the network's telemetry, which no rule on GreptimeDB can see,
  # decided from the batches the network's servers send it (`GreptimeDB.ingest/1`), judged and said as every other is.
  @arriving %{
    "name" => "telemetry not arriving",
    "sql" => nil,
    "for" => 0,
    "keep_firing_for" => 1200,
    "description" =>
      "GreptimeDB, the network's telemetry, hasn't taken a batch for 20 minutes or more (value: minutes since the oldest telemetry it hasn't taken; detail: why the last batch failed). While it doesn't, no other rule runs, so nothing else can fire. A release moves it, and it's back within 2-4 minutes."
  }

  # How long telemetry waits to be taken before it's an alert, in minutes.
  @behind 20

  # When the network took a build lately, in seconds, from its telemetry: each server's first spans at a build it hadn't
  # reported in the 4 hours before (the edge's deploy puts the Cloudflare fallback at it too), and each 10 minutes'
  # first update of a device. A candidate that began just after one is judged knowing it (`GreptimeDB.Alerts`), which is
  # how a release's burst is told from a fault.
  @releases """
  WITH took AS (
    SELECT min(timestamp) AS first
    FROM opentelemetry_traces
    WHERE service_name = 'one-server' AND "resource_attributes.service.version" IS NOT NULL AND timestamp > now() - INTERVAL '4 hours'
    GROUP BY "resource_attributes.host.name", "resource_attributes.service.version")
  SELECT to_unixtime(first) AS at FROM took WHERE first > now() - INTERVAL '30 minutes'
  UNION ALL
  SELECT to_unixtime(min(timestamp)) FROM opentelemetry_logs
  WHERE body = 'one.client.updated' AND timestamp > now() - INTERVAL '30 minutes'
  GROUP BY date_bin(INTERVAL '10 minutes', timestamp)
  """

  @doc "Every rule, with its alerts as they are now."
  def list(call) do
    transaction(call, fn db ->
      instances =
        Enum.group_by(query(db, "select rule, alert from alert_instances"), & &1["rule"], &JSON.decode!(&1["alert"]))

      for rule <- [@arriving | Enum.map(query(db, "select * from alert_rules order by name"), &shown/1)] do
        Map.put(rule, "alerts", instances[rule["name"]] || [])
      end
    end)
  end

  @doc "Adds the rule `name`, or changes it: the alerts it has stay, and are decided on by the rule as it is now."
  def set(call, %{"name" => name, "sql" => sql} = rule) do
    if name == @arriving["name"],
      do: raise(Call.Refused, "\"#{name}\" is GreptimeDB's own rule, which no query can be: give yours another name")

    now = System.system_time(:second)

    transaction(call, fn db ->
      query(
        db,
        "insert or replace into alert_rules (name, sql, for_seconds, keep_firing_for, description, updated_at, last_error) values (?, ?, ?, ?, ?, ?, null)",
        [name, sql, rule["for"] || 0, rule["keep_firing_for"] || 0, rule["description"] || "", now]
      )
    end)

    %{name: name}
  end

  @doc "Removes the rule `name` and its alerts, none of which resolves."
  def remove(call, name) do
    transaction(call, fn db ->
      query(db, "delete from alert_rules where name = ?", [name])
      query(db, "delete from alert_instances where rule = ?", [name])
    end)

    %{name: name}
  end

  @doc "The candidates judged since `since` (seconds since 1970), newest first, each with its verdict: at most `limit`."
  def candidates(call, since, limit) do
    rows =
      transaction(
        call,
        &query(&1, "select * from alert_candidates where at >= ? order by at desc limit ?", [since, limit])
      )

    for row <- rows, do: candidate(row)
  end

  @doc "Which model the judge is: the network's own, or nil for the default, beside the default."
  def judge(call), do: %{model: settings(call)["model"], default_model: Judge.model()}

  @doc "Sets which model the judge is, and an empty one back to the default."
  def set_judge(call, %{"model" => model}) do
    transaction(call, fn db ->
      query(db, "insert or replace into alert_settings (id, model) values (1, ?)", [if(model != "", do: model)])
    end)

    judge(call)
  end

  @doc """
  Evaluates every rule once, with `sql`, which runs a query on GreptimeDB, or none of those where it's `nil`: each
  rule's alerts move on, and each candidate is judged. A rule whose query fails keeps its alerts as they were, and says
  why in `alert_rules`. `arriving` is how the last batch sent to GreptimeDB went (`GreptimeDB.ingest/1`), which
  `telemetry not arriving` is of: `{minutes, why}`, how long the oldest telemetry it hasn't taken has waited and why
  the batch failed, or `nil` where a batch hasn't just been sent, which leaves its alerts as they were.
  """
  def evaluate(%Call{} = call, sql, arriving \\ nil) do
    now = System.system_time(:second)
    rules = if sql, do: Enum.map(transaction(call, &query(&1, "select * from alert_rules")), &shown/1), else: []

    queried = for rule <- rules, do: {rule, fn -> rows(sql, rule["sql"]) end}
    built_in = if arriving, do: [{@arriving, fn -> {:ok, arriving(arriving)} end}], else: []
    releases = if sql, do: releases(sql), else: []

    judging =
      for {rule, rows} <- queried ++ built_in, judge <- evaluated(call, rows, rule, now, releases), do: judge

    for {rule, key, alert} <- judging, do: judged(call, sql, rule, key, alert, releases)
    Events.deliver(call)
    %{rules: length(rules), judged: length(judging)}
  end

  @doc """
  Tells the network's edge who's subscribed to its alerts (`greptimedb.alert_firing`), each webhook and its secret,
  which the edge sends its own alert to where no server answers (`core/edge/relay/outage.ts`): what a network with no
  server can't send itself, once they change. Where the edge can't be told, it's told at the next evaluation.
  """
  def subscribed(call) do
    if address = Application.get_env(:one_core, :address) do
      subscriptions =
        transaction(call, fn db ->
          if query(db, "select 1 from sqlite_master where name = 'events_subscriptions'") != [],
            do:
              query(
                db,
                "select id, url, secret from events_subscriptions where name = 'greptimedb.alert_firing' and active = 1"
              ),
            else: []
        end)

      body = JSON.encode!(%{subscriptions: subscriptions, network: address})
      path = "/relay/subscriptions"

      # Told again only once they change, or this server starts, as rules are evaluated each minute.
      if :persistent_term.get({__MODULE__, :told}, nil) != body do
        response =
          OneCore.Edge.ask!(
            [method: :post, url: address <> path, body: body, headers: [{"content-type", "application/json"}]],
            path
          )

        if response.status == 204,
          do: :persistent_term.put({__MODULE__, :told}, body),
          else: Logger.warning("The edge wasn't told who's subscribed to alerts: it answered #{response.status}")
      end
    end
  rescue
    error -> Logger.warning("The edge wasn't told who's subscribed to alerts: #{Exception.message(error)}")
  end

  # `telemetry not arriving`'s rows, from how the last batch went.
  defp arriving({minutes, why}) when minutes >= @behind,
    do: [%{"labels" => %{"app" => "greptimedb"}, "value" => minutes, "detail" => why}]

  defp arriving(_), do: []

  # When the network took a build in the last 30 minutes (`@releases`): none where the query fails, as nothing is known of
  # releases then, and what's found is judged as it was before them.
  defp releases(sql) do
    %{"results" => [%{"rows" => rows} | _]} = sql.(@releases)
    for [at] <- rows, do: trunc(number(at))
  rescue
    error ->
      Logger.warning("When the network took a build lately wasn't read: #{Exception.message(error)}")
      []
  catch
    :exit, why ->
      Logger.warning("When the network took a build lately wasn't read: #{inspect(why)}")
      []
  end

  # The clients and hosts whose calls logged the error a candidate is about, as `[%{"client", "host", "calls"}]`, most
  # calls first: the error logs that start like the longest text in its labels and detail (a rule's kinds have numbers
  # taken out as `#`), joined by trace to the `mcp` span of the call, which names the client (`mcp.client.name`) and
  # the host it ran on. None where no log reads like it or the query fails: the judge is then told nothing of callers.
  defp callers(nil, _alert), do: []

  defp callers(sql, alert) do
    text =
      [alert["detail"] | Map.values(alert["labels"] || %{})]
      |> Enum.reject(&is_nil/1)
      |> Enum.max_by(&String.length/1, fn -> "" end)

    if String.length(text) < 20 do
      []
    else
      pattern = text |> String.replace("'", "''") |> String.replace(["\\", "…"], "") |> String.replace("#", "%")
      seconds = System.system_time(:second) - alert["since"] + 300

      %{"results" => [%{"rows" => rows} | _]} =
        sql.("""
        SELECT t."span_attributes.mcp.client.name" AS client, t."resource_attributes.host.name" AS host, count(DISTINCT l.trace_id) AS calls
        FROM opentelemetry_logs l JOIN opentelemetry_traces t ON t.trace_id = l.trace_id
        WHERE l.severity_number >= 17 AND l.body LIKE '#{pattern}%' AND l.timestamp > now() - INTERVAL '#{seconds} seconds'
          AND t.timestamp > now() - INTERVAL '#{seconds} seconds' AND t."span_attributes.mcp.client.name" IS NOT NULL
        GROUP BY client, host ORDER BY calls DESC LIMIT 5
        """)

      for [client, host, calls] <- rows, do: %{"client" => client, "host" => host, "calls" => trunc(number(calls))}
    end
  rescue
    error ->
      Logger.warning("Which clients' calls logged a candidate wasn't read: #{Exception.message(error)}")
      []
  catch
    :exit, why ->
      Logger.warning("Which clients' calls logged a candidate wasn't read: #{inspect(why)}")
      []
  end

  # What the network's own servers did about a build from 30 minutes before a candidate began until now, as lines the
  # judge reads: each build the edge published (when its servers began restarting, when all were up to date, or why one
  # went back, from the edge's `network update` spans) and each server start with the build it took (`server start`: its
  # span ends when the server is ready). Times are minutes from when the candidate began, so a model needn't weigh dates.
  # `[]` where none happened, and `nil` where the query fails: the judge is then told nothing of it.
  defp took(nil, _alert), do: nil

  defp took(sql, alert) do
    seconds = System.system_time(:second) - alert["since"] + 1800

    %{"results" => [%{"rows" => builds} | _]} =
      sql.("""
      SELECT "span_attributes.one.update.build" AS build, to_unixtime(min(timestamp)) AS published,
        to_unixtime(min(timestamp_end) FILTER (WHERE "span_attributes.one.update.status" = 'restarting')) AS restarting,
        to_unixtime(min(timestamp_end) FILTER (WHERE "span_attributes.one.update.status" = 'up_to_date' AND duration_nano > 0)) AS done,
        max(CAST(span_status_message AS VARCHAR)) FILTER (WHERE span_status_code = 'STATUS_CODE_ERROR') AS went_back
      FROM opentelemetry_traces WHERE span_name = 'network update' AND timestamp_end > now() - INTERVAL '#{seconds} seconds'
      GROUP BY build ORDER BY published
      """)

    %{"results" => [%{"rows" => starts} | _]} =
      sql.("""
      SELECT "resource_attributes.host.name" AS host, "resource_attributes.service.version" AS build, to_unixtime(timestamp) AS began, to_unixtime(timestamp_end) AS ready
      FROM opentelemetry_traces WHERE span_name = 'server start' AND timestamp > now() - INTERVAL '#{seconds} seconds' ORDER BY timestamp
      """)

    at = fn t ->
      case round((number(t) - alert["since"]) / 60) do
        m when m < 0 -> "#{-m} min before it began"
        0 -> "as it began"
        m -> "#{m} min after it began"
      end
    end

    rose = alert["rose"] || alert["since"]
    last_ready = starts |> Enum.map(fn [_, _, _, ready] -> number(ready) end) |> Enum.max(fn -> nil end)

    updates =
      for [build, published, restarting, done, back] <- builds do
        Enum.join(
          [
            "Build #{build} was published #{at.(published)}",
            if(restarting,
              do: "its servers began restarting #{at.(restarting)}",
              else: "its servers had not begun restarting"
            ),
            if(done, do: "every server was up to date #{at.(done)}", else: "the update was not done")
          ] ++ if(back in [nil, ""], do: [], else: ["a server kept its old build (#{String.slice(back, 0, 100)})"]),
          "; "
        )
      end

    server_starts =
      for [host, build, began, ready] <- starts,
          do:
            "Server #{host} started build #{build} #{at.(began)} and was ready #{round(number(ready) - number(began))} s later"

    nothing = if builds == [] and starts == [], do: ["no build was published and no server restarted"], else: []

    after_ready =
      case last_ready do
        nil ->
          ""

        ready ->
          ", and #{abs(round((rose - ready) / 60))} min #{if rose >= ready, do: "after", else: "before"} the last server was ready"
      end

    unfinished = Enum.count(builds, fn [_, _, restarting, done, _] -> restarting != nil and done == nil end)

    slowest =
      starts |> Enum.map(fn [_, _, began, ready] -> round(number(ready) - number(began)) end) |> Enum.max(fn -> nil end)

    summary =
      if slowest,
        do: [
          "In short: #{length(starts)} server starts, each ready within #{slowest} s, and " <>
            if(unfinished > 0,
              do: "#{unfinished} update#{if unfinished > 1, do: "s"} that began restarting did not finish",
              else: "every update that began restarting finished"
            )
        ],
        else: []

    summary ++
      updates ++
      server_starts ++
      nothing ++ ["Its value last rose #{round((rose - alert["since"]) / 60)} min after it began#{after_ready}"]
  rescue
    error ->
      Logger.warning("What the servers did about builds around a candidate wasn't read: #{Exception.message(error)}")
      nil
  catch
    :exit, why ->
      Logger.warning("What the servers did about builds around a candidate wasn't read: #{inspect(why)}")
      nil
  end

  # One rule's evaluation, of what `rows` gives: its alerts moved on, and those that resolved said, in one transaction.
  # Gives each candidate to judge.
  defp evaluated(call, rows, rule, now, releases) do
    case rows.() do
      {:ok, rows} ->
        transaction(call, fn db ->
          query(db, "update alert_rules set last_error = null where name = ? and last_error is not null", [rule["name"]])

          was = alerts(db, rule["name"])

          {alerts, actions} =
            Alerts.evaluate(
              was,
              rows,
              rule,
              now,
              fn -> Base.url_encode64(:crypto.strong_rand_bytes(9)) end,
              releases
            )

          write(db, rule["name"], was, alerts)

          for action <- actions, reduce: [] do
            judging ->
              case action do
                {:judge, key, alert} ->
                  [{rule, key, alert} | judging]

                {:resolve, _key, alert} ->
                  Events.emit(call, "alert_resolved", payload(rule, alert), elem(db, 1))
                  judging
              end
          end
        end)

      {:error, why} ->
        transaction(call, &query(&1, "update alert_rules set last_error = ? where name = ?", [why, rule["name"]]))
        []
    end
  end

  # A candidate judged, and the verdict taken where it's still that claim's, in one transaction with the event it
  # implies and the candidate kept.
  defp judged(call, sql, rule, key, alert, releases) do
    {settings, context} = transaction(call, &{settings(&1), context(&1)})

    candidate =
      Map.merge(Map.take(alert, ["labels", "value", "detail", "since", "rose"]), %{
        "rule" => rule["name"],
        "description" => rule["description"],
        "callers" => callers(sql, alert),
        "took" => took(sql, alert)
      })

    verdict =
      Judge.ask(
        call,
        candidate,
        Map.merge(context, %{"releases" => releases, "now" => System.system_time(:second)}),
        settings
      )

    now = System.system_time(:second)

    transaction(call, fn db ->
      was = alerts(db, rule["name"])
      {alerts, action} = Alerts.judged(was, key, alert["claim"], verdict, now)
      write(db, rule["name"], was, alerts)

      if action do
        query(
          db,
          "insert into alert_candidates (at, judged, rule, labels, value, sent, kind, reason, answers, model) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            alert["since"],
            now,
            rule["name"],
            JSON.encode!(alert["labels"]),
            number(alert["value"]),
            if(verdict["send"], do: 1, else: 0),
            verdict["kind"],
            verdict["reason"],
            verdict["answers"] && JSON.encode!(verdict["answers"]),
            verdict["model"]
          ]
        )

        query(db, "delete from alert_candidates where at < ?", [now - @kept])
      end

      with {:fire, _key, fired} <- action, do: Events.emit(call, "alert_firing", payload(rule, fired), elem(db, 1))
    end)
  end

  # What the judge is shown beside the candidate: what's firing now.
  defp context(db) do
    firing =
      for %{"rule" => rule, "alert" => alert} <- query(db, "select rule, alert from alert_instances"),
          alert = JSON.decode!(alert),
          alert["state"] == "firing",
          do: Map.merge(Map.take(alert, ["labels", "value", "detail", "since", "kind", "reason"]), %{"rule" => rule})

    %{"firing" => firing}
  end

  defp candidate(row) do
    %{
      "at" => row["at"],
      "judged" => row["judged"],
      "rule" => row["rule"],
      "labels" => JSON.decode!(row["labels"]),
      "value" => row["value"],
      "sent" => row["sent"] == 1,
      "kind" => row["kind"],
      "reason" => row["reason"],
      "answers" => row["answers"] && JSON.decode!(row["answers"]),
      "model" => row["model"]
    }
  end

  # The event said of an alert: the rule, the alert's labels and value, when it began, and a summary in a line.
  defp payload(rule, alert) do
    labels = Enum.map_join(alert["labels"], ", ", fn {k, v} -> "#{k} #{v}" end)

    %{
      "network" => Application.get_env(:one_core, :address),
      "rule" => rule["name"],
      "labels" => alert["labels"],
      "value" => alert["value"],
      "detail" => alert["detail"],
      "since" => iso(alert["since"]),
      "resolved" => alert["resolved"] && iso(alert["resolved"]),
      "kind" => alert["kind"],
      "reason" => alert["reason"],
      "summary" =>
        String.trim("#{rule["name"]}: #{labels}#{if alert["value"] != nil, do: " (#{alert["value"]})"}") <>
          ". " <> rule["description"]
    }
  end

  defp iso(seconds), do: seconds |> DateTime.from_unix!() |> DateTime.to_iso8601()

  # A query's rows, each `%{"labels", "value", "detail"}`: every column but `value` and `detail` a label, as text.
  defp rows(sql, statement) do
    %{"results" => [%{"columns" => columns, "rows" => rows} | _]} = sql.(statement)

    {:ok,
     for row <- rows do
       named = Enum.zip(columns, row)

       %{
         "labels" => for({c, v} <- named, c not in ["value", "detail"], into: %{}, do: {c, to_string(v)}),
         "value" => number(Map.new(named)["value"]),
         "detail" => Map.new(named)["detail"]
       }
     end}
  rescue
    error -> {:error, String.slice(Exception.message(error), 0, 500)}
  catch
    :exit, why -> {:error, String.slice(inspect(why), 0, 500)}
  end

  defp number(value) when is_number(value), do: value

  defp number(value) when is_binary(value) do
    case Float.parse(value) do
      {number, _} -> number
      :error -> nil
    end
  end

  defp number(_), do: nil

  defp alerts(db, rule) do
    Map.new(
      query(db, "select key, alert from alert_instances where rule = ?", [rule]),
      &{&1["key"], JSON.decode!(&1["alert"])}
    )
  end

  # Writes the alerts that changed, and removes those that are gone.
  defp write(db, rule, was, alerts) do
    for {key, _} <- was,
        not Map.has_key?(alerts, key),
        do: query(db, "delete from alert_instances where rule = ? and key = ?", [rule, key])

    for {key, alert} <- alerts,
        was[key] != alert,
        do:
          query(db, "insert or replace into alert_instances (rule, key, alert) values (?, ?, ?)", [
            rule,
            key,
            JSON.encode!(alert)
          ])
  end

  # A rule as the tools and the decisions take it.
  defp shown(rule) do
    %{
      "name" => rule["name"],
      "sql" => rule["sql"],
      "for" => rule["for_seconds"],
      "keep_firing_for" => rule["keep_firing_for"],
      "description" => rule["description"],
      "updated_at" => rule["updated_at"],
      "last_error" => rule["last_error"]
    }
  end

  defp settings(%Call{} = call), do: transaction(call, &settings/1)

  defp settings(db) do
    case query(db, "select model from alert_settings where id = 1") do
      [settings] -> settings
      [] -> %{}
    end
  end

  defp transaction(call, fun) do
    database = Call.app(call, "database")
    database.transaction(call, @schema, &fun.({database, &1}))
  end

  defp query({database, db}, sql, values \\ []), do: database.query(db, sql, values)
end
