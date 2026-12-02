defmodule GreptimeDB.Server do
  @moduledoc """
  GreptimeDB, standalone, on the one server it's installed on (`install_service`): the network's telemetry, which
  every server, client and the edge send their OTLP to, and agents read in SQL. Its data is in a bucket of its own (the
  network's Vault item "GreptimeDB bucket", switched on for greptimedb: its S3 address `bucket`, `access_key_id` and
  `secret_access_key`, scoped to that bucket alone, as the network's own bucket's keys are the presigner's alone), kept
  for 14 days (`ttl` of the database `public`). The service's folder holds its write-ahead log, its tables' metadata
  and its cache. Nothing of it is reached from outside the machine: it listens on 127.0.0.1 only, on ports chosen as it
  starts, and everything reaches it through this service's functions, as one of two users made as it starts: `one`,
  which writes, and `reader`, read-only, which every query runs as.

  Its program is GreptimeDB's own release, downloaded once into the service's folder and checked against the
  release's SHA-256. Its config (`@config`) caps its caches and buffers to fit a server with
  2 cores and 4 GB beside everything else. It's started through `sh`, which stops it when its input closes, as it does
  when this process ends: GreptimeDB doesn't read its input, so it would outlive the server otherwise.
  """
  use GenServer
  @behaviour OneCore.Service
  alias OpenTelemetryAPIExperimental.Histogram
  require Histogram

  @version "v1.3.2"
  # GreptimeDB's release archives, by `uname`'s system and machine.
  @releases %{
    {"Linux", "x86_64"} => "linux-amd64",
    {"Linux", "aarch64"} => "linux-arm64"
  }
  # How long the data is kept.
  @ttl "14d"
  # How often the edge's minutes kept in the app's artifact are sent here, and GreptimeDB's size measured, in ms.
  @every 60_000
  # Its config: caches and buffers capped to fit a 2-core, 4 GB server beside everything else, and every protocol off but
  # HTTP (OTLP and SQL), on 127.0.0.1.
  @config """
  default_timezone = "UTC"
  max_in_flight_write_bytes = "64MB"
  max_concurrent_queries = 8
  enable_telemetry = false

  [http]
  addr = "{{http}}"
  timeout = "60s"
  body_limit = "32MB"

  [grpc]
  bind_addr = "{{grpc}}"
  runtime_size = 2

  [mysql]
  enable = false

  [postgres]
  enable = false

  [opentsdb]
  enable = false

  [influxdb]
  enable = false

  [prom_store]
  enable = false

  [wal]
  provider = "raft_engine"
  file_size = "32MB"
  purge_threshold = "256MB"

  [query]
  parallelism = 2
  memory_pool_size = "256MB"

  [storage]
  data_home = "{{data}}"
  type = "S3"
  root = "data"
  region = "auto"

  [[region_engine]]
  [region_engine.mito]
  num_workers = 2
  global_write_buffer_size = "64MB"
  global_write_buffer_reject_size = "128MB"
  sst_meta_cache_size = "32MB"
  vector_cache_size = "32MB"
  page_cache_size = "64MB"
  selector_result_cache_size = "16MB"
  range_result_cache_size = "16MB"
  prefilter_result_cache_size = "8MB"
  manifest_cache_size = "16MB"
  write_cache_size = "1GiB"
  scan_memory_limit = "256MB"
  experimental_compaction_memory_limit = "256MB"

  [region_engine.mito.index]
  metadata_cache_size = "16MiB"
  content_cache_size = "32MiB"

  [logging]
  dir = "{{data}}/logs"
  level = "warn"
  append_stdout = true
  """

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
  def os, do: ["linux"]

  @impl OneCore.Service
  def needs,
    do:
      "Linux on x86-64 or arm64, with about 600 MB of memory and a few GB of disk for 14 days of the network's telemetry. " <>
        "Install it on one server only: the network's own."

  @impl GenServer
  def init(_) do
    send(self(), :start)
    Process.send_after(self(), :minute, @every)
    {:ok, %{program: nil, http: nil, users: nil, ready: false}}
  end

  @impl GenServer
  # GreptimeDB is started once the network's Vault has its bucket, which is looked for each minute until it does.
  def handle_info(:start, state) do
    case bucket() do
      {:ok, bucket} ->
        OneCore.Service.lack(self(), nil)
        {:noreply, start(state, bucket)}

      {:error, why} ->
        OneCore.Service.lack(self(), "GreptimeDB has no bucket: #{why}")
        Process.send_after(self(), :start, @every)
        {:noreply, state}
    end
  end

  def handle_info(:ready?, state) do
    case Req.get("http://127.0.0.1:#{state.http}/health", retry: false, receive_timeout: 2000) do
      {:ok, %{status: 200}} ->
        # The database's TTL is each table's that doesn't say its own, as every table OTLP makes doesn't.
        sql(state, :one, "ALTER DATABASE public SET 'ttl'='#{@ttl}'")
        {:noreply, %{state | ready: true}}

      # GreptimeDB says it's ready only by answering.
      _ ->
        Process.send_after(self(), :ready?, 500)
        {:noreply, state}
    end
  end

  # Each minute: the edge's minutes sent on, and how much memory and disk GreptimeDB takes, as metrics of its own
  # (`greptimedb.memory`, `greptimedb.disk`, in bytes), which are kept here with the rest.
  def handle_info(:minute, state) do
    Process.send_after(self(), :minute, @every)
    service = self()

    if state.ready do
      # Who it runs for is asked here, of this process: in the task it's of the task's.
      for who <- Enum.take(OneCore.Service.acts_for(), 1), do: Task.start(fn -> OneCore.Service.app(service, who, :edge) end)
      Task.start(fn -> measure(state.program, OneCore.Service.folder(service)) end)
    end

    {:noreply, state}
  end

  # What GreptimeDB says is in its own log, in `data_home/logs` of the service's folder: said here, a warning of a write would
  # be exported, and written to it again.
  def handle_info({port, {:data, _said}}, %{program: port} = state), do: {:noreply, state}

  def handle_info({port, {:exit_status, status}}, %{program: port} = state),
    do: {:stop, {:shutdown, "GreptimeDB stopped with #{status}"}, state}

  # The bucket and its keys, from the network's Vault, read as the app for whoever it runs for here.
  defp bucket do
    case Enum.take(OneCore.Service.acts_for(), 1) do
      [who] -> {:ok, OneCore.Service.app(self(), who, :bucket)}
      [] -> {:error, "greptimedb doesn't run for anyone on this server yet"}
    end
  rescue
    error -> {:error, Exception.message(error)}
  end

  defp start(state, bucket) do
    folder = OneCore.Service.folder(self())
    executable = program(folder)
    [http, grpc] = free_ports(2)
    data = Path.join(folder, "data_home")
    File.mkdir_p!(data)
    %URI{path: "/" <> name} = address = URI.parse(bucket["bucket"])

    # Its two users, with passwords made now, in a file only this machine's user reads.
    users = %{one: random(), reader: random()}
    File.write!(Path.join(folder, "users"), "one=#{users.one}\nreader:ro=#{users.reader}\n")
    File.chmod!(Path.join(folder, "users"), 0o600)

    config =
      @config
      |> String.replace("{{data}}", data)
      |> String.replace("{{http}}", "127.0.0.1:#{http}")
      |> String.replace("{{grpc}}", "127.0.0.1:#{grpc}")

    File.write!(Path.join(folder, "config.toml"), config)

    # The shell ends as GreptimeDB does, with its status, so this process stops too and is started again; what watches
    # its input writes nowhere, as the port stays open while anything holds its output. It stops GreptimeDB (SIGTERM,
    # which it shuts down cleanly on) once its input closes, as it does when this process ends.
    script = ~S{exec 3<&0; "$0" standalone start -c "$1" "$2" </dev/null & child=$!; (cat <&3; kill $child) >/dev/null 2>&1 & wait $child}

    # The bucket's keys are given in its environment, as GreptimeDB reads its config there too, never in a file.
    storage = %{
      "BUCKET" => name,
      "ENDPOINT" => URI.to_string(%{address | path: nil}),
      "ACCESS_KEY_ID" => bucket["access_key_id"],
      "SECRET_ACCESS_KEY" => bucket["secret_access_key"]
    }

    port =
      Port.open({:spawn_executable, System.find_executable("sh")}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        {:cd, folder},
        env: for({key, value} <- storage, do: {~c"GREPTIMEDB_STANDALONE__STORAGE__#{key}", String.to_charlist(value)}),
        args: [
          "-c",
          script,
          executable,
          Path.join(folder, "config.toml"),
          "--user-provider=static_user_provider:file:" <> Path.join(folder, "users")
        ]
      ])

    for name <- [:"greptimedb.memory", :"greptimedb.disk"],
        do: Histogram.create(name, %{unit: :By, advisory_params: %{explicit_bucket_boundaries: []}})

    send(self(), :ready?)
    %{state | program: port, http: http, users: users}
  end

  @impl GenServer
  def handle_call(:ports, _from, state), do: {:reply, if(state.ready, do: state), state}

  # GreptimeDB as the code before started it (its config, its users, where it keeps its data) isn't what this code
  # reads and writes, so it starts again in this code, as it does where its server starts on an older version and
  # takes the newer as it syncs (PTC, 2 Dec: every write and query failed on what version 4 had started).
  @impl GenServer
  def code_change(_old, _state, _extra), do: {:error, "GreptimeDB starts again in the new code"}

  @doc """
  Sends one OTLP export request, `otlp` in base64, of `signal` (`traces`, `metrics` or `logs`), to GreptimeDB, and
  says how it went: `ok`, `starting`, or what GreptimeDB answered. It raises nothing and logs nothing, since what it
  logged would be exported and sent here again.
  """
  def write(service, signal, otlp) when signal in ["traces", "metrics", "logs"] do
    headers = [{"content-type", "application/x-protobuf"} | @headers[signal]]

    with %{http: http, users: users} <- GenServer.call(service, :ports),
         {:ok, %{status: 200}} <-
           Req.post("http://127.0.0.1:#{http}/v1/otlp/v1/#{signal}",
             headers: headers,
             body: Base.decode64!(otlp),
             auth: {:basic, "one:#{users.one}"},
             retry: false
           ) do
      "ok"
    else
      nil -> "starting"
      {:ok, %{status: status, body: body}} -> "GreptimeDB answered #{status}: #{String.slice(inspect(body), 0, 500)}"
      {:error, error} -> Exception.message(error)
    end
  end

  @doc """
  Runs SQL as the read-only user, and gives each statement's columns and rows, and how long it took, as GreptimeDB's
  HTTP API says: all of it for one of the network's owners (`reader` nil), and for anyone else (`reader`, the apps
  they see, `apps`, and who they are, `me`) only what `GreptimeDB.Scope` lets them, besides `SHOW TABLES` and `DESC`.
  """
  def query(service, sql, nil), do: sql(ready!(service), :reader, sql)

  def query(service, sql, %{"apps" => apps, "me" => me}) do
    state = ready!(service)

    if Regex.match?(~r/\A\s*(show\s+tables|desc(ribe)?\s+(table\s+)?[\w."]+)\s*;?\s*\z/i, sql) do
      sql(state, :reader, sql)
    else
      %{"results" => [%{"rows" => columns}]} =
        sql(state, :reader, "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'")

      nonce = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
      scoped = GreptimeDB.Scope.query(sql, Enum.map(columns, &List.to_tuple/1), apps, me, nonce)

      # Only the first statement is planned; what followed it ran read-only, and isn't answered.
      case sql(state, :reader, "EXPLAIN VERBOSE " <> scoped) do
        %{"results" => [%{"rows" => steps}]} -> GreptimeDB.Scope.check!(steps, nonce)
        _ -> raise OneCore.Call.Refused, "One statement at a time: you read your telemetry with one SELECT"
      end

      sql(state, :reader, scoped)
    end
  end

  # GreptimeDB's resident memory, by `ps` of the program `sh` started, and its folder's size on disk, by `du`.
  defp measure(port, folder) do
    {:os_pid, shell} = Port.info(port, :os_pid)
    {child, 0} = System.cmd("pgrep", ["-P", "#{shell}", "greptime"])
    {rss, 0} = System.cmd("ps", ["-o", "rss=", "-p", String.trim(child)])
    {du, 0} = System.cmd("du", ["-sk", Path.join(folder, "data_home")])

    for {name, kib} <- [{:"greptimedb.memory", rss}, {:"greptimedb.disk", hd(String.split(du))}],
        do: Histogram.record(name, String.to_integer(String.trim(kib)) * 1024, %{})
  end

  defp ready!(service),
    do: GenServer.call(service, :ports) || raise(OneCore.Call.Refused, "GreptimeDB is still starting")

  defp sql(%{http: http, users: users}, user, sql) do
    response =
      Req.post!("http://127.0.0.1:#{http}/v1/sql",
        form: [sql: sql],
        auth: {:basic, "#{user}:#{users[user]}"},
        retry: false,
        receive_timeout: 60_000
      )

    case response.body do
      %{"output" => output, "execution_time_ms" => ms} ->
        %{"took_ms" => ms, "results" => Enum.map(output, &result/1)}

      %{"error" => error} ->
        raise OneCore.Call.Refused, error

      other ->
        raise "GreptimeDB answered #{response.status}: #{inspect(other)}"
    end
  end

  defp result(%{"records" => %{"schema" => %{"column_schemas" => columns}, "rows" => rows}}),
    do: %{"columns" => Enum.map(columns, & &1["name"]), "rows" => rows}

  defp result(%{"affectedrows" => rows}), do: %{"affected_rows" => rows}

  # GreptimeDB's program, downloaded and checked once, in the service's folder.
  defp program(folder) do
    {system, machine} = {uname("-s"), uname("-m")}
    target = @releases[{system, machine}] || raise "GreptimeDB has no release for #{system} on #{machine}"
    name = "greptime-#{target}-#{@version}"
    executable = Path.join([folder, name, "greptime"])

    if not File.exists?(executable) do
      url = "https://github.com/GreptimeTeam/greptimedb/releases/download/#{@version}/#{name}.tar.gz"
      %{status: 200, body: archive} = Req.get!(url, decode_body: false, receive_timeout: 600_000)
      got = Base.encode16(:crypto.hash(:sha256, archive), case: :lower)
      expected = release_sha256(name)
      if got != expected, do: raise("#{name}.tar.gz has SHA-256 #{got}, not #{expected}")
      :ok = :erl_tar.extract({:binary, archive}, [:compressed, {:cwd, String.to_charlist(folder)}])
    end

    executable
  end

  defp release_sha256(name) do
    url = "https://github.com/GreptimeTeam/greptimedb/releases/download/#{@version}/#{name}.sha256sum"
    %{status: 200, body: body} = Req.get!(url, decode_body: false)
    body |> String.split() |> hd()
  end

  defp random, do: Base.url_encode64(:crypto.strong_rand_bytes(24), padding: false)

  defp uname(flag), do: elem(System.cmd("uname", [flag]), 0) |> String.trim()

  # Ports nothing listens on now, which GreptimeDB then takes: two networks' servers on one machine each run their own.
  defp free_ports(count) do
    sockets = for _ <- 1..count, do: elem(:gen_tcp.listen(0, ip: {127, 0, 0, 1}), 1)
    ports = for socket <- sockets, do: elem(:inet.port(socket), 1)
    Enum.each(sockets, &:gen_tcp.close/1)
    ports
  end
end
