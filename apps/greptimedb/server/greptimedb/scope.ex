defmodule GreptimeDB.Scope do
  @moduledoc """
  What someone who isn't one of the network's owners reads of its telemetry, as VISION has it: how each app they can
  see is doing (its spans, errors, durations and metrics), and who did something only where it's them.

  Their query runs with a view in front of each table they may read, a common table expression of the table's own name,
  which shadows it: only the rows of the apps they see or about them, each column that says how something went, and
  each that may say who (`one.for`, a device, a machine's name, the rest) only in their own rows. Text that may name
  someone (`users/<name>`) is cut to `users/…`. A table they may not read has no view.

  GreptimeDB has no row-level security in its open-source edition, so what they read is checked in the plan GreptimeDB
  itself makes of the query (`EXPLAIN VERBOSE`'s `initial_logical_plan`), never by parsing it apart from GreptimeDB: every
  table it scans must be scanned by one of these views, whose filter holds a random value (`nonce`) made for that
  query alone, which nothing they wrote can say. They run as a read-only user, so nothing they send writes.
  """

  # What each table tells of anyone's rows: how something went, never who.
  @open %{
    "opentelemetry_traces" =>
      ~w(timestamp timestamp_end duration_nano trace_id span_id parent_span_id span_kind span_name span_status_code
         span_status_message trace_state scope_name scope_version service_name span_attributes.one.app
         span_attributes.one.tool span_attributes.one.outcome span_attributes.one.task span_attributes.one.forwarded
         span_attributes.mcp.method.name span_attributes.http.request.method span_attributes.http.route
         span_attributes.http.response.status_code resource_attributes.service.version resource_attributes.os.type),
    "opentelemetry_logs" =>
      ~w(timestamp trace_id span_id severity_text severity_number body trace_flags service_name scope_name scope_version
         event_name observed_timestamp),
    :metric => ~w(greptime_timestamp greptime_value le one_app one_tool one_outcome one_reason one_task)
  }
  # And of attributes named by OpenTelemetry's conventions for AI, which say what model and how much.
  @open_prefixes ["span_attributes.gen_ai.", "gen_ai_"]
  # Text that may name someone, in a path: `users/<name>`.
  @text ~w(span_name span_status_message body)

  @doc """
  The query to run for a reader: `sql` with a view in front of each table it names that they may read. `columns` is
  each table's columns (`{table, column, type}`), `apps` the names of the apps they see, `me` who they are (`users/<name>`,
  or nil), and `nonce` the query's random value.
  """
  def query(sql, columns, apps, me, nonce) do
    named = String.downcase(sql)

    views =
      for {table, columns} <- Enum.group_by(columns, &elem(&1, 0), &{elem(&1, 1), elem(&1, 2)}),
          String.contains?(named, table),
          view = view(table, columns, apps, me, nonce),
          do: view

    cond do
      views == [] ->
        sql

      Regex.match?(~r/\A\s*with\s/i, sql) ->
        "WITH " <> Enum.join(views, ", ") <> ", " <> Regex.replace(~r/\A\s*with\s/i, sql, "")

      true ->
        "WITH " <> Enum.join(views, ", ") <> " " <> sql
    end
  end

  @doc """
  Refuses a query whose plan, as `EXPLAIN VERBOSE` answered it (each step's `{name, plan}`), scans a table other than
  through a view of this query's `nonce`.
  """
  def check!(steps, nonce) do
    plan =
      Enum.find_value(steps, fn [step, plan | _] -> step == "initial_logical_plan" && plan end) ||
        raise OneCore.Call.Refused, "GreptimeDB didn't plan that as one query"

    lines = String.split(plan, "\n")
    ours = ~s{Utf8("#{nonce}") = Utf8("#{nonce}")}

    viewed? = fn
      {above, line} when is_binary(above) ->
        indent(above) == indent(line) - 2 and String.starts_with?(String.trim_leading(above), "Filter:") and
          String.contains?(above, ours)

      _ ->
        false
    end

    for {_above, line} = pair <- Enum.zip([nil | lines], lines),
        String.starts_with?(String.trim_leading(line), "TableScan:"),
        not viewed?.(pair) do
      table = line |> String.trim_leading() |> String.replace_prefix("TableScan: ", "") |> String.split(" ") |> hd()

      raise OneCore.Call.Refused,
            "#{table} is only for the network's owners. You read opentelemetry_traces, opentelemetry_logs and the " <>
              "metric tables with one_app, by those names, for the apps you see"
    end

    :ok
  end

  defp indent(line), do: String.length(line) - String.length(String.trim_leading(line))

  # A table's view, or nil where the reader may read none of it: a table that says neither which app nor who.
  defp view(table, columns, apps, me, nonce) do
    {app, self} = about(table, Enum.map(columns, &elem(&1, 0)))

    if app || self do
      open = Map.get(@open, table, @open.metric)
      mine = if self && me, do: "#{self} = #{literal(me)}"

      shown =
        for {column, type} <- columns, show = show(column, type, open, mine), do: show

      shown = if table == "opentelemetry_logs", do: shown ++ [~s{#{app} AS "log_attributes.one.app"}], else: shown

      rows =
        Enum.reject(
          [app && apps != [] && "#{app} IN (#{Enum.map_join(apps, ", ", &literal/1)})", mine],
          &(&1 in [nil, false])
        )

      rows = if rows == [], do: ["false"], else: rows

      ~s{#{ident(table)} AS (SELECT #{Enum.join(shown, ", ")} FROM public.#{ident(table)} } <>
        ~s{WHERE (#{Enum.join(rows, " OR ")}) AND #{literal(nonce)} = #{literal(nonce)})}
    end
  end

  # Which app a table's row is of, and whom it's about, as SQL, each nil where the table doesn't say.
  defp about("opentelemetry_traces", columns) do
    fors = for c <- ["span_attributes.one.for", "resource_attributes.one.for"], c in columns, do: ident(c)
    app = if "span_attributes.one.app" in columns, do: ident("span_attributes.one.app")
    {app, coalesce(fors)}
  end

  defp about("opentelemetry_logs", _columns) do
    get = fn json, key -> ~s{json_get_string(#{json}, '["#{key}"]')} end

    {get.("log_attributes", "one.app"),
     coalesce([get.("log_attributes", "one.for"), get.("resource_attributes", "one.for")])}
  end

  defp about(table, columns) do
    if String.starts_with?(table, "opentelemetry_") or table == "greptime_physical_table",
      do: {nil, nil},
      else: {if("one_app" in columns, do: "one_app"), if("one_for" in columns, do: "one_for")}
  end

  defp coalesce([]), do: nil
  defp coalesce([one]), do: one
  defp coalesce(many), do: "coalesce(#{Enum.join(many, ", ")})"

  # A column as the reader sees it: as it is, with names in its text cut, or only in their own rows, or not at all.
  defp show(column, type, open, mine) do
    cond do
      column in open or Enum.any?(@open_prefixes, &String.starts_with?(column, &1)) ->
        if column in @text,
          do: ~s{regexp_replace(#{ident(column)}, 'users/[^/ "'']+', 'users/…', 'g') AS #{ident(column)}},
          else: ident(column)

      # GreptimeDB answers JSON that went through a CASE as its bytes, so it's given as text, which `parse_json` reads.
      mine && type == "json" ->
        ~s{CASE WHEN #{mine} THEN json_to_string(#{ident(column)}) END AS #{ident(column)}}

      mine ->
        ~s{CASE WHEN #{mine} THEN #{ident(column)} END AS #{ident(column)}}

      true ->
        nil
    end
  end

  defp ident(name), do: ~s{"} <> String.replace(name, ~s{"}, ~s{""}) <> ~s{"}
  defp literal(text), do: "'" <> String.replace(text, "'", "''") <> "'"
end
