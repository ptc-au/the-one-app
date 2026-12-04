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
  answered it arrives once one does. So does what the servers export while none runs GreptimeDB, as at a leader's
  restart (a deploy): it's kept there the same way, and sent on once one does. Telemetry about that failing can't be
  told through it, so a failure to keep it is dropped.
  """
  @behaviour OneCore.App
  alias GreptimeDB.{Leader, Record, Rules, Server}
  alias OneCore.{Artifact, Call, Service}
  alias OpenTelemetryAPIExperimental.Counter
  require Counter

  # The blob of the app's artifact that says who the leader is, and GreptimeDB's metadata as it last saved it.
  @metadata "metadata"

  # How many of the blobs kept in the artifact are sent on at a time, and how many are kept at most (the newest).
  @edge_batch 60
  @kept 1000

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
      "core" => ">= 0.48.58",
      "database" => "to run GreptimeDB on one server at a time, and keep its alert rules"
    }

  @impl true
  def environment do
    %{
      "GREPTIMEDB_BUCKET" => "to keep GreptimeDB's data in its bucket",
      "GREPTIMEDB_ACCESS_KEY_ID" => "to keep GreptimeDB's data in its bucket",
      "GREPTIMEDB_SECRET_ACCESS_KEY" => "to keep GreptimeDB's data in its bucket"
    }
  end

  # The server holding the app's database lease is elected each minute, so GreptimeDB runs where the lease is; and the
  # alert rules are evaluated each minute, as Prometheus's are.
  @impl true
  def jobs, do: [%{tool: "elect", every: 60}, %{tool: "evaluate", every: 60}]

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
        outputs: @alert
      },
      %{
        name: "alert_resolved",
        description:
          "An alert that fired is over: its rule's query hasn't given its row for the rule's `keep_firing_for`.",
        inputs: %{type: "object", properties: %{rule: %{type: "string"}}},
        outputs: @alert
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
          "Which model judges alert candidates and what it's told: the network's own (model, notes), nil where it's the default, and the default model",
        read_only: true,
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object"}
      },
      %{
        name: "set_alert_judge",
        description:
          "Sets the judge of alert candidates: its model (a decision model, <provider>/<model> through AI Gateway), and notes it reads with every candidate, of what's known or being fixed. Only what's given changes, and an empty one goes back to the default",
        inputs: %{
          type: "object",
          properties: %{model: %{type: "string"}, notes: %{type: "string"}}
        },
        outputs: %{type: "object"}
      },
      %{
        name: "evaluate",
        description: "Evaluates the alert rules once, as its scheduled job does each minute",
        inputs: %{type: "object", properties: %{}},
        outputs: %{type: "object", properties: %{rules: %{type: "integer"}, judged: %{type: "integer"}}}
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

  def call("alert_rules", _inputs, call), do: %{rules: Rules.list(call)}
  def call("set_alert_rule", inputs, call), do: Rules.set(call, inputs)
  def call("remove_alert_rule", %{"name" => name}, call), do: Rules.remove(call, name)
  def call("alert_judge", _inputs, call), do: Rules.judge(call)
  def call("set_alert_judge", inputs, call), do: Rules.set_judge(call, inputs)

  def call("alert_candidates", inputs, call) do
    since = System.system_time(:second) - round((inputs["hours"] || 24) * 3600)
    %{candidates: Rules.candidates(call, since, inputs["limit"] || 200)}
  end

  # Nothing to evaluate against while GreptimeDB runs nowhere: the alerts stay as they were. The edge is told who's
  # subscribed to them either way, for its own alert where no server answers.
  def call("evaluate", _inputs, call) do
    Rules.subscribed(call)

    case leader(call) do
      nil -> %{rules: 0, judged: 0}
      server -> Rules.evaluate(call, &Service.call(call, Server, :query, [&1, nil], server))
    end
  end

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

    values = Map.new(keys, fn {field, name} -> {field, System.get_env(name)} end)
    missing = for {field, nil} <- values, do: keys[field]
    if missing != [], do: raise("this server has no #{Enum.join(missing, ", ")} in its environment")
    values
  end

  @doc """
  The server `me` elected leader at `now` (`GreptimeDB.Leader.elect/3`), giving the blob it named: who leads, the
  metadata saved last and until when the leader waits, what `GreptimeDB.Server` starts from. Called by it.
  """
  def elect(call, me, now), do: change(call, &Leader.elect(&1, me, now))

  @doc """
  Whether the server `me` is the leader still at `now`, or the first, renewing its lease (`GreptimeDB.Leader.resume/3`).
  Called by `GreptimeDB.Server`.
  """
  def resume(call, me, now), do: change(call, &Leader.resume(&1, me, now))

  @doc """
  The blob, where the server `me`, starting again at `now`, is the leader still, or the first, and otherwise `false`
  (`GreptimeDB.Leader.resumed/3`). Called by `GreptimeDB.Server`.
  """
  def resumed(call, me, now), do: change(call, &Leader.resumed(&1, me, now))

  @doc """
  GreptimeDB's metadata, `snapshot`, saved by the server `me` at `now` where it's still the leader: `kept`, or `lost`
  (`GreptimeDB.Leader.save/4`). Called by `GreptimeDB.Server`.
  """
  def save(call, me, snapshot, now), do: change(call, &Leader.save(&1, me, snapshot, now))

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
  Sends the minutes kept in the app's artifact on to GreptimeDB, oldest first, and removes each once it's there: the
  edge's, and what servers exported while none ran it. The newest `@kept` are kept, so a GreptimeDB that never comes
  back doesn't fill the bucket. Called by `GreptimeDB.Server` each minute.
  """
  def edge(call) do
    {old, names} = call.own |> Artifact.list("otlp/") |> Enum.sort() |> then(&Enum.split(&1, -@kept))
    for name <- old, do: Artifact.remove(call.own, name)

    for name <- Enum.take(names, @edge_batch),
        {:ok, data, _tag} <- [Artifact.read(call.own, name)],
        Service.call(call, Server, :write, [signal(name), Base.encode64(data)], Service.server()) == "ok",
        do: Artifact.remove(call.own, name)

    :ok
  end

  # The signal a kept blob is of, its extension.
  defp signal(name), do: name |> Path.extname() |> String.trim_leading(".")

  # Sends one export to GreptimeDB, on the leader, and keeps it in the app's artifact (`edge/1` sends it on) where
  # there's none yet or it's starting. Anything else that fails is dropped, and counted (`greptimedb.exports.dropped`,
  # by signal and why), not logged: what's exported of a failure here would come back here.
  defp write(call, signal, otlp) do
    sent = if server = leader(call), do: Service.call(call, Server, :write, [signal, otlp], server)

    cond do
      sent in [nil, "starting"] -> keep(call, signal, otlp)
      sent != "ok" -> dropped(signal, "refused")
      true -> :ok
    end

    :ok
  rescue
    _ -> dropped(signal, "raised")
  catch
    :exit, _ -> dropped(signal, "exited")
  end

  defp dropped(signal, why) do
    Counter.create(:"greptimedb.exports.dropped", %{
      description: "An export GreptimeDB didn't take, which was dropped, by signal and why"
    })

    Counter.add(:"greptimedb.exports.dropped", 1, %{"signal" => signal, "why" => why})
    :ok
  end

  # `otlp/<day>/<hour>/<time>-<server>-<bytes>.<signal>`, named as the edge's minutes are, so they're sent in order.
  defp keep(call, signal, otlp) do
    data = Base.decode64!(otlp)
    now = DateTime.utc_now()
    iso = DateTime.to_iso8601(now)
    time = DateTime.to_unix(now, :nanosecond)

    name =
      "otlp/#{String.slice(iso, 0, 10)}/#{String.slice(iso, 11, 2)}/#{time}-#{String.slice(Service.server(), 0, 8)}-#{byte_size(data)}.#{signal}"

    Artifact.write(call.own, name, data)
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
