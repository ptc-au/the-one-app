defmodule OneCore.Otlp do
  @moduledoc """
  Where this server's OpenTelemetry SDK exports to: what it gathered of its spans, metrics and logs, a batch a minute
  (`config/runtime.exs`), as OTLP's protobuf, encoded by OpenTelemetry's own exporters' encoders, and told to the
  apps that run for the network that observe `exported`, as Telemetry does to keep it. So the SDK is the server's,
  one per VM as OpenTelemetry has it, and an app can't start it: the apps only say where what it exports goes.

  What it exports is names, sizes, durations and outcomes, never what anyone wrote, was given or answered: a log
  line is only a warning or an error, or what's logged as a record (`record?: true` in its metadata, as Telemetry's
  `record` does), and a crash is kept as its exception's banner and stack trace, redacted (`OneCore.Redact`), never the state or
  message it crashed on (`private/2`).
  """
  alias OneCore.{Hooks, Server, Servers}
  alias OpenTelemetryAPIExperimental.{Counter, Histogram, ObservableGauge}
  require Counter
  require Histogram
  require ObservableGauge

  # How many exports are kept while the server has no key.
  @held 200

  @doc """
  The buckets a duration in milliseconds is counted in: a quantile read from them is within its bucket, finer where a
  person tells one from another.
  """
  def buckets, do: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 300_000]

  @doc false
  # Starts what exports logs: the SDK's `:logger` handler, which takes only what `private/2` lets through. And makes
  # the instruments One Core measures with.
  def start do
    # What's gathered before this server has its key, kept here (the application's process keeps it) until it has (`export/3`).
    :ets.new(__MODULE__, [:named_table, :public, :duplicate_bag])

    Histogram.create(:"one.tool.duration", %{
      unit: :ms,
      description: "How long a tool call took, where it ran",
      advisory_params: %{explicit_bucket_boundaries: buckets()}
    })

    OneCore.Otlp.Runtime.start()

    Histogram.create(:"http.client.request.duration", %{
      unit: :s,
      description: "How long a request this server sent to the edge, the bucket or a site took",
      advisory_params: %{explicit_bucket_boundaries: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]}
    })

    Counter.create(:"one.hook.timeouts", %{description: "An app that didn't answer a hook in time"})

    Histogram.create(:"one.server.connect.duration", %{
      unit: :ms,
      description: "How long connecting to another server took, by the path it's on (direct or relay), or unreachable",
      advisory_params: %{explicit_bucket_boundaries: buckets()}
    })

    # Read as the SDK exports, each minute: where the relay runs, how many devices reach the network through it, which
    # falls where the edge can't pass devices to it (4 Dec: stale tunnel connectors answered 502) though every server
    # is up. A server the relay doesn't run on says 0.
    ObservableGauge.create(:"one.relay.devices", fn _ -> [{map_size(Server.relay_devices()), %{}}] end, nil, %{
      unit: "{device}",
      description: "How many devices are connected to the network's relay where it runs here"
    })

    # An error is exported within a moment, by a handler of its own, as a server that crashes right after it logs
    # one has no next batch to carry it.
    :ok =
      :logger.add_handler(:otel, :otel_log_handler, %{
        level: :info,
        filter_default: :log,
        filters: [errors: {&:logger_filters.level/2, {:stop, :gteq, :error}}, private: {&__MODULE__.private/2, nil}],
        exporter: {__MODULE__, :logs},
        scheduled_delay_ms: Application.fetch_env!(:opentelemetry, :processors)[:otel_batch_processor].scheduled_delay_ms
      })

    :ok =
      :logger.add_handler(:otel_errors, :otel_log_handler, %{
        level: :error,
        filter_default: :log,
        filters: [private: {&__MODULE__.private/2, nil}],
        exporter: {__MODULE__, :logs},
        scheduled_delay_ms: 100
      })
  end

  @doc false
  # A `:logger` filter: a warning or an error, or a record, with only what it said and its trace, and a crash as its
  # exception's banner and stack trace (`OneCore.Redact`). A report is a term, which may hold anything: only a
  # crash's reason is kept of one.
  def private(%{level: level, msg: msg, meta: meta} = event, _config) do
    record = meta[:record?] == true

    if record or :logger.compare_levels(level, :warning) != :lt do
      body =
        case meta do
          %{crash_reason: {reason, stacktrace}} when is_list(stacktrace) -> crashed(:error, reason, stacktrace)
          %{crash_reason: reason} -> crashed(:exit, reason, [])
          _ -> message(msg)
        end

      kept = Map.take(meta, [:time, :otel_trace_id, :otel_span_id, :otel_trace_flags])
      attributes = if record, do: meta[:attributes] || %{}, else: %{}

      if body, do: %{event | msg: {:string, String.slice(body, 0, 1000)}, meta: Map.merge(attributes, kept)}, else: :stop
    else
      :stop
    end
  end

  defp crashed(kind, reason, stacktrace),
    do: String.replace_prefix(OneCore.Redact.format(kind, reason, stacktrace), "** ", "")

  defp message({:string, text}), do: IO.chardata_to_string(text)
  # OTP's `global` warns that it disconnected a node with `~s` of a string that has `…` in it, which isn't Latin-1,
  # so no formatter can fill it in (`:io_lib.format/2` raises `badarg`, and a filter that raises is removed by
  # `:logger` for good). It's exported as the format it was.
  defp message({format, arguments}) when is_list(arguments) do
    IO.chardata_to_string(:io_lib.format(format, arguments))
  rescue
    ArgumentError -> IO.chardata_to_string(format)
  end

  defp message({:report, _report}), do: nil

  ## The exporter, for each of the SDK's signals

  @doc false
  def init(signal), do: {:ok, signal}

  @doc false
  def shutdown(_signal), do: :ok

  # A server that hasn't started, as one waiting for the network's edge, has no apps to tell and no key to say it's
  # by: what the SDK gathered then is kept, the last `HELD` of it, and told with the first export it has a key for.
  @doc false
  def export(exporting, resource, signal) do
    if Server.key() do
      for {:held, held, held_resource, held_signal} <- :ets.take(__MODULE__, :held), do: export_to_apps(held, held_resource, held_signal)

      export_to_apps(exporting, resource, signal)
    else
      if :ets.info(__MODULE__, :size) < @held, do: :ets.insert(__MODULE__, {:held, exporting, resource, signal})
      :ok
    end
  end

  defp export_to_apps(spans, resource, :traces),
    do:
      exported(
        "traces",
        :otel_otlp_traces.to_proto(spans, resource(resource)),
        &:opentelemetry_exporter_trace_service_pb.encode_msg(&1, :export_trace_service_request)
      )

  defp export_to_apps(metrics, resource, :metrics),
    do:
      exported(
        "metrics",
        :otel_otlp_metrics.to_proto(metrics, resource(resource)),
        &:opentelemetry_exporter_metrics_service_pb.encode_msg(&1, :export_metrics_service_request)
      )

  defp export_to_apps({logs, config}, resource, :logs),
    do:
      exported(
        "logs",
        severity_text(:otel_otlp_logs.to_proto(logs, resource(resource), config)),
        &:opentelemetry_exporter_logs_service_pb.encode_msg(&1, :export_logs_service_request)
      )

  # Each line's severity named as OpenTelemetry's log data model names it (`ERROR`, `WARN`, `INFO`), as the client
  # names its own (`core/client/src/telemetry.rs`): `opentelemetry_experimental` 0.6 writes the enum's name
  # (`SEVERITY_NUMBER_ERROR`) there instead (`otel_otlp_logs:level_to_severity/1`).
  defp severity_text(%{resource_logs: resources} = request) do
    named = fn record -> Map.update(record, :severity_text, "", &String.replace_prefix(&1, "SEVERITY_NUMBER_", "")) end
    scoped = fn scope -> Map.update!(scope, :log_records, &Enum.map(&1, named)) end
    %{request | resource_logs: Enum.map(resources, fn resource -> Map.update!(resource, :scope_logs, &Enum.map(&1, scoped)) end)}
  end

  defp severity_text(empty), do: empty

  defp exported(_signal, :empty, _encode), do: :ok

  defp exported(signal, request, encode) do
    otlp = Base.encode64(IO.iodata_to_binary(encode.(request)))
    Hooks.observe("exported", %{"signal" => signal, "otlp" => otlp}, {nil, Servers.owner()})
  end

  # The SDK's resource, with which server this is, by its key and its machine's name, which it knows once it runs.
  defp resource(resource) do
    key = Server.key()
    said = %{"one.server" => key, "host.name" => Servers.name(key) || String.slice(key, 0, 8)}
    :otel_resource.merge(:otel_resource.create(said), resource)
  end
end
