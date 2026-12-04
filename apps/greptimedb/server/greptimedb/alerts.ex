defmodule GreptimeDB.Alerts do
  @moduledoc pure: true
  @moduledoc """
  Alert rules over the network's telemetry, as Prometheus's alerting rules have them: a rule is a query (`sql`), whose
  rows are what's wrong now, each row an alert by its columns other than `value` and `detail` (its labels; `detail` is
  what it says of itself, as a Prometheus alert's annotations do), which is pending until
  it has been there `for` seconds, and then a candidate. Where Prometheus would fire it, a model is asked first whether
  it's worth waking someone for (`GreptimeDB.Judge`): one that is fires (`greptimedb.alert_firing`), and one that isn't
  is kept quiet, so it's asked once per incident, not each minute. Either is over once its row has been gone
  `keep_firing_for` seconds, and one that fired resolves then (`greptimedb.alert_resolved`), once.

  These are what each evaluation decides, as plain functions of the alerts a rule has (`alerts`, by key), what its query
  gave and the time, so they're checked alone (`apps/greptimedb/server/checks/alerts.exs`). Each is applied in one
  transaction of the app's database, with the events it implies, so a server that stops, or two that evaluate at once
  as the lease moves, neither fire twice nor lose one that fired. A candidate being judged is claimed (`claim`), and a
  verdict is taken only for the claim it was asked under, so one that comes back after another server asked again is
  dropped; one claimed longer than `@judging` ago, whose server stopped while it asked, is asked again.

  A release (a server, the edge or a device taking a build) cuts calls and bursts errors for a few minutes, and what it
  cut stops by itself. So a candidate that began just after one waits until the release has settled and its value has
  stopped rising (`rose` is when it last did), or it has been there `@patience` seconds, and is judged only if its row
  still shows then: a burst that's gone by then was never an alert, and one that's there is judged knowing it stopped
  rising (`release_of/3`) or didn't.
  """

  # How long after a release its burst is over, in seconds.
  @settle 300

  # How long before a candidate began a release can be, and how long after, for it to have begun just after one, in
  # seconds: telemetry reaches the rules within minutes of what it says.
  @lead 600
  @lag 120

  # How long a candidate's value has gone without rising, in seconds, for it to have stopped.
  @quiet 120

  # The longest a candidate waits for releases to settle since it began, in seconds: back-to-back releases don't hide a
  # fault for ever.
  @patience 900

  # How long a candidate stays claimed by whoever asked the model about it, in seconds: longer than the model is given
  # (`GreptimeDB.Judge`), so a verdict on its way isn't asked for twice.
  @judging 120

  @doc "How long a candidate stays claimed by whoever asked about it, in seconds."
  def judging, do: @judging

  @doc """
  An alert's key: its labels as canonical JSON, keys sorted, so the same row of a query is the same alert each time.
  """
  def key(labels),
    do:
      labels
      |> Enum.sort()
      |> Enum.map_join(",", fn {k, v} -> JSON.encode!(k) <> ":" <> JSON.encode!(v) end)
      |> then(&"{#{&1}}")

  @doc """
  What an evaluation of `rule` at `now` (seconds) makes of what its query gave, `rows` (each `%{"labels", "value",
  "detail"}`), given its `alerts` as they were: `{alerts, actions}`, the alerts as they are now and what to do, each
  `{:judge, key, alert}` (ask the model, under the alert's new `claim`, which `claim` gives) or `{:resolve, key, alert}`
  (it fired, and is over). `releases` is when the network took a build lately (seconds), none where it didn't or isn't
  known.
  """
  def evaluate(alerts, rows, rule, now, claim, releases) do
    present = Map.new(rows, fn row -> {key(row["labels"]), row} end)

    {kept, actions} =
      Enum.reduce(Map.keys(Map.merge(alerts, present)), {%{}, []}, fn key, {kept, actions} ->
        case step(alerts[key], present[key], rule, now, claim, releases) do
          {nil, nil} -> {kept, actions}
          {alert, nil} -> {Map.put(kept, key, alert), actions}
          {nil, action} -> {kept, [put_elem(action, 1, key) | actions]}
          {alert, action} -> {Map.put(kept, key, alert), [put_elem(action, 1, key) | actions]}
        end
      end)

    {kept, Enum.reverse(actions)}
  end

  # One alert: what it was (nil where there was none), its row now (nil where its query gave none), as it is now and
  # what to do. An action's key is filled in by `evaluate/6`.
  defp step(nil, nil, _rule, _now, _claim, _releases), do: {nil, nil}

  defp step(nil, row, rule, now, claim, releases) do
    step(
      %{"state" => "pending", "labels" => row["labels"], "since" => now, "seen" => now},
      row,
      rule,
      now,
      claim,
      releases
    )
  end

  defp step(alert, nil, rule, now, _claim, _releases) do
    over? = now - alert["seen"] >= (rule["keep_firing_for"] || 0)

    cond do
      alert["state"] in ["pending", "judging"] -> {nil, nil}
      not over? -> {alert, nil}
      alert["state"] == "firing" -> {nil, {:resolve, nil, Map.put(alert, "resolved", now)}}
      true -> {nil, nil}
    end
  end

  defp step(alert, row, rule, now, claim, releases) do
    rose = if rises?(alert["value"], row["value"]), do: now, else: alert["rose"] || alert["since"]
    alert = %{alert | "seen" => now} |> Map.merge(Map.take(row, ["value", "detail"])) |> Map.put("rose", rose)

    cond do
      alert["state"] == "pending" and now - alert["since"] >= (rule["for"] || 0) and not holding?(alert, releases, now) ->
        judge(alert, now, claim)

      alert["state"] == "judging" and now - alert["asked"] >= @judging ->
        judge(alert, now, claim)

      true ->
        {alert, nil}
    end
  end

  defp rises?(was, now), do: is_number(was) and is_number(now) and now > was

  defp holding?(alert, releases, now) do
    release = around(alert, releases)
    release != nil and now - alert["since"] < @patience and not settled?(alert, release, now)
  end

  @doc """
  The release (one of `releases`, seconds) that `alert` began just after, where as of `now` it has settled and the
  alert's value has stopped rising: what a release cuts and then stops, which `evaluate/6` holds a candidate for. Nil
  where it began after none, or goes on.
  """
  def release_of(alert, releases, now) do
    release = around(alert, releases)
    if release != nil and settled?(alert, release, now), do: release
  end

  defp settled?(alert, release, now),
    do: now >= release + @settle and now - (alert["rose"] || alert["since"]) >= @quiet

  # When the last release was that `alert` began just after, or in the middle of, or nil where it began after none.
  defp around(alert, releases) do
    since = alert["since"]

    case Enum.filter(releases, &(&1 >= since - @lead and &1 <= since + @lag)) do
      [] -> nil
      near -> Enum.max(near)
    end
  end

  defp judge(alert, now, claim) do
    alert = Map.merge(alert, %{"state" => "judging", "claim" => claim.(), "asked" => now})
    {alert, {:judge, nil, alert}}
  end

  @doc """
  What a verdict on the alert `key`, asked under `claim`, makes of `alerts` at `now`: `{alerts, action}`, where action
  is `{:fire, key, alert}` for one worth waking someone for, `{:quiet, key, alert}` for one that isn't, or nil where
  the alert is no longer that claim's (it's over, or another asked since), and the verdict is dropped.
  """
  def judged(alerts, key, claim, %{"send" => send} = verdict, now) do
    case alerts[key] do
      %{"state" => "judging", "claim" => ^claim} = alert ->
        state = if send, do: "firing", else: "quiet"

        alert =
          alert
          |> Map.drop(["claim", "asked"])
          |> Map.merge(%{"state" => state, "reason" => verdict["reason"], "kind" => verdict["kind"], "judged" => now})

        {Map.put(alerts, key, alert), {if(send, do: :fire, else: :quiet), key, alert}}

      _ ->
        {alerts, nil}
    end
  end
end
