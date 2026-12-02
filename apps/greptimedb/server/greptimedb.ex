defmodule GreptimeDB do
  @moduledoc """
  GreptimeDB: the network's telemetry, what its servers, clients and edge did, kept in GreptimeDB (`GreptimeDB.Server`),
  with its data in a bucket of its own, and read in SQL (`sql`): all of it by the network's owners, and by anyone else
  as `GreptimeDB.Scope` lets them. Its service is on every network server that can run it, the Cloudflare fallback
  among them, and one at a time runs GreptimeDB, the leader (`GreptimeDB.Leader`): the server holding the app's
  database lease, which its job `elect` asks each minute. The leader saves GreptimeDB's metadata to the app's artifact
  each minute, and a server elected after it starts from that, so it reads the bucket's data as the last one left it.

  Each server's OpenTelemetry SDK exports what it gathered once a minute (`OneCore.Otlp`, the hook `exported`), and
  each client what it gathered of itself (the hook `measured`), stamped with the device and person its request proved
  it is. Both go to GreptimeDB as they are, OTLP over HTTP. The edge's spans (`edge/worker.ts`) are kept a minute at a
  time in the app's own artifact, and sent on from there each minute (`edge/1`), so what the edge saw while no server
  answered it arrives once one does. While no server runs GreptimeDB, what's exported is dropped: telemetry about that
  can't be told through it.
  """
  @behaviour OneCore.App
  alias GreptimeDB.{Leader, Record, Server}
  alias OneCore.{Artifact, Call, Service}

  # The blob of the app's artifact that says who the leader is, and GreptimeDB's metadata as it last saved it.
  @metadata "metadata"

  # How many of the edge's minutes are sent on at a time.
  @edge_batch 60

  # OTLP's export requests, by signal, as OpenTelemetry's exporters' protobuf modules name them.
  @messages %{
    "traces" => {:opentelemetry_exporter_trace_service_pb, :export_trace_service_request, :resource_spans},
    "metrics" => {:opentelemetry_exporter_metrics_service_pb, :export_metrics_service_request, :resource_metrics},
    "logs" => {:opentelemetry_exporter_logs_service_pb, :export_logs_service_request, :resource_logs}
  }

  @impl true
  def icon, do: "client/icon.svg"

  # Its data is the network's: every call's spans and every app's errors, for whoever looks after it.
  @impl true
  def own, do: :installed

  @impl true
  def requires,
    do: %{
      "core" => ">= 0.37.390",
      "vault" => "to keep the keys to the bucket your telemetry is kept in",
      "database" => "to run GreptimeDB on one server at a time"
    }

  # The server holding the app's database lease is elected each minute, so GreptimeDB runs where the lease is.
  @impl true
  def jobs, do: [%{tool: "elect", every: 60}]

  @impl true
  def hooks, do: ["exported", "measured"]

  @impl true
  def tools do
    [
      %{
        name: "sql",
        description:
          "Runs SQL on the network's telemetry in GreptimeDB: the tables opentelemetry_traces (a span a row), opentelemetry_logs, and a table per metric. The network's owners read all of it; anyone else how the apps they see are doing, and who did something only where it was them. The skill says what's in them",
        inputs: %{
          type: "object",
          properties: %{sql: %{type: "string", description: "One or more statements, `;` between them"}},
          required: ["sql"]
        },
        outputs: %{
          type: "object",
          properties: %{
            took_ms: %{type: "integer"},
            results: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  columns: %{type: "array", items: %{type: "string"}},
                  rows: %{type: "array", items: %{type: "array"}},
                  affected_rows: %{type: "integer"}
                }
              }
            }
          },
          required: ["took_ms", "results"]
        }
      },
      %{
        name: "record",
        description:
          "Records what an app's tool call measured, under that call: each a number (value), something that took a while and ended now (took, in milliseconds, with an error if it failed), or else a log line, an error if it has one. Names, sizes and outcomes only: never what anyone wrote, was given or answered, and never a secret",
        inputs: %{
          type: "object",
          properties: %{
            records: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  name: %{type: "string", description: "What it is, in OpenTelemetry's dotted lowercase"},
                  attributes: %{type: "object", additionalProperties: %{type: ["string", "number", "boolean"]}},
                  value: %{type: "number"},
                  took: %{type: "number", minimum: 0},
                  error: %{type: "string"}
                },
                required: ["name"]
              }
            }
          },
          required: ["records"]
        },
        outputs: %{
          type: "object",
          properties: %{recorded: %{type: "integer", description: "How many"}},
          required: ["recorded"]
        }
      },
      %{
        name: "elect",
        description:
          "Has GreptimeDB run on this server, as the one that runs it for the network, where it doesn't already. Its scheduled job calls it each minute on the server holding the app's database lease",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{}}
      }
    ]
  end

  @impl true
  # What this server's SDK exported, which is told on a server acting for the network.
  def hook("exported", %{"signal" => signal, "otlp" => otlp}, call), do: write(call, signal, otlp)

  # What a client exported of itself, as from the device and person its request proved it is, whatever it says of
  # itself.
  def hook("measured", %{"otlp" => exports, "device" => device, "who" => who}, call) do
    proved = %{"one.device" => device, "one.for" => OneCore.User.owner(who || "") || "link"}

    for %{"signal" => signal, "otlp" => otlp} <- exports,
        is_map_key(@messages, signal),
        do: write(call, signal, Base.encode64(stamp(signal, Base.decode64!(otlp), proved)))

    :ok
  end

  # What a client before OTLP reported, as `record` takes it.
  def hook("measured", %{"records" => records, "device" => device, "who" => who}, _call) do
    proved = %{"one.device" => device, "one.for" => OneCore.User.owner(who || "") || "link"}
    Record.record(Enum.filter(records, &is_map(&1["attributes"] || %{})), proved)
  end

  @impl true
  def call("sql", %{"sql" => sql}, call) do
    reader =
      if not Call.owns?(%{call | subject: "network"}) do
        apps = call |> Call.apps() |> Enum.flat_map(&[&1.name, &1.app]) |> Enum.uniq()
        %{"apps" => apps, "me" => OneCore.User.owner(call.actor || "")}
      end

    server = leader(call) || raise(Call.Refused, "GreptimeDB isn't running on any server just now")
    Service.call(call, Server, :query, [sql, reader], server)
  end

  def call("elect", _inputs, call) do
    Service.call(call, Server, :elect)
    %{}
  end

  def call("record", %{"records" => records}, _call) do
    Record.record(Enum.map(records, &Map.drop(&1, ["time", "traceId", "spanId"])))
    %{recorded: length(records)}
  end

  @doc "The bucket GreptimeDB keeps its data in, and its keys: the network's Vault item. Called by `GreptimeDB.Server`."
  def bucket(call), do: Call.app(call, "vault").values(call, "GreptimeDB bucket")

  @doc """
  The server `me` elected leader at `now` (`GreptimeDB.Leader.elect/3`), giving the blob it named: who leads, the
  metadata saved last and until when the leader waits, what `GreptimeDB.Server` starts from. Called by it.
  """
  def elect(call, me, now), do: change(call, &Leader.elect(&1, me, now))

  @doc "Whether the server `me` is the leader still, or the first (`GreptimeDB.Leader.resume/2`). Called by `GreptimeDB.Server`."
  def resume(call, me), do: change(call, &Leader.resume(&1, me))

  @doc """
  The blob, where the server `me`, starting again, is the leader still, or the first, and otherwise `false`
  (`GreptimeDB.Leader.resumed/2`). Called by `GreptimeDB.Server`.
  """
  def resumed(call, me), do: change(call, &Leader.resumed(&1, me))

  @doc """
  GreptimeDB's metadata, `snapshot`, saved by the server `me` where it's still the leader: `kept`, or `lost`
  (`GreptimeDB.Leader.save/3`). Called by `GreptimeDB.Server`.
  """
  def save(call, me, snapshot), do: change(call, &Leader.save(&1, me, snapshot))

  # The blob `metadata` changed by `change` (`OneCore.Artifact.get_and_update/3`), as JSON, giving what it gives.
  defp change(call, change) do
    {get, _now} =
      Artifact.get_and_update(call.own, @metadata, fn data ->
        was = data && JSON.decode!(data)
        {get, now} = change.(was)
        {get, if(now == was, do: data, else: JSON.encode!(now))}
      end)

    get
  end

  @doc """
  Sends the edge's minutes kept in the app's artifact on to GreptimeDB, oldest first, and removes each once it's
  there. Called by `GreptimeDB.Server` each minute.
  """
  def edge(call) do
    names = call.own |> Artifact.list("otlp/") |> Enum.sort() |> Enum.take(@edge_batch)

    for name <- names,
        {:ok, data, _tag} <- [Artifact.read(call.own, name)],
        Service.call(call, Server, :write, ["traces", Base.encode64(data)], Service.server()) == "ok",
        do: Artifact.remove(call.own, name)

    :ok
  end

  # Sends one export to GreptimeDB, on the leader, and drops it where that fails: what's exported of a failure here
  # would come back here, and while no server runs GreptimeDB, there's nowhere to keep it.
  defp write(call, signal, otlp) do
    if server = leader(call), do: Service.call(call, Server, :write, [signal, otlp], server)
    :ok
  rescue
    _ -> :ok
  catch
    :exit, _ -> :ok
  end

  # The server running GreptimeDB, as only it knows: this one, or the first of the others to say it is. Nil where
  # none does, as while none runs it.
  defp leader(call) do
    here = Service.server()
    {mine, others} = Enum.split_with(Service.servers(call, Server), &(&1 == here))

    Enum.find(mine ++ others, fn server ->
      try do
        Service.call(call, Server, :running?, [], server)
      rescue
        _ in Call.Refused -> false
      end
    end)
  end

  # An export request with `attributes` on each of its resources, in place of any it said of the same names.
  defp stamp(signal, otlp, attributes) do
    {module, message, resources} = @messages[signal]
    said = for {key, value} <- attributes, do: %{key: key, value: %{value: {:string_value, value}}}

    otlp
    |> module.decode_msg(message)
    |> Map.update(resources, [], fn all ->
      for r <- all do
        resource = r[:resource] || %{attributes: []}
        kept = Enum.reject(resource[:attributes] || [], &Map.has_key?(attributes, &1.key))
        %{r | resource: %{resource | attributes: kept ++ said}}
      end
    end)
    |> module.encode_msg(message)
  end
end
