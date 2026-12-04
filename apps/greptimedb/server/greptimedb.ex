defmodule GreptimeDB do
  @moduledoc """
  GreptimeDB: the network's telemetry, what its servers, clients and edge did, kept in GreptimeDB (`GreptimeDB.Server`),
  with its data in a bucket of its own, and read in SQL (`sql`): all of it by the network's owners, and by anyone else
  as `GreptimeDB.Scope` lets them. GreptimeDB runs in the one container the network has of it, on Cloudflare,
  whichever server starts it, and only while it's used.

  Each server's OpenTelemetry SDK exports what it gathered once a minute (`OneCore.Otlp`, the hook `exported`), and
  each client what it gathered of itself (the hook `measured`), stamped with the device and person its request proved
  it is; the edge keeps its spans a minute at a time (`edge/worker.ts`). Each export is kept in the app's own artifact
  as it is, OTLP, and sent on from there in a batch (`ingest/1`), oldest first: as a server has exported for
  `@every` since its last batch, and as a query starts, which answers from what's there already, so GreptimeDB's container runs a few minutes in ten while servers
  run, and not at all while none does. A batch sent has the alert rules evaluated, so they're evaluated as telemetry
  arrives, and not while none does.
  """
  @behaviour OneCore.App
  alias GreptimeDB.{Record, Rules, Server}
  alias OneCore.{Artifact, Call, Service}
  alias OpenTelemetryAPIExperimental.Counter
  require Counter

  # The blob of the app's artifact a server before kept GreptimeDB's metadata in, where it ran it on its own disk.
  @metadata "metadata"

  # The blob that says which server sends the kept exports on, until when (`take/3`).
  @sending "sending"

  # How often a server that's exporting sends a batch, and how long one may take before another server may send, ms.
  @every 10 * 60_000
  @hold 5 * 60_000

  # How long a batch sends for at most, within its hold, and how many exports are kept at most (the newest): a day of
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
          "What the alert rules found and the judge decided, newest first, kept 30 days: each candidate's rule, labels, value, whether it was sent, the kind of problem, the judge's reason and the probability the model gave each question. For tuning the rules and the judge",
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
  def hook("exported", %{"signal" => signal, "otlp" => otlp}, call) do
    hold(call, signal, otlp)
    due(call)
  end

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

    Task.start(fn -> ingest(call) end)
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

  # Whether this server took the lease to send. A write the bucket couldn't say landed, as another server took it at
  # once, is read back: it's this server's only where the lease now says so.
  defp lease(call, me) do
    elem(Artifact.get_and_update(call.own, @sending, &sending(&1, me)), 0)
  rescue
    OneCore.Bucket.Ambiguous ->
      case Artifact.read(call.own, @sending) do
        {:ok, data, _tag} -> match?(%{"by" => ^me, "until" => until} when until > 0, JSON.decode!(data))
        _ -> false
      end
  end

  @doc """
  Sends the exports kept in the app's artifact on to GreptimeDB, oldest first, for up to `@sends`, and removes each
  once it's there; then has the alert rules evaluated, and the edge told who's subscribed to them. Where GreptimeDB took
  none, only `telemetry not arriving` is, which no query can be (`GreptimeDB.Rules`): by how long the oldest export it
  hasn't taken has waited. One server at a time sends (`take/3`), so none is sent twice; one that finds another sending
  sends nothing. The newest `@kept` are kept, so a GreptimeDB that never comes back doesn't fill the bucket. Called as a query starts, and by `due/1`.
  """
  def ingest(call) do
    me = Service.server()

    if lease(call, me) do
      try do
        migrate(call)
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

        cond do
          sent != [] ->
            evaluate(call, {0, nil})

          names != [] ->
            Rules.subscribed(call)
            Rules.evaluate(call, nil, {waited(hd(names)), why || "GreptimeDB took none of it"})

          true ->
            :ok
        end
      after
        Artifact.update(call.own, @sending, fn data ->
          was = data && JSON.decode!(data)
          if released(was, me) == was, do: data, else: JSON.encode!(released(was, me))
        end)
      end
    end

    :ok
  end

  # `take/3` of the blob as it's kept, JSON.
  defp sending(data, me) do
    case take(data && JSON.decode!(data), me, System.os_time(:millisecond)) do
      {true, now} -> {true, JSON.encode!(now)}
      {false, _was} -> {false, data}
    end
  end

  @doc """
  Whether `me` sends the kept exports at `now` (ms since the epoch), and the blob that says so, for
  `OneCore.Artifact.get_and_update/3`: not while another holds it, until its `until`, which a server that stopped
  partway lets run out.
  """
  def take(%{"by" => by, "until" => until} = was, me, now) when by != me and until > now, do: {false, was}
  def take(_was, me, now), do: {true, %{"by" => me, "until" => now + @hold}}

  @doc "The blob once `me` is done sending: held until now no longer, where it's still `me`'s, else as it is."
  def released(%{"by" => me} = was, me), do: Map.put(was, "until", 0)
  def released(was, _me), do: was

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

  # The snapshot of GreptimeDB's metadata a server before kept in the blob `metadata`, put in GreptimeDB's bucket as
  # its container keeps it (`image/entrypoint.sh`), where the bucket has none yet, and the blob removed, once.
  defp migrate(call) do
    with false <- :persistent_term.get({__MODULE__, :migrated}, false),
         {:ok, data, _tag} <- Artifact.read(call.own, @metadata) do
      if snapshot = JSON.decode!(data)["snapshot"] do
        bucket = bucket(call)

        sign = [
          access_key_id: bucket["access_key_id"],
          secret_access_key: bucket["secret_access_key"],
          service: :s3,
          region: "auto"
        ]

        url = bucket["bucket"] <> "/snapshot/metadata.fb"

        if Req.head!(url, aws_sigv4: sign, retry: false).status == 404,
          do: %{status: 200} = Req.put!(url, body: Base.decode64!(snapshot), aws_sigv4: sign, retry: false)
      end

      Artifact.remove(call.own, @metadata)
    end

    :persistent_term.put({__MODULE__, :migrated}, true)
  end

  # A batch sent in a task of its own, where this server's last was `@every` ago or more.
  defp due(call) do
    now = System.os_time(:millisecond)

    if now - :persistent_term.get({__MODULE__, :sent}, 0) >= @every do
      :persistent_term.put({__MODULE__, :sent}, now)
      Task.start(fn -> ingest(call) end)
    end

    :ok
  end

  # The signal a kept blob is of, its extension.
  defp signal(name), do: name |> Path.extname() |> String.trim_leading(".")

  # A server running GreptimeDB's service, which starts its container: this one, where it does.
  defp server(call) do
    here = Service.server()
    servers = Service.servers(call, Server)

    if here in servers,
      do: here,
      else: List.first(servers) || raise(Call.Refused, "No server runs GreptimeDB's service just now")
  end

  defp dropped(signal, why) do
    Counter.create(:"greptimedb.exports.dropped", %{
      description: "An export GreptimeDB didn't take, which was dropped, by signal and why"
    })

    Counter.add(:"greptimedb.exports.dropped", 1, %{"signal" => signal, "why" => why})
    :ok
  end

  # One export held by this server's service, which keeps what it holds a minute at a time (`GreptimeDB.Server.hold/3`),
  # or kept at once where it doesn't run here.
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
