defmodule OneCore.Start do
  @moduledoc """
  How long this server took to start, step by step: a span `server start` from when its runtime began until it's
  running, with a span under it for each step it took (`start <step>`), as GreptimeDB keeps them:

      SELECT span_name, duration_nano / 1000000 AS ms FROM opentelemetry_traces
      WHERE trace_id = (SELECT trace_id FROM opentelemetry_traces WHERE span_name = 'server start' ORDER BY timestamp DESC LIMIT 1)

  The steps are timed as they're taken, in whatever process takes them, and kept in this table, which the
  application's process owns, until it's running (`done/0`).
  """
  require OpenTelemetry.Tracer, as: Tracer

  @doc false
  def table, do: :ets.new(__MODULE__, [:named_table, :public, :duplicate_bag])

  @doc "Runs `fun`, timed as the step `name`."
  def step(name, fun) do
    began = :opentelemetry.timestamp()

    try do
      fun.()
    after
      :ets.insert(__MODULE__, {name, began, :opentelemetry.timestamp()})
    end
  end

  @doc "A supervisor's child `child`, its start timed as the step `start <its id>`."
  def child(child) do
    %{id: id, start: {module, function, arguments}} = spec = Supervisor.child_spec(child, [])
    %{spec | start: {__MODULE__, :start_link, ["start " <> name(id), module, function, arguments]}}
  end

  @doc false
  def start_link(name, module, function, arguments), do: step(name, fn -> apply(module, function, arguments) end)

  defp name(id) when is_atom(id), do: id |> inspect() |> String.replace_prefix("OneCore.", "")
  defp name({_kind, id}), do: name(id)
  defp name(id), do: inspect(id)

  @doc """
  Exports the span `server start`, from when the runtime began until now, and each step's under it, and says how long
  each took, in milliseconds. Steps timed after it are left out.
  """
  def done(attributes \\ %{}) do
    now = :opentelemetry.timestamp()
    runtime = :erlang.convert_time_unit(elem(:erlang.statistics(:wall_clock), 0), :millisecond, :native)
    began = now - runtime
    steps = :ets.tab2list(__MODULE__)
    :ets.delete_all_objects(__MODULE__)
    span = Tracer.start_span(:otel_ctx.new(), "server start", %{start_time: began, attributes: attributes})
    parent = Tracer.set_current_span(:otel_ctx.new(), span)

    first = Enum.min([now | for({_name, at, _ended} <- steps, do: at)])
    runtime_span = Tracer.start_span(parent, "start runtime", %{start_time: began})
    :otel_span.end_span(runtime_span, first)

    for {name, at, ended} <- steps do
      step = Tracer.start_span(parent, name, %{start_time: at})
      :otel_span.end_span(step, ended)
    end

    :otel_span.end_span(span, now)
    ms = &:erlang.convert_time_unit(&1, :native, :millisecond)
    each = for {name, at, ended} <- Enum.sort_by(steps, &elem(&1, 1)), do: "#{name} #{ms.(ended - at)}"
    "#{ms.(now - began)} ms after the runtime began (runtime #{ms.(first - began)}, #{Enum.join(each, ", ")})"
  end
end
