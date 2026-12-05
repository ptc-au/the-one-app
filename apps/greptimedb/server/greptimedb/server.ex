defmodule GreptimeDB.Server do
  @moduledoc """
  GreptimeDB, standalone, in its container (`server/image`) beside the network's active server, as the edge names it
  (`OneCore.Servers.active?/0`): with Podman on a server of the network's own, and as a Cloudflare Container beside the
  Cloudflare fallback where that's the active one (`OneCore.Container`), so it sleeps with it. The network's telemetry,
  which every server, client and the edge send their OTLP to, and agents read in SQL. The service is on every network
  server; the active one runs GreptimeDB once the one before has stopped its own (`GreptimeDB.Hold`), and keeps it up
  while it's named, renewing its hold each minute; one that isn't named any more stops it and lets the hold go. Its
  data and its metadata are in a bucket of its own, with keys scoped to that bucket alone (`GreptimeDB.bucket/1`, from
  the server's environment), kept for 14 days (`ttl` of the database `public`); the container keeps its metadata there
  itself (`image/entrypoint.sh`), as its disk is new each time it starts. Everything reaches it through this service's
  functions, as one of two users, `one`, which writes, and `reader`, read-only, which every query runs as, whose
  passwords are made from the bucket's secret key, so every server has the same.

  What this server's SDK and the devices that ask it export is held a minute (`hold/3`), and then written to GreptimeDB
  where it runs here, or else kept in the app's artifact, where the server running it finds it each minute
  (`GreptimeDB.ingest/1`), with what the edge kept, and then evaluates the alert rules.
  """
  use GenServer
  @behaviour OneCore.Service
  alias GreptimeDB.Hold

  # The folder of the app's server with its image.
  @image "server/image"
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
  def needs, do: "Podman, to run GreptimeDB's container where this server is the network's active one."

  @impl OneCore.Service
  def lacks, do: OneCore.Container.lacks()

  # How often it looks whether it's the active server, renews its hold, writes what it holds and has what's kept sent.
  @every 60_000

  # What it holds, each field with the default of a process that has just started: a process an update carries on
  # in this code (`OneCore.Apps.Process.kept/2`) has the fields its code before lacked at these, as `:address` was lacking when the
  # container came to run beside the active server, and crashed every call for it.
  defstruct env: nil, held: %{}, address: nil, until: 0, minute: nil, ingest: nil, first: true, failed: nil

  @impl GenServer
  def init(_) do
    # So what it holds is kept as it's stopped (`terminate/2`).
    Process.flag(:trap_exit, true)
    send(self(), :minute)
    {:ok, %__MODULE__{}}
  end

  @doc """
  Holds an OTLP export request of `signal`, `otlp` in base64, to be written within `@every`: export requests of one kind
  are one when put one after another, as protobuf merges the repeated fields of messages put together.
  """
  def hold(service, signal, otlp), do: GenServer.cast(service, {:hold, signal, Base.decode64!(otlp)})

  # What its container is given, made once, in its own process, which knows whom it runs for.
  @impl GenServer
  def handle_call(:env, _from, %{env: nil} = state), do: with(env = env(), do: {:reply, env, %{state | env: env}})
  def handle_call(:env, _from, state), do: {:reply, state.env, state}

  def handle_call(:address, _from, state) do
    if state.address &&
         Hold.holds?(%{"by" => OneCore.Service.server(), "until" => state.until}, OneCore.Service.server(), now()),
       do: {:reply, {:ok, state.address}, state},
       else: {:reply, if(state.failed, do: {:failed, state.failed}, else: :none), state}
  end

  @impl GenServer
  def handle_cast({:hold, signal, data}, state),
    do: {:noreply, update_in(state.held, &Map.update(&1, signal, [data], fn was -> [was, data] end))}

  @impl GenServer
  # Each minute, one at a time: GreptimeDB taken up, kept up or stopped here, as the edge names this server or not, and
  # what's held written to it, or kept where it doesn't run here.
  def handle_info(:minute, %{minute: nil} = state) do
    Process.send_after(self(), :minute, @every)
    service = self()
    who = List.first(OneCore.Service.acts_for())
    {held, state} = {state.held, %{state | held: %{}}}
    task = Task.async(fn -> minute(service, who, Map.take(state, [:address, :until, :first, :failed]), held) end)
    {:noreply, %{state | minute: task.ref}}
  end

  def handle_info(:minute, state), do: {:noreply, state}

  # What's kept sent from here, where GreptimeDB runs here, while none of it is being sent already: it may take minutes,
  # past the next renewal of the hold.
  def handle_info({ref, now}, %{minute: ref} = state) do
    Process.demonitor(ref, [:flush])
    state = Map.merge(%{state | minute: nil, first: false}, now)
    service = self()
    who = List.first(OneCore.Service.acts_for())

    if state.address && state.ingest == nil && who,
      do: {:noreply, %{state | ingest: Task.async(fn -> OneCore.Service.app(service, who, :ingest) end).ref}},
      else: {:noreply, state}
  end

  def handle_info({ref, _sent}, %{ingest: ref} = state) do
    Process.demonitor(ref, [:flush])
    {:noreply, %{state | ingest: nil}}
  end

  def handle_info({:DOWN, ref, :process, _task, _why}, %{minute: ref} = state), do: {:noreply, %{state | minute: nil}}
  def handle_info({:DOWN, ref, :process, _task, _why}, %{ingest: ref} = state), do: {:noreply, %{state | ingest: nil}}
  def handle_info({:EXIT, _from, _why}, state), do: {:noreply, state}
  def handle_info(_other, state), do: {:noreply, state}

  @impl GenServer
  def terminate(_why, state), do: keep(self(), List.first(OneCore.Service.acts_for()), state.held)

  # A minute's work, as `handle_info(:minute)` says: what's to be of this process's state after it.
  defp minute(_service, nil, _state, _held), do: %{}

  defp minute(service, who, state, held) do
    me = OneCore.Service.server()
    active = OneCore.Servers.active()

    # Where the edge hasn't said yet which is active, as just after this server starts, nothing changes till it has.
    up =
      case OneCore.Servers.active?() do
        true -> taken(service, who, me, active["epoch"], state)
        false -> stopped(service, who, state)
        nil -> %{address: nil, until: state.until, first: state.first, failed: state.failed}
      end

    if up.address, do: written(service, who, up.address, held), else: keep(service, who, held)
    up
  end

  # Its hold taken or renewed, and GreptimeDB started or kept up, where the hold is this server's. One that can't
  # renew it stops GreptimeDB as it runs out, before another may take it.
  defp taken(service, who, me, epoch, state) do
    %{"took" => took, "until" => until} = OneCore.Service.app(service, who, :take, [epoch])

    cond do
      took ->
        address =
          OneCore.Container.start(service, @image,
            env: GenServer.call(service, :env, 30_000),
            memory: @memory,
            idle: Hold.lease()
          )

        # Renewed again once it's up, where it's just started, which may take minutes: its container runs on for its idle
        # time from then, which the hold's `until` covers.
        until = if state.address, do: until, else: OneCore.Service.app(service, who, :take, [epoch])["until"]
        %{address: address, until: until, failed: nil}

      state.address ->
        stopped(service, who, state)

      true ->
        %{address: nil, until: 0, failed: nil}
    end
  rescue
    error ->
      # Said by every call while it isn't up (`ready!/1`), as its setup may be what's wrong: a key its container needs.
      failed = Exception.message(error)

      if Hold.holds?(%{"by" => me, "until" => state.until}, me, now()),
        do: %{address: state.address, until: state.until, failed: failed},
        else: Map.put(stopped(service, who, state), :failed, failed)
  end

  # GreptimeDB stopped here, where it ran, or where it may as this server starts, and then the hold let go.
  defp stopped(service, who, state) do
    if state.address || state.first do
      OneCore.Container.stop(service, @image)
      OneCore.Service.app(service, who, :release)
    end

    %{address: nil, until: 0, failed: nil}
  rescue
    _ -> %{address: nil, until: 0, failed: nil}
  end

  # What's held written to GreptimeDB at `address`, a request per signal; what it didn't take kept, for the next.
  defp written(service, who, address, held) do
    env = GenServer.call(service, :env, 30_000)

    for {signal, data} <- held do
      case post(address, env, signal, IO.iodata_to_binary(data)) do
        "ok" -> :ok
        _why -> keep(service, who, %{signal => data})
      end
    end
  end

  # What's held kept by the app, a blob per signal. Lost where it can't be, as telemetry about that would come here.
  defp keep(_service, nil, _held), do: :ok

  defp keep(service, who, held) do
    for {signal, data} <- held,
        do: OneCore.Service.app(service, who, :kept, [signal, Base.encode64(IO.iodata_to_binary(data))])
  rescue
    _ -> :ok
  end

  defp now, do: System.os_time(:millisecond)

  @doc """
  Sends OTLP export requests, each `%{"signal", "otlp"}` (`traces`, `metrics` or `logs`, and the request in base64), to
  GreptimeDB, in order, and says how each went: `ok`, or what GreptimeDB answered. It logs nothing, since what it
  logged would be exported and sent here again.
  """
  def write(service, exports) do
    {address, env} = ready!(service)

    for %{"signal" => signal, "otlp" => otlp} <- exports,
        signal in Map.keys(@headers),
        do: post(address, env, signal, Base.decode64!(otlp))
  end

  defp post(address, env, signal, data) do
    case Req.post(address <> "/v1/otlp/v1/#{signal}",
           headers: [{"content-type", "application/x-protobuf"} | @headers[signal]],
           body: data,
           auth: {:basic, "one:#{env["ONE_PASSWORD"]}"},
           retry: false,
           receive_timeout: 60_000
         ) do
      {:ok, %{status: 200}} -> "ok"
      {:ok, %{status: status, body: body}} -> "GreptimeDB answered #{status}: #{String.slice(inspect(body), 0, 500)}"
      {:error, error} -> Exception.message(error)
    end
  end

  @doc """
  Runs SQL as the read-only user, and gives each statement's columns and rows, and how long it took, as GreptimeDB's
  HTTP API says: all of it for one of the network's owners (`reader` nil), and for anyone else (`reader`, the apps
  they see, `apps`, and who they are, `me`) only what `GreptimeDB.Scope` lets them, besides `SHOW TABLES` and `DESC`.
  """
  def query(service, sql, nil), do: sql(ready!(service), sql)

  def query(service, sql, %{"apps" => apps, "me" => me}) do
    ready = ready!(service)

    if Regex.match?(~r/\A\s*(show\s+tables|desc(ribe)?\s+(table\s+)?[\w."]+)\s*;?\s*\z/i, sql) do
      sql(ready, sql)
    else
      %{"results" => [%{"rows" => columns}]} =
        sql(
          ready,
          "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'"
        )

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

  # GreptimeDB's address here and what its container was given, where it runs here.
  defp ready!(service) do
    case GenServer.call(service, :address, 30_000) do
      {:ok, address} ->
        {address, GenServer.call(service, :env, 30_000)}

      :none ->
        raise OneCore.Call.Refused,
          message: "GreptimeDB is starting on the network's active server: ask again in a minute",
          code: :failed_precondition

      {:failed, why} ->
        raise OneCore.Call.Refused,
          message: "GreptimeDB can't start on the network's active server: #{why}",
          code: :failed_precondition
    end
  end

  # What its container is given: its bucket and keys, by the app for whoever it runs for here, its users' passwords,
  # made from the bucket's secret key, and this server's key, which runs it only while it holds the bucket's hold.
  defp env do
    who = List.first(OneCore.Service.acts_for()) || raise "greptimedb doesn't run for anyone on this server yet"
    bucket = OneCore.Service.app(self(), who, :bucket)

    password =
      &Base.url_encode64(:crypto.mac(:hmac, :sha256, bucket["secret_access_key"], "greptimedb " <> &1), padding: false)

    %{
      "GREPTIMEDB_BUCKET" => bucket["bucket"],
      "GREPTIMEDB_ACCESS_KEY_ID" => bucket["access_key_id"],
      "GREPTIMEDB_SECRET_ACCESS_KEY" => bucket["secret_access_key"],
      "ONE_PASSWORD" => password.("one"),
      "READER_PASSWORD" => password.("reader"),
      "HOLDER" => OneCore.Service.server()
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
