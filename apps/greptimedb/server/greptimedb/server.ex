defmodule GreptimeDB.Server do
  @moduledoc """
  GreptimeDB, standalone, in the one container the network has of it on Cloudflare (`server/image`,
  `OneCore.Container`'s `network`), whichever server starts it: the network's telemetry, which every server, client and
  the edge send their OTLP to, and agents read in SQL. It has one home, so nothing elects where it runs: the service
  is on every network server, and any of them starts it as a batch of exports or a query needs it, and it stops once
  nothing has asked anything of it for `@idle`, as Cloudflare stops a container then. Its data and its metadata are in
  a bucket of its own, with keys scoped to that bucket alone (`GreptimeDB.bucket/1`, from the server's environment),
  kept for 14 days (`ttl` of the database `public`); the container keeps its metadata there itself
  (`image/entrypoint.sh`), as its disk is new each time it starts. Everything reaches it through this service's
  functions, as one of two users, `one`, which writes, and `reader`, read-only, which every query runs as, whose
  passwords are made from the bucket's secret key, so every server has the same.
  """
  use GenServer
  @behaviour OneCore.Service

  # The folder of the app's server with its image.
  @image "server/image"
  # How long its container runs on after it was last asked anything, in ms: long enough for a query after a batch.
  @idle 3 * 60_000
  # The memory its container runs with: GreptimeDB's caches and buffers are capped to fit (`image/config.toml`).
  @memory 2 * 1024 * 1024 * 1024

  # How each signal is kept: spans in one table, `opentelemetry_traces`, with its attributes as columns; and each
  # metric with every resource attribute (`host.name`, `one.server`, `one.device`) as a label, as its own are.
  @headers %{
    "traces" => [{"x-greptime-pipeline-name", "greptime_trace_v1"}],
    "metrics" => [{"x-greptime-otlp-metric-promote-all-resource-attrs", "true"}],
    "logs" => []
  }

  @impl OneCore.Service
  def called, do: "GreptimeDB"

  @impl OneCore.Service
  def needs, do: "Nothing of this server: GreptimeDB runs in the network's container on Cloudflare, while it's used."

  # How often what this server was given to keep (`hold/3`) is kept, in ms: one blob per signal each time, where one
  # for each device's export each minute was 100 writes a minute, R2's billed Class A operations (PTC's, 4 Dec).
  @every 60_000

  @impl GenServer
  def init(_) do
    # So what it holds is kept as it's stopped (`terminate/2`).
    Process.flag(:trap_exit, true)
    stop_local(OneCore.Service.folder(self()))
    Process.send_after(self(), :keep, @every)
    {:ok, %{env: nil, held: %{}}}
  end

  @doc """
  Holds an OTLP export request of `signal`, `otlp` in base64, to be kept in the app's artifact with the others of its
  signal this server holds, within `@every`: export requests of one kind are one when put one after another, as
  protobuf merges the repeated fields of messages put together.
  """
  def hold(service, signal, otlp), do: GenServer.cast(service, {:hold, signal, Base.decode64!(otlp)})

  # What its container is given, made once, in its own process, which knows whom it runs for.
  @impl GenServer
  def handle_call(:env, _from, %{env: nil} = state), do: with(env = env(), do: {:reply, env, %{state | env: env}})
  def handle_call(:env, _from, state), do: {:reply, state.env, state}

  @impl GenServer
  def handle_cast({:hold, signal, data}, state),
    do: {:noreply, update_in(state.held, &Map.update(&1, signal, [data], fn was -> [was, data] end))}

  @impl GenServer
  def handle_info(:keep, state) do
    Process.send_after(self(), :keep, @every)
    # Whom it keeps for is known only in its own process (`OneCore.Service.acts_for/0`), so it's asked here.
    service = self()
    held = state.held
    who = List.first(OneCore.Service.acts_for())
    if held != %{}, do: Task.start(fn -> keep(service, who, held) end)
    {:noreply, %{state | held: %{}}}
  end

  def handle_info({:EXIT, _from, _why}, state), do: {:noreply, state}

  @impl GenServer
  def terminate(_why, state), do: keep(self(), List.first(OneCore.Service.acts_for()), state.held)

  # What's held kept by the app, a blob per signal. Lost where it can't be, as telemetry about that would come here.
  defp keep(_service, nil, _held), do: :ok

  defp keep(service, who, held) do
    for {signal, data} <- held, do: OneCore.Service.app(service, who, :kept, [signal, Base.encode64(IO.iodata_to_binary(data))])
  rescue
    _ -> :ok
  end

  # GreptimeDB as a server before this code ran it on its own disk (`running.json`), stopped and its files gone: it
  # runs in the network's container now.
  defp stop_local(folder) do
    with {:ok, json} <- File.read(Path.join(folder, "running.json")),
         %{"pid" => pid} <- JSON.decode!(json),
         {:ok, _exe} <- File.read_link("/proc/#{pid}/exe") do
      script = ~S(kill "$1" && timeout 40 tail --pid="$1" -f /dev/null || { kill -KILL "$1"; tail --pid="$1" -f /dev/null; })
      System.cmd("sh", ["-c", script, "sh", "#{pid}"])
    end

    for name <- File.ls!(folder), do: File.rm_rf!(Path.join(folder, name))
  rescue
    _ -> :ok
  end

  @doc """
  Sends OTLP export requests, each `%{"signal", "otlp"}` (`traces`, `metrics` or `logs`, and the request in base64), to
  GreptimeDB, in order, starting its container where it isn't up, and says how each went: `ok`, or what GreptimeDB
  answered. It logs nothing, since what it logged would be exported and sent here again.
  """
  def write(service, exports) do
    {address, env} = ready!(service)

    for %{"signal" => signal, "otlp" => otlp} <- exports, signal in Map.keys(@headers) do
      case Req.post(address <> "/v1/otlp/v1/#{signal}",
             headers: [{"content-type", "application/x-protobuf"} | @headers[signal]],
             body: Base.decode64!(otlp),
             auth: {:basic, "one:#{env["ONE_PASSWORD"]}"},
             retry: false,
             receive_timeout: 60_000
           ) do
        {:ok, %{status: 200}} -> "ok"
        {:ok, %{status: status, body: body}} -> "GreptimeDB answered #{status}: #{String.slice(inspect(body), 0, 500)}"
        {:error, error} -> Exception.message(error)
      end
    end
  end

  @doc """
  Runs SQL as the read-only user, and gives each statement's columns and rows, and how long it took, as GreptimeDB's
  HTTP API says: all of it for one of the network's owners (`reader` nil), and for anyone else (`reader`, the apps
  they see, `apps`, and who they are, `me`) only what `GreptimeDB.Scope` lets them, besides `SHOW TABLES` and `DESC`.
  Its container is started where it isn't up, and waited for.
  """
  def query(service, sql, nil), do: sql(ready!(service), sql)

  def query(service, sql, %{"apps" => apps, "me" => me}) do
    ready = ready!(service)

    if Regex.match?(~r/\A\s*(show\s+tables|desc(ribe)?\s+(table\s+)?[\w."]+)\s*;?\s*\z/i, sql) do
      sql(ready, sql)
    else
      %{"results" => [%{"rows" => columns}]} =
        sql(ready, "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'")

      nonce = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
      scoped = GreptimeDB.Scope.query(sql, Enum.map(columns, &List.to_tuple/1), apps, me, nonce)

      # Only the first statement is planned; what followed it ran read-only, and isn't answered.
      case sql(ready, "EXPLAIN VERBOSE " <> scoped) do
        %{"results" => [%{"rows" => steps}]} -> GreptimeDB.Scope.check!(steps, nonce)
        _ -> raise OneCore.Call.Refused, "One statement at a time: you read your telemetry with one SELECT"
      end

      sql(ready, scoped)
    end
  end

  # Its container up, and its address and what it was given.
  defp ready!(service) do
    env = GenServer.call(service, :env, 30_000)
    {OneCore.Container.start(service, @image, network: true, env: env, memory: @memory, idle: @idle), env}
  end

  # What its container is given: its bucket and keys, by the app for whoever it runs for here, and its users'
  # passwords, made from the bucket's secret key.
  defp env do
    who = List.first(OneCore.Service.acts_for()) || raise "greptimedb doesn't run for anyone on this server yet"
    bucket = OneCore.Service.app(self(), who, :bucket)
    password = &Base.url_encode64(:crypto.mac(:hmac, :sha256, bucket["secret_access_key"], "greptimedb " <> &1), padding: false)

    %{
      "GREPTIMEDB_BUCKET" => bucket["bucket"],
      "GREPTIMEDB_ACCESS_KEY_ID" => bucket["access_key_id"],
      "GREPTIMEDB_SECRET_ACCESS_KEY" => bucket["secret_access_key"],
      "ONE_PASSWORD" => password.("one"),
      "READER_PASSWORD" => password.("reader")
    }
  end

  defp sql({address, env}, sql) do
    response =
      Req.post!(address <> "/v1/sql",
        form: [sql: sql],
        auth: {:basic, "reader:#{env["READER_PASSWORD"]}"},
        retry: false,
        receive_timeout: 60_000
      )

    case response.body do
      %{"output" => output, "execution_time_ms" => ms} -> %{"took_ms" => ms, "results" => Enum.map(output, &result/1)}
      %{"error" => error} -> raise OneCore.Call.Refused, error
      other -> raise "GreptimeDB answered #{response.status}: #{inspect(other)}"
    end
  end

  defp result(%{"records" => %{"schema" => %{"column_schemas" => columns}, "rows" => rows}}),
    do: %{"columns" => Enum.map(columns, & &1["name"]), "rows" => rows}

  defp result(%{"affectedrows" => rows}), do: %{"affected_rows" => rows}
end
