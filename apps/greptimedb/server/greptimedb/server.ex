defmodule GreptimeDB.Server do
  @moduledoc """
  GreptimeDB, standalone, on the one server elected to run it, the leader (`GreptimeDB.Leader`): the network's
  telemetry, which every server, client and the edge send their OTLP to, and agents read in SQL. The service runs on
  every network server that can run it (`lacks/0`), and starts GreptimeDB once it's elected (`elect/1`), or as it
  starts where it was the leader before (`GreptimeDB.Leader.resumed/3`). Its data is in a bucket of its own, with keys
  scoped to that bucket alone (`GreptimeDB.bucket/1`, from the server's environment), kept
  for 14 days (`ttl` of the database `public`). The service's folder holds its write-ahead log, its tables' metadata
  and its cache. Nothing of it is reached from outside the machine: it listens on 127.0.0.1 only, on ports chosen as it
  starts, and everything reaches it through this service's functions, as one of two users made as it starts: `one`,
  which writes, and `reader`, read-only, which every query runs as.

  What's in the bucket is only read as GreptimeDB's metadata says (its tables, their regions), which it keeps on the
  machine's disk, so each minute, and as its server says it's stopping, the leader saves its metadata to the app's
  artifact (`save/1`), with GreptimeDB's own `greptime cli meta snapshot save`,
  of a copy of it, as GreptimeDB holds the lock on its own. A server elected after it restores that first
  (`greptime cli meta snapshot restore`), in place of what's on its disk, which may be older, and of its write-ahead
  log, which the bucket's data is newer than. GreptimeDB flushes each table with new data to the bucket itself, a minute
  or two after it last did (`auto_flush_interval`, `checks/assumptions.exs`), where the leader flushed all 127 of them
  each minute, which took past its 60 s timeout at times and held up the renewal of its lease that its heartbeat waits
  on, so GreptimeDB was stopped (personal network, 4 Dec: 49 timeouts and 6 restarts in 6 h). What's lost with a
  leader that stops without saving is what was written since that flush, up to two minutes, as where its server
  stopped before that save was done: a save takes 2 to 5 s, which held up every stop of its server, and was cut off at
  5 s more often than not (2 Dec); and while none runs GreptimeDB, what's exported is dropped.

  Its program is GreptimeDB's own release, downloaded once into the service's folder and checked against the
  release's SHA-256. Its config (`@config`) caps its caches and buffers to fit a server with
  2 cores and 4 GB beside everything else. It outlives this process, so the runtime that takes over from this one at a
  release or restart takes it up as it runs (`running.json`), rather than starting it again, which takes 1 to 2 min to
  open its tables from the bucket, at each of the 70 or more releases a day (2-3 Dec, dig F); and it stops itself once
  no runtime has touched its heartbeat for a while (`GreptimeDB.Leader.heartbeat_timeout/0`).
  """
  use GenServer
  @behaviour OneCore.Service
  require Logger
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
  # How often the edge's minutes kept in the app's artifact are sent here, GreptimeDB's size measured, its lease renewed
  # and its metadata saved, in ms.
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
  auto_flush_interval = "1m"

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
        "It's on every network server that can run it, and runs GreptimeDB on one of them at a time."

  @impl OneCore.Service
  def lacks do
    {system, machine} = {uname("-s"), uname("-m")}
    if not Map.has_key?(@releases, {system, machine}), do: "GreptimeDB has no release for #{system} on #{machine}"
  end

  @impl GenServer
  def init(_) do
    # So its port and tasks ending are messages, and it hears its server say it's stopping, and saves GreptimeDB's
    # metadata then, while the server answers what it took (`OneCore.Application.prep_stop/1`).
    Process.flag(:trap_exit, true)
    :ets.new(__MODULE__, [:named_table, :protected, read_concurrency: true])
    Registry.register(OneCore.Waiting, :status, nil)
    send(self(), :resume)
    Process.send_after(self(), :minute, @every)
    Process.send_after(self(), :heartbeat, GreptimeDB.Leader.heartbeat_interval())
    # `tasks` is what's under way in tasks of their own, by kind, so this process answers meanwhile: `prepare`,
    # GreptimeDB's program downloaded and its metadata restored, `renew`, its lease, and `save`, its metadata.
    # `kept` is when its lease began, the `saved` of the last write naming it the leader that landed.
    {:ok,
     published(%{pid: nil, heartbeat: nil, http: nil, users: nil, ready: false, leader: false, kept: nil, tasks: %{}})}
  end

  # Whether it's the leader, and GreptimeDB's ports and users where it's ready, are kept in a table of its own each time
  # this process has handled something, where writes, queries and `running?/1` read them without asking it: what it does
  # in its callbacks (a bucket's round trip, an election's conditional write, a hook) took up to 10 s, and every
  # export and query waited on it, the export's hook cut off at 10 s (2-3 Dec, dig F).
  defp published(state) do
    :ets.insert(__MODULE__, {:state, state.leader, if(state.ready, do: Map.take(state, [:http, :users]))})
    state
  end

  defp noreply(state), do: {:noreply, published(state)}

  # What `published/1` last kept: `{leader, ports}`, or nothing where this service isn't running on this server.
  defp published do
    case :ets.lookup(__MODULE__, :state) do
      [{:state, leader, ports}] -> {leader, ports}
      [] -> {false, nil}
    end
  rescue
    ArgumentError -> {false, nil}
  end

  @doc "Has GreptimeDB run here, as the leader, where it doesn't already. Called each minute by the job `elect`."
  def elect(service), do: send(service, :elect)

  @doc "Whether GreptimeDB runs here, as the leader (`GreptimeDB.Leader`), or is starting to."
  def running?(_service), do: elem(published(), 0)

  @impl GenServer
  # A server with GreptimeDB's metadata on its disk, as after a restart, starts it again where it's still the leader,
  # from the snapshot where there is one, once the wait its election set is over.
  def handle_info(:resume, state) do
    with true <- File.dir?(metadata()),
         %{} = blob <- leader(context(), :resumed, [System.os_time(:millisecond)]) do
      waited(state, blob)
    else
      # GreptimeDB left running by the runtime before, where this server is no longer the leader.
      _ ->
        folder = OneCore.Service.folder(self())
        Task.start(fn -> stop_running(folder) end)
        noreply(state)
    end
  rescue
    error -> elect_failed(error, state)
  end

  # Elected: where another was the leader it waits for that one to find it lost (`GreptimeDB.Leader.waits/3`), and
  # then starts from the metadata that one last saved, where it's still the leader. The Cloudflare fallback is never
  # elected: it runs only while the network's own servers are off, and the lease it took then kept GreptimeDB from
  # the first of them back for 10 minutes (4 Dec), where the leader before it, still named, takes it up again at once.
  def handle_info(:elect, %{leader: false} = state) do
    with false <- OneCore.Service.fallback?(),
         {:ok, _bucket} <- bucket(),
         blob = leader(context(), :elect, [System.os_time(:millisecond)]),
         true <- blob["leader"] == OneCore.Service.server() do
      waited(state, blob)
    else
      _lacks -> noreply(state)
    end
  rescue
    error -> elect_failed(error, state)
  end

  def handle_info(:elect, state), do: noreply(state)

  def handle_info({:handover, snapshot}, state) do
    now = System.os_time(:millisecond)

    if leader(context(), :resume, [now]),
      do: started(%{state | kept: now}, snapshot),
      else: noreply(%{state | leader: false})
  rescue
    error -> elect_failed(error, state)
  end

  def handle_info(:ready?, state) do
    case Req.get("http://127.0.0.1:#{state.http}/health", retry: false, receive_timeout: 2000) do
      {:ok, %{status: 200}} ->
        # The database's TTL is each table's that doesn't say its own, as every table OTLP makes doesn't.
        sql(state, :one, "ALTER DATABASE public SET 'ttl'='#{@ttl}'")
        # Saved at once, so a server elected after it starts from what it has, not from nothing.
        noreply(run(:save, %{state | ready: true}))

      # GreptimeDB says it's ready only by answering.
      _ ->
        if not alive?(state.pid), do: send(self(), :gone)
        Process.send_after(self(), :ready?, 500)
        noreply(state)
    end
  end

  # Each minute: its lease renewed and metadata saved (`GreptimeDB.Leader.minute/2`), the edge's minutes sent on, and how much memory and disk
  # GreptimeDB takes, as metrics of its own (`greptimedb.memory`, `greptimedb.disk`, in bytes), which are kept here
  # with the rest. A leader that finds another elected stops GreptimeDB there and then.
  def handle_info(:minute, state) do
    Process.send_after(self(), :minute, @every)
    service = self()

    state = Enum.reduce(GreptimeDB.Leader.minute(Map.keys(state.tasks), state.ready), state, &run/2)

    if state.ready do
      # Who it runs for is asked here, of this process: in the task it's of the task's.
      for who <- Enum.take(OneCore.Service.acts_for(), 1),
          do: Task.start(fn -> OneCore.Service.app(service, who, :edge) end)

      Task.start(fn -> measure(state.pid, OneCore.Service.folder(service)) end)
    end

    noreply(state)
  end

  # GreptimeDB's heartbeat touched, where it runs here and this server's lease holds, so it runs on
  # (`GreptimeDB.Leader.beats?/2`).
  def handle_info(:heartbeat, state) do
    Process.send_after(self(), :heartbeat, GreptimeDB.Leader.heartbeat_interval())
    if state.pid, do: beat(state)
    if state.pid && not alive?(state.pid), do: send(self(), :gone)
    noreply(state)
  end

  # GreptimeDB stopped of itself: this process stops too, and is started again.
  def handle_info(:gone, %{pid: pid} = state) when pid != nil,
    do: {:stop, {:shutdown, "GreptimeDB stopped"}, published(%{state | ready: false})}

  def handle_info(:gone, state), do: noreply(state)

  # A task of its own ended, with what it gives.
  def handle_info({ref, given}, state) when is_reference(ref) do
    case Enum.find(state.tasks, fn {_kind, task} -> task == ref end) do
      {kind, _ref} ->
        Process.demonitor(ref, [:flush])
        noreply(finished(kind, given, %{state | tasks: Map.delete(state.tasks, kind)}))

      nil ->
        noreply(state)
    end
  end

  # A task that raised: what it was is left to the next election, or the next minute.
  def handle_info({:DOWN, ref, :process, _task, why}, state) do
    case Enum.find(state.tasks, fn {_kind, task} -> task == ref end) do
      {kind, _ref} ->
        Logger.warning("GreptimeDB's #{kind} failed: #{inspect(why)}")
        noreply(%{state | tasks: Map.delete(state.tasks, kind), leader: state.leader and kind != :prepare})

      nil ->
        noreply(state)
    end
  end

  # Its port, closed, and the tasks it starts, ended, as it traps exits.
  def handle_info({:EXIT, _from, _why}, state), do: noreply(state)

  # Its server says it's stopping: its metadata saved, as each minute, in a task, so whatever is done
  # of it by the time the server has stopped is.
  def handle_info(:status, state) do
    if OneCore.Release.status()["server_daemon_status"] == "stopping", do: noreply(run(:save, state)), else: noreply(state)
  end

  # The bucket and its keys, from the server's environment, by the app for whoever it runs for here. Where there are
  # none, the service says so (`services`), and it's elected again in a minute.
  defp bucket do
    case Enum.take(OneCore.Service.acts_for(), 1) do
      [who] ->
        bucket = OneCore.Service.app(self(), who, :bucket)
        OneCore.Service.lack(self(), nil)
        {:ok, bucket}

      [] ->
        {:error, "greptimedb doesn't run for anyone on this server yet"}
    end
  rescue
    error ->
      OneCore.Service.lack(self(), "GreptimeDB has no bucket: #{Exception.message(error)}")
      {:error, Exception.message(error)}
  end

  # What a task of this service needs of it, which it asks of its own process: whose service it is, and where.
  defp context do
    folder = OneCore.Service.folder(self())

    %{
      service: self(),
      who: hd(OneCore.Service.acts_for()),
      me: OneCore.Service.server(),
      folder: folder,
      data: Path.join(folder, "data_home")
    }
  end

  # The app's function `function` of `GreptimeDB.Leader`'s blob, with this server and `arguments`.
  defp leader(context, function, arguments),
    do: OneCore.Service.app(context.service, context.who, function, [context.me | arguments])

  # GreptimeDB started as the leader, from `snapshot` (base64) where it's given, or else from what's on its disk: its
  # program downloaded and its metadata restored in a task, which takes a while the first time on a machine, and then
  # its process.
  defp started(state, snapshot) do
    case bucket() do
      {:ok, bucket} ->
        %{folder: folder, data: data} = context = context()
        snapshot = snapshot && Base.decode64!(snapshot)

        # GreptimeDB as the runtime before left it running is taken up, snapshot or none: it's newer than any
        # snapshot, as one still running here means no other server has run it since (it stops itself within 50 s
        # of its runtime's end, and a server elected in this one's place waits 75 s, `heartbeat.exs`). Otherwise
        # what runs here is stopped first, as it holds the lock on its metadata.
        case running(folder) do
          running when is_map(running) ->
            noreply(adopted(%{state | leader: true}, running))

          _ ->
            %{ref: ref} =
              Task.async(fn ->
                stop_running(folder)
                executable = program(folder)
                File.mkdir_p!(data)
                if snapshot, do: restore(executable, data, snapshot)
                # Its lease renewed as it starts, as the download may have taken longer than it lasts.
                now = System.os_time(:millisecond)
                if leader(context, :resume, [now]), do: {bucket, executable, now}, else: "lost"
              end)

            noreply(%{state | leader: true, tasks: Map.put(state.tasks, :prepare, ref)})
        end

      {:error, _lacks} ->
        noreply(%{state | leader: false})
    end
  end

  # The leader named in `blob` starts GreptimeDB from its snapshot, once the wait its election set is over.
  defp waited(state, blob) do
    snapshot = if GreptimeDB.Leader.restore?(blob), do: blob["snapshot"]
    state = %{state | kept: blob["saved"]}

    case GreptimeDB.Leader.waits(blob, OneCore.Service.server(), System.os_time(:millisecond)) do
      0 ->
        started(state, snapshot)

      wait ->
        Process.send_after(self(), {:handover, snapshot}, wait)
        noreply(%{state | leader: true})
    end
  end

  # What it couldn't read or start, said, and left to the next election, in a minute.
  defp elect_failed(error, state) do
    Logger.warning("GreptimeDB didn't start: #{Exception.message(error)}")
    noreply(%{state | leader: false})
  end

  defp data_home, do: Path.join(OneCore.Service.folder(self()), "data_home")
  defp metadata, do: Path.join(data_home(), "metadata")

  defp start(state, bucket, executable) do
    folder = OneCore.Service.folder(self())
    [http, grpc] = free_ports(2)
    data = data_home()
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

    # The bucket's keys are given in its environment, as GreptimeDB reads its config there too, never in a file.
    storage = %{
      "BUCKET" => name,
      "ENDPOINT" => URI.to_string(%{address | path: nil}),
      "ACCESS_KEY_ID" => bucket["access_key_id"],
      "SECRET_ACCESS_KEY" => bucket["secret_access_key"]
    }

    # A heartbeat of this start's own, so one a runtime stopped before it said it ran (`running.json`) isn't kept up by
    # the next start's: any other's is removed, which stops what it kept up.
    heartbeat = Path.join(folder, "heartbeat-#{random()}")
    File.touch!(heartbeat)
    for stale <- Path.wildcard(Path.join(folder, "heartbeat-*")), stale != heartbeat, do: File.rm(stale)

    # In a session of its own, so nothing that stops this runtime stops it, and with a shell beside it that stops it
    # (SIGTERM, which it shuts down cleanly on) once its heartbeat is older than `heartbeat_timeout/0`, as where its
    # runtime was killed and no other took it up, or its lease lapsed, and kills it `kill_after/0` later where it still
    # runs. That shell looks at it every `heartbeat_checked/0`: a period, as no event says a file has gone untouched. It
    # says GreptimeDB's process ID, and ends.
    script = ~S"""
    "$0" standalone start -c "$1" "$2" </dev/null >/dev/null 2>&1 & child=$!
    (stopped=; while kill -0 $child 2>/dev/null; do
      sleep "$4"
      now=$(date +%s)
      if [ -n "$stopped" ]; then
        [ $(( now - stopped )) -ge "$6" ] && kill -KILL $child
      elif [ $(( now - $(stat -c %Y "$3" 2>/dev/null || echo 0) )) -gt "$5" ]; then
        kill $child; stopped=$now
      fi
    done) </dev/null >/dev/null 2>&1 &
    echo $child
    """

    [program | arguments] =
      own_unit() ++
        [
          "setsid",
          "-w",
          "sh",
          "-c",
          script,
          executable,
          Path.join(folder, "config.toml"),
          "--user-provider=static_user_provider:file:" <> Path.join(folder, "users"),
          heartbeat,
          "#{div(GreptimeDB.Leader.heartbeat_checked(), 1000)}",
          "#{div(GreptimeDB.Leader.heartbeat_timeout(), 1000)}",
          "#{div(GreptimeDB.Leader.kill_after(), 1000)}"
        ]

    {said, 0} =
      System.cmd(program, arguments,
        cd: folder,
        env: for({key, value} <- storage, do: {"GREPTIMEDB_STANDALONE__STORAGE__#{key}", value})
      )

    pid = String.to_integer(String.trim(said))

    # What the next runtime takes up, in a file only this machine's user reads, as it has the users' passwords.
    running = %{"pid" => pid, "heartbeat" => heartbeat, "http" => http, "users" => users, "config" => configured()}
    File.write!(Path.join(folder, "running.json"), JSON.encode!(running))
    File.chmod!(Path.join(folder, "running.json"), 0o600)

    adopted(state, JSON.decode!(JSON.encode!(running)))
  end

  # GreptimeDB as it runs, started here or by the runtime before: its heartbeat touched now, and asked when it's ready.
  defp adopted(state, running) do
    for name <- [:"greptimedb.memory", :"greptimedb.disk"],
        do: Histogram.create(name, %{unit: :By, advisory_params: %{explicit_bucket_boundaries: []}})

    send(self(), :ready?)
    users = %{one: running["users"]["one"], reader: running["users"]["reader"]}
    state = %{state | pid: running["pid"], heartbeat: running["heartbeat"], http: running["http"], users: users}
    beat(state)
    state
  end

  # Its heartbeat touched, where this server's lease holds (`GreptimeDB.Leader.beats?/2`).
  defp beat(state) do
    if GreptimeDB.Leader.beats?(state.kept, System.os_time(:millisecond)), do: File.touch!(state.heartbeat)
  end

  # GreptimeDB as this service last started it on this machine (`running.json`), where that process still runs this
  # version's program with this config, and nil otherwise. Whether it's that program is by its file, so a process ID
  # since taken by another program isn't taken for it.
  defp running(folder) do
    configured = configured()

    with {:ok, json} <- File.read(Path.join(folder, "running.json")),
         %{"pid" => pid, "config" => ^configured} = running <- JSON.decode!(json),
         {:ok, %{inode: inode, major_device: device}} <- File.stat("/proc/#{pid}/exe"),
         {:ok, %{inode: ^inode, major_device: ^device}} <- File.stat(Path.join([folder, release(), "greptime"])) do
      running
    else
      _ -> nil
    end
  end

  # GreptimeDB as this service last started it on this machine stopped, where it still runs: what holds the lock on its
  # metadata, or writes to the bucket where this server isn't the leader. It's waited for, and killed where it's still
  # shutting down after `GreptimeDB.Leader.kill_after/0`, as nothing bounds how long that takes.
  defp stop_running(folder) do
    if running = running(folder) do
      script =
        ~S(kill "$1" && timeout "$2" tail --pid="$1" -f /dev/null || { kill -KILL "$1"; tail --pid="$1" -f /dev/null; })

      System.cmd("sh", ["-c", script, "sh", "#{running["pid"]}", "#{div(GreptimeDB.Leader.kill_after(), 1000)}"])
    end

    File.rm(Path.join(folder, "running.json"))
  end

  # What GreptimeDB is started in, so it outlives this server's unit where systemd runs it (`INVOCATION_ID`, as systemd
  # sets for each unit it starts): a transient scope of systemd's own, as stopping a unit kills everything in its
  # control group (`KillMode=mixed`), which a `systemctl restart` of `one` does (`systemd-scope`, `checks/assumptions.exs`).
  # Elsewhere, as under a terminal, nothing kills its session, so it starts directly.
  defp own_unit do
    if System.get_env("INVOCATION_ID"),
      do: [
        "systemd-run",
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        "--description=GreptimeDB of #{OneCore.Service.server()}"
      ],
      else: []
  end

  defp alive?(pid), do: pid != nil and match?({:ok, _}, File.read_link("/proc/#{pid}/exe"))

  # Which config and program a GreptimeDB that runs was started with, so one this code doesn't start as it is isn't
  # taken up.
  defp configured, do: Base.encode16(:crypto.hash(:sha256, @config <> @version), case: :lower)

  # GreptimeDB's metadata in `data` as `snapshot` has it, in place of what's there, and with no write-ahead log: what
  # was in it before the bucket's data was flushed by another server is older than that data.
  defp restore(executable, data, snapshot) do
    for dir <- ["metadata", "wal"], do: File.rm_rf!(Path.join(data, dir))
    File.write!(Path.join(data, "snapshot.metadata.fb"), snapshot)

    snapshot!(executable, data, [
      "restore",
      "--store-addrs",
      "raftengine://" <> Path.join(data, "metadata"),
      "--file-path",
      "snapshot.metadata.fb"
    ])
  end

  # `kind` run in a task of its own, where it's the leader and none of that kind runs: `renew` (`renew/1`), or `save`
  # (`save/1`), where GreptimeDB is ready.
  defp run(kind, %{leader: leader, tasks: tasks} = state) when not leader or is_map_key(tasks, kind), do: state
  defp run(:save, %{ready: false} = state), do: state

  defp run(kind, state) do
    context = context()
    task = if kind == :renew, do: fn -> renew(context) end, else: fn -> save(context) end
    %{ref: ref} = Task.async(task)
    %{state | tasks: Map.put(state.tasks, kind, ref)}
  end

  # What a task gave: GreptimeDB's program downloaded and its metadata restored, and this server still the leader, so it
  # starts; its lease renewed, as of when; its metadata saved, as of when, which renewed its lease too; or lost, where
  # GreptimeDB stops there and then, as another is elected. `nil`: what failed was said, and is tried again in a minute.
  defp finished(:prepare, {bucket, executable, kept}, state), do: start(%{state | kept: kept}, bucket, executable)
  defp finished(_kind, "lost", state), do: lost(state)
  defp finished(_kind, kept, state) when is_integer(kept), do: %{state | kept: kept}
  defp finished(_kind, nil, state), do: state

  defp lost(%{pid: nil} = state), do: %{state | leader: false}

  defp lost(state) do
    folder = OneCore.Service.folder(self())
    Task.start(fn -> stop_running(folder) end)
    %{state | pid: nil, heartbeat: nil, http: nil, users: nil, ready: false, leader: false}
  end

  # Its lease renewed, where this server is still the leader: when, or `lost`. On its own, as a slow save mustn't hold up
  # the renewal its heartbeat waits on (`GreptimeDB.Leader.minute/2`).
  defp renew(context) do
    now = System.os_time(:millisecond)
    if leader(context, :resume, [now]), do: now, else: "lost"
  rescue
    error ->
      Logger.warning("GreptimeDB's lease wasn't renewed: #{Exception.message(error)}")
      nil
  end

  # GreptimeDB's metadata saved to the app's artifact, where this server is still the leader: when, which renewed its
  # lease too, or `lost`.
  defp save(context) do
    # A copy of it, as GreptimeDB holds the lock on it: what it last wrote is the end of the copy's log, which the
    # snapshot tool reads up to.
    data = context.data
    copy = Path.join(data, "metadata_copy")
    File.rm_rf!(copy)
    File.cp_r!(Path.join(data, "metadata"), copy)
    File.rm!(Path.join(copy, "LOCK"))
    File.rm_rf!(Path.join(data, "snapshot.metadata.fb"))
    executable = program(context.folder)
    snapshot!(executable, data, ["save", "--store-addrs", "raftengine://" <> copy, "--file-path", "snapshot"])
    snapshot = File.read!(Path.join(data, "snapshot.metadata.fb"))
    now = System.os_time(:millisecond)

    case leader(context, :save, [Base.encode64(snapshot), now]) do
      "kept" -> now
      "lost" -> "lost"
    end
  rescue
    error ->
      Logger.warning("GreptimeDB's metadata wasn't saved: #{Exception.message(error)}")
      nil
  end

  # GreptimeDB's own `greptime cli meta snapshot`, of its metadata (raft-engine, as standalone keeps it), its file
  # in `data`, as the tool takes a file's path from where it runs.
  defp snapshot!(executable, data, arguments) do
    args = ["cli", "meta", "snapshot" | arguments] ++ ["--backend", "raft-engine-store"]

    case System.cmd(executable, args, cd: data, stderr_to_stdout: true) do
      {_said, 0} ->
        :ok

      {said, status} ->
        raise "greptime cli meta snapshot #{hd(arguments)} stopped with #{status}: #{String.slice(said, -500, 500)}"
    end
  end

  # This process as the code before kept it isn't what this code reads and writes, so it starts again in this code, as
  # it does where its server starts on an older version and takes the newer as it syncs (PTC, 2 Dec: every write and
  # query failed on what version 4 had started), taking GreptimeDB up where it runs with this code's config
  # (`running/1`), and otherwise starting it again.
  @impl GenServer
  def code_change(_old, _state, _extra), do: {:error, "GreptimeDB starts again in the new code"}

  @doc """
  Sends one OTLP export request, `otlp` in base64, of `signal` (`traces`, `metrics` or `logs`), to GreptimeDB, and
  says how it went: `ok`, `starting`, or what GreptimeDB answered. It raises nothing and logs nothing, since what it
  logged would be exported and sent here again.
  """
  def write(service, signal, otlp) when signal in ["traces", "metrics", "logs"] do
    headers = [{"content-type", "application/x-protobuf"} | @headers[signal]]

    with %{http: http, users: users} <- ports(service),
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
        sql(
          state,
          :reader,
          "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'"
        )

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

  # GreptimeDB's resident memory, by `ps`, and its folder's size on disk, by `du`; nothing where it has just stopped,
  # as `ps` exits 1 for a process that's gone, which `:heartbeat` finds next.
  defp measure(pid, folder) do
    with {rss, 0} <- System.cmd("ps", ["-o", "rss=", "-p", "#{pid}"]),
         {du, 0} <- System.cmd("du", ["-sk", Path.join(folder, "data_home")]) do
      for {name, kib} <- [{:"greptimedb.memory", rss}, {:"greptimedb.disk", hd(String.split(du))}],
          do: Histogram.record(name, String.to_integer(String.trim(kib)) * 1024, %{})
    end
  end

  defp ready!(service),
    do: ports(service) || raise(OneCore.Call.Refused, "GreptimeDB is still starting")

  # GreptimeDB's ports and users, where it's ready here (`published/1`).
  defp ports(_service), do: elem(published(), 1)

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
    name = release()
    executable = Path.join([folder, name, "greptime"])

    if not File.exists?(executable) do
      # Written to a file as it arrives, not held in memory: it's 180 MB, beside a server in 4 GB (the fallback's).
      url = "https://github.com/GreptimeTeam/greptimedb/releases/download/#{@version}/#{name}.tar.gz"
      archive = Path.join(folder, "#{name}.tar.gz")
      %{status: 200} = Req.get!(url, decode_body: false, receive_timeout: 600_000, into: File.stream!(archive))
      hash = archive |> File.stream!(1_048_576) |> Enum.reduce(:crypto.hash_init(:sha256), &:crypto.hash_update(&2, &1))
      got = Base.encode16(:crypto.hash_final(hash), case: :lower)
      expected = release_sha256(name)
      if got != expected, do: raise("#{name}.tar.gz has SHA-256 #{got}, not #{expected}")
      :ok = :erl_tar.extract(String.to_charlist(archive), [:compressed, {:cwd, String.to_charlist(folder)}])
      File.rm!(archive)
    end

    executable
  end

  # The name of GreptimeDB's release for this machine, which its folder is called.
  defp release do
    {system, machine} = {uname("-s"), uname("-m")}
    target = @releases[{system, machine}] || raise "GreptimeDB has no release for #{system} on #{machine}"
    "greptime-#{target}-#{@version}"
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
