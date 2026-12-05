defmodule GreptimeDB do
  @moduledoc """
  GreptimeDB: the network's telemetry, what its servers, clients and edge did, kept in GreptimeDB (`GreptimeDB.Server`),
  with its data in a bucket of its own, and read in SQL (`sql`): all of it by the network's owners, and by anyone else
  as `GreptimeDB.Scope` lets them. GreptimeDB runs beside the network's active server, as the edge names it
  (`GreptimeDB.Server`, `GreptimeDB.Hold`), so on a network whose own server is up, nothing of it runs on Cloudflare.

  Each server's OpenTelemetry SDK exports what it gathered once a minute (`OneCore.Otlp`, the hook `exported`), and
  each client what it gathered of itself (the hook `measured`), stamped with the device and person its request proved
  it is; the edge keeps its spans a minute at a time (`edge/worker.ts`) in the app's own artifact. The server running
  GreptimeDB writes what it was given to it each minute; any other keeps it in the artifact too, as OTLP, for the one
  running it to send on from there (`ingest/1`), oldest first, each minute, and then evaluate the alert rules. While no
  server runs, it all waits there, and nothing is woken for it.
  """
  @behaviour OneCore.App
  alias GreptimeDB.{Record, Rules, Server}
  alias OneCore.{Artifact, Call, Service}
  alias OpenTelemetryAPIExperimental.Counter
  require Counter

  # How long a batch sends for at most, and how many exports are kept at most (the newest): a day of
  # a network's, which makes about 100 a minute with its devices' (PTC's, 4 Dec), where 5000 lost an hour's.
  @sends 4 * 60_000
  @kept 200_000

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
  def own, do: :network

  @impl true
  def requires,
    do: %{
      "core" => ">= 0.50.4",
      "database" => "to keep its alert rules"
    }

  @impl true
  def environment do
    %{
      "GREPTIMEDB_BUCKET" => "to keep GreptimeDB's data in its bucket",
      "GREPTIMEDB_ACCESS_KEY_ID" => "to keep GreptimeDB's data in its bucket",
      "GREPTIMEDB_SECRET_ACCESS_KEY" => "to keep GreptimeDB's data in its bucket"
    }
  end

  @alert %{
    type: "object",
    properties: %{
      network: %{type: ["string", "null"], description: "The network's address"},
      rule: %{type: "string"},
      labels: %{
        type: "object",
        additionalProperties: %{type: "string"},
        description: "The alert's row of its rule's query, but its value"
      },
      value: %{type: ["number", "null"]},
      detail: %{type: ["string", "null"], description: "What its row's `detail` column says of it"},
      since: %{type: "string", description: "When its row first showed, ISO 8601"},
      resolved: %{type: ["string", "null"], description: "When it was over, ISO 8601"},
      kind: %{
        type: ["string", "null"],
        description: "The kind of problem, as the judge names it: a trouble it never misses, or what the rule found"
      },
      reason: %{
        type: ["string", "null"],
        description: "Why the judge sent it, in a line, with the probability the model gave"
      },
      summary: %{type: "string"}
    }
  }

  # Alerts, as Prometheus's alerting rules fire and resolve them, each once per incident.
  @impl true
  def events do
    [
      %{
        name: "alert_firing",
        description:
          "An alert rule's alert has held for its rule's `for`, and its judge found it worth sending: once per incident.",
        inputs: %{type: "object", properties: %{rule: %{type: "string"}}},
        outputs: @alert,
        place: "rule"
      },
      %{
        name: "alert_resolved",
        description:
          "An alert that fired is over: its rule's query hasn't given its row for the rule's `keep_firing_for`.",
        inputs: %{type: "object", properties: %{rule: %{type: "string"}}},
        outputs: @alert,
        place: "rule"
      }
    ]
  end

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
        name: "alert_rules",
        description:
          "The network's alert rules, each with its alerts as they are now (pending, judging, firing, or quiet where the judge didn't send it) and why its query last failed. A rule is a query of GreptimeDB whose rows are what's wrong now, each an alert by its columns but `value` and `detail`, as Prometheus's alerting rules are",
        read_only: true,
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{rules: %{type: "array", items: %{type: "object"}}},
          required: ["rules"]
        }
      },
      %{
        name: "set_alert_rule",
        description:
          "Adds an alert rule, or changes the one of that name. Its sql is one SELECT on the telemetry, run each minute, whose rows are what's wrong now (the threshold is in the query, as a Prometheus rule's expr has it): each row is an alert by its columns but `value` and `detail`, so keep those to names (a server, an app, a kind of error), never a time or a count; `detail` is text the judge and the event carry, as what the last error said. A row that has shown for `for` seconds is a candidate, which a model judges worth sending or not, once; it's over once its row has been gone `keep_firing_for` seconds. The description says what it means and what's normal, which the judge reads",
        inputs: %{
          type: "object",
          properties: %{
            name: %{type: "string", description: "What it finds, in a few words: server crash loop"},
            sql: %{type: "string"},
            for: %{type: "integer", minimum: 0, description: "Seconds a row shows before it's a candidate"},
            keep_firing_for: %{
              type: "integer",
              minimum: 0,
              description: "Seconds a row is gone before its alert is over"
            },
            description: %{type: "string", description: "What it means, what's normal, what to look at"}
          },
          required: ["name", "sql", "description"]
        },
        outputs: %{type: "object", properties: %{name: %{type: "string"}}, required: ["name"]}
      },
      %{
        name: "remove_alert_rule",
        description: "Removes an alert rule and its alerts, none of which resolves",
        inputs: %{type: "object", properties: %{name: %{type: "string"}}, required: ["name"]},
        outputs: %{type: "object", properties: %{name: %{type: "string"}}, required: ["name"]}
      },
      %{
        name: "alert_candidates",
        description:
          "What the alert rules found and the judge decided, newest first, kept 30 days: each candidate's rule, labels, value, when it began (`at`) and when it was judged (`judged`), whether it was sent, the kind of problem, the judge's reason and the probability the model gave each question. For tuning the rules and the judge",
        read_only: true,
        inputs: %{
          type: "object",
          properties: %{
            hours: %{type: "number", description: "How far back, 24 if left out"},
            limit: %{type: "integer", description: "At most this many, 200 if left out"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{candidates: %{type: "array", items: %{type: "object"}}},
          required: ["candidates"]
        }
      },
      %{
        name: "alert_judge",
        description:
          "Which model judges alert candidates: the network's own, nil where it's the default, and the default model",
        read_only: true,
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object"}
      },
      %{
        name: "set_alert_judge",
        description:
          "Sets the judge of alert candidates: its model (a decision model, <provider>/<model> through AI Gateway). An empty one goes back to the default",
        inputs: %{
          type: "object",
          properties: %{model: %{type: "string"}},
          required: ["model"]
        },
        outputs: %{type: "object"}
      },
      %{
        name: "evaluate",
        description: "Evaluates the alert rules once, as a batch of telemetry sent to GreptimeDB does",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{rules: %{type: "integer"}, judged: %{type: "integer"}}}
      }
    ]
  end

  @impl true
  # What this server's SDK exported, which is told on a server acting for the network.
  def hook("exported", %{"signal" => signal, "otlp" => otlp}, call), do: hold(call, signal, otlp)

  # What a client exported of itself, as from the device and person its request proved it is, whatever it says of
  # itself.
  def hook("measured", %{"otlp" => exports, "device" => device, "who" => who}, call) do
    proved = %{"one.device" => device, "one.for" => OneCore.User.owner(who || "") || "link"}

    for %{"signal" => signal, "otlp" => otlp} <- exports,
        is_map_key(@messages, signal),
        do: hold(call, signal, Base.encode64(stamp(signal, Base.decode64!(otlp), proved)))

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

    Service.call(call, Server, :query, [sql, reader], server(call))
  end

  def call("alert_rules", _inputs, call), do: %{rules: Rules.list(call)}
  def call("set_alert_rule", inputs, call), do: Rules.set(call, inputs)
  def call("remove_alert_rule", %{"name" => name}, call), do: Rules.remove(call, name)
  def call("alert_judge", _inputs, call), do: Rules.judge(call)
  def call("set_alert_judge", inputs, call), do: Rules.set_judge(call, inputs)

  def call("alert_candidates", inputs, call) do
    since = System.system_time(:second) - round((inputs["hours"] || 24) * 3600)
    %{candidates: Rules.candidates(call, since, inputs["limit"] || 200)}
  end

  # The edge is told who's subscribed to the alerts too, for its own alert where no server answers.
  def call("evaluate", _inputs, call), do: evaluate(call, nil)

  def call("record", %{"records" => records}, _call) do
    Record.record(Enum.map(records, &Map.drop(&1, ["time", "traceId", "spanId"])))
    %{recorded: length(records)}
  end

  @doc """
  The bucket GreptimeDB keeps its data in, and its keys: `GREPTIMEDB_BUCKET`, `GREPTIMEDB_ACCESS_KEY_ID` and
  `GREPTIMEDB_SECRET_ACCESS_KEY` in the server's environment, which its secrets manager gives it. Called by
  `GreptimeDB.Server`.
  """
  def bucket(_call) do
    keys = %{
      "bucket" => "GREPTIMEDB_BUCKET",
      "access_key_id" => "GREPTIMEDB_ACCESS_KEY_ID",
      "secret_access_key" => "GREPTIMEDB_SECRET_ACCESS_KEY"
    }

    Map.new(keys, fn {field, name} -> {field, System.fetch_env!(name)} end)
  end

  @doc """
  Takes or renews this server's hold on running GreptimeDB, as the network's active server in `epoch`
  (`GreptimeDB.Hold.take/4`), kept as `hold.json` in GreptimeDB's bucket, where its container reads it too
  (`image/entrypoint.sh`): whether it took it, and until when. Called by `GreptimeDB.Server`.
  """
  def take(call, epoch) do
    me = Service.server()

    {took, now} =
      hold(
        bucket(call),
        &with({took, now} <- GreptimeDB.Hold.take(&1, me, epoch, System.os_time(:millisecond)), do: {{took, now}, now})
      )

    %{"took" => took, "until" => now["until"]}
  end

  @doc "Lets this server's hold go, once its GreptimeDB has stopped (`GreptimeDB.Hold.released/2`). Called by `GreptimeDB.Server`."
  def release(call) do
    me = Service.server()
    hold(bucket(call), &{:ok, &1 && GreptimeDB.Hold.released(&1, me)})
    :ok
  end

  # `hold.json` in GreptimeDB's bucket changed as `change` says, `{get, now}` of what's there (`nil` for none), written
  # only over what was read (S3's conditional writes, as R2 takes them), or read and changed again: gives `get`.
  defp hold(bucket, change) do
    url = bucket["bucket"] <> "/hold.json"

    sign = [
      access_key_id: bucket["access_key_id"],
      secret_access_key: bucket["secret_access_key"],
      service: :s3,
      region: "auto"
    ]

    {was, condition} =
      case Req.get!(url, aws_sigv4: sign, retry: false, decode_body: false) do
        %{status: 200, body: body} = response -> {JSON.decode!(body), {"if-match", hd(response.headers["etag"])}}
        %{status: 404} -> {nil, {"if-none-match", "*"}}
        %{status: status} -> raise "GreptimeDB's bucket answered #{status} for its hold"
      end

    case change.(was) do
      {get, ^was} ->
        get

      {get, now} ->
        case Req.put!(url, body: JSON.encode!(now), headers: [condition], aws_sigv4: sign, retry: false) do
          %{status: 200} -> get
          %{status: 412} -> hold(bucket, change)
          %{status: status} -> raise "GreptimeDB's bucket answered #{status} as its hold was written"
        end
    end
  end

  @doc """
  Sends the exports kept in the app's artifact on to GreptimeDB, oldest first, for up to `@sends`, and removes each
  once it's there; then has the alert rules evaluated. Where GreptimeDB took none, only `telemetry not arriving` is,
  which no query can be (`GreptimeDB.Rules`): by how long the oldest export it hasn't taken has waited. Only the server
  running GreptimeDB sends, each minute (`GreptimeDB.Server`), so none is sent twice. The newest `@kept` are kept, so a
  GreptimeDB that never comes back doesn't fill the bucket.
  """
  def ingest(call) do
    {old, names} = call.own |> Artifact.list("otlp/") |> Enum.sort() |> then(&Enum.split(&1, -@kept))
    for name <- old, do: Artifact.remove(call.own, name)
    until = System.os_time(:millisecond) + @sends

    {sent, why} =
      names
      |> Stream.chunk_every(50)
      |> Stream.take_while(fn _chunk -> System.os_time(:millisecond) < until end)
      |> Enum.reduce_while({[], nil}, fn chunk, {sent, _why} ->
        case sent(call, chunk) do
          {:ok, taken} -> {:cont, {sent ++ taken, nil}}
          {:error, why} -> {:halt, {sent, why}}
        end
      end)

    if sent == [] and names != [] do
      Rules.subscribed(call)
      Rules.evaluate(call, nil, {waited(hd(names)), why || "GreptimeDB took none of it"})
    else
      evaluate(call, {0, nil})
    end

    :ok
  end

  # The alert rules evaluated, after a batch GreptimeDB took some of: every rule, as `evaluate` has it.
  defp evaluate(call, arriving) do
    Rules.subscribed(call)
    server = server(call)
    Rules.evaluate(call, &Service.call(call, Server, :query, [&1, nil], server), arriving)
  end

  # How long the export kept as `name` (`keep/3`) has waited, in whole minutes.
  defp waited(name) do
    [time | _] = name |> Path.basename() |> String.split("-")
    div(System.os_time(:nanosecond) - String.to_integer(time), 60_000_000_000)
  end

  # Each of `names` sent, and removed once GreptimeDB took it: `{:ok, those sent}`, or `{:error, why}` where GreptimeDB
  # couldn't be asked. Read and removed 16 at a time, as each is a request to the bucket.
  defp sent(call, names) do
    {:ok, sent!(call, names)}
  rescue
    error -> {:error, String.slice(Exception.message(error), 0, 300)}
  catch
    :exit, why -> {:error, String.slice(inspect(why), 0, 300)}
  end

  defp sent!(call, names) do
    read =
      names
      |> Task.async_stream(&{&1, Artifact.read(call.own, &1)}, max_concurrency: 16, timeout: 60_000)
      |> Enum.flat_map(fn {:ok, {name, read}} ->
        with({:ok, data, _tag} <- read, do: [{name, data}], else: (_ -> []))
      end)

    exports = for {name, data} <- read, do: %{"signal" => signal(name), "otlp" => Base.encode64(data)}
    answers = Service.call(call, Server, :write, [exports], server(call))
    taken = for {{name, _data}, "ok"} <- Enum.zip(read, answers), do: name
    taken |> Task.async_stream(&Artifact.remove(call.own, &1), max_concurrency: 16, timeout: 60_000) |> Stream.run()
    taken
  end

  # The signal a kept blob is of, its extension.
  defp signal(name), do: name |> Path.extname() |> String.trim_leading(".")

  # The server running GreptimeDB: the network's active one, as the edge names it.
  defp server(call) do
    active = (OneCore.Servers.active() || %{})["key"]

    cond do
      active in Service.servers(call, Server) -> active
      active ->
        raise Call.Refused,
          message: "The network's active server can't run GreptimeDB: `services` says what it lacks",
          code: :failed_precondition

      true ->
        raise Call.Refused, message: "None of the network's servers is up to run GreptimeDB just now", code: :failed_precondition
    end
  end

  defp dropped(signal, why) do
    Counter.create(:"greptimedb.exports.dropped", %{
      description: "An export GreptimeDB didn't take, which was dropped, by signal and why"
    })

    Counter.add(:"greptimedb.exports.dropped", 1, %{"signal" => signal, "why" => why})
    :ok
  end

  # One export held by this server's service, which writes or keeps what it holds a minute at a time
  # (`GreptimeDB.Server.hold/3`), or kept at once where it doesn't run here.
  defp hold(call, signal, otlp) do
    if Service.server() in Service.servers(call, Server),
      do: Service.call(call, Server, :hold, [signal, otlp], Service.server()),
      else: keep(call, signal, Base.decode64!(otlp))

    :ok
  rescue
    _ -> dropped(signal, "raised")
  catch
    :exit, _ -> dropped(signal, "exited")
  end

  @doc "Keeps the export requests of `signal` the service held, in base64, as one blob. Called by `GreptimeDB.Server`."
  def kept(call, signal, otlp), do: keep(call, signal, Base.decode64!(otlp))

  # One export kept, as `otlp/<day>/<hour>/<time>-<server>-<bytes>.<signal>`, named as the edge's minutes are, so
  # they're sent in order. One that isn't is dropped, and counted (`greptimedb.exports.dropped`, by signal and why),
  # not logged: what's exported of a failure here would come back here.
  defp keep(call, signal, data) do
    now = DateTime.utc_now()
    iso = DateTime.to_iso8601(now)
    time = DateTime.to_unix(now, :nanosecond)

    name =
      "otlp/#{String.slice(iso, 0, 10)}/#{String.slice(iso, 11, 2)}/#{time}-#{String.slice(Service.server(), 0, 8)}-#{byte_size(data)}.#{signal}"

    Artifact.write(call.own, name, data)
    :ok
  rescue
    _ -> dropped(signal, "raised")
  catch
    :exit, _ -> dropped(signal, "exited")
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
