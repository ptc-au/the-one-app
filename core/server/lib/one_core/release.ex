defmodule OneCore.Release do
  @moduledoc """
  A server installed on a machine, as the program that keeps it running starts it (`one serve run`, in
  `clients/cli/src/serving.rs`): `bin/one_core eval 'OneCore.Release.serve()'`. It says on its output when it's
  running, when it's asked to update and when it can reach the network again, and that program does the rest: it
  takes the latest build and `one`, which this server reads for it (`latest`), starts them to verify them, and goes
  back to the pair before if they don't start and answer by their key, which only this server is asked (MCP's
  `ping`, `OneCore.Mcp`). Whether a build is good is about this server alone, as a readiness check is: no other
  server, and none of the apps they run, is asked, so every server can take a build at once.

  What each says to the other is a line of JSON, one of the messages the `client` crate defines
  (`core/client/src/serve.rs`), which this reads and writes through its NIF (`OneCore.Iroh.told/1` and `said/1`).
  That program says what this server is (`status/0`) as it starts it, in `ONE_SERVER_STATUS`, and as that changes, a
  line on its input each time:

  - `server_membership`: whether this device is one of its network's servers: `joining` while `one serve on` makes
    it one, until it answers by its key, `active`, and `leaving` while `one serve off` drains it.
  - `server_daemon_status`: `starting` until it answers by its key, `running`, and `stopping`. Stopped is what the
    network's edge says of one that's gone.
  - `server_update_status`: `up_to_date`, `downloading` the latest build and `one` while this one answers on and
    checking that the build starts, `checked`, and `verifying` them once it's told to go, which starts them in this
    one's place, kept once the build says it's running at the edge; and otherwise the pair before is started again,
    saying why in `went_back`.

  Told to go, the program starts the new build on standby beside this one (`standby?/0`), which loads what it runs
  while this one answers on, then stops this one, and has the new one take over (`take_over/0`).

  Its network's updater (`core/edge/updater/updater.ts`) says, through the relay, what each server is to do: prepare
  the latest build, or go (`instructed/1`). This says it to that program, which does it.

  It's ready once it's active and running (`OneCore.Server.up?/0`), which it says at the network's edge
  (`OneCore.Servers.report/0`), so only a ready server is sent calls, and only a ready one takes on what others then
  go to it for. A server nothing keeps running, as a network being built runs one, is active and running once its
  apps have started.
  """
  require Logger
  alias OneCore.{Builds, Iroh, Server, Servers}

  @doc """
  Starts the server, and runs until it's stopped: until its input closes, as the program that started it
  stops it, or as a system stops a program, with SIGTERM. Either way it takes nothing new and answers what it took
  already (`OneCore.Application`). Until then, each line on its input says what changed of it.

  It's started permanent, as OTP's releases start theirs: if it stops, as its supervisor does once its children fail
  more often than it restarts them, the runtime stops with it, so the system starts the server again, rather than
  keeping a runtime with nothing in it that the network sees as gone.
  """
  def serve do
    listen()

    case Application.ensure_all_started(:one_core, :permanent) do
      {:ok, _started} ->
        Process.sleep(:infinity)

      {:error, {:one_core, {{:not_joined, key}, _start}}} ->
        IO.puts(:stderr, "This server, #{key}, isn't on the list of whoever it's for: `one serve on` puts it there.")
        System.halt(1)

      {:error, why} ->
        IO.puts(:stderr, "The server didn't start: #{inspect(why)}")
        System.halt(1)
    end
  end

  @doc """
  Reads what the program keeping this server running tells it, from before anything else starts, as that program tells
  it what its start reads (`OneCore.Bucket.Prefetch`): a release's `serve/0`, and `mix network` run by `one serve run`,
  as `tooling/network` runs it. From then on the server says what that program waits for (`served?/0`).
  """
  def listen do
    :persistent_term.put({__MODULE__, :served}, true)
    OneCore.Bucket.Prefetch.start()
    spawn_link(&read/0)
  end

  @doc """
  Whether a program keeps this server running (`listen/0`), which it says it's running to, and that the edge took
  what it is (`reported/1`): `one serve run`, whether it runs a release or this checkout's code. Only one installed from
  a release (`installed`) takes builds.
  """
  def served?, do: :persistent_term.get({__MODULE__, :served}, false)

  @doc """
  Reads what the program that started it tells it, a line at a time, until its input closes, and then stops the
  server: what changed of it (`told/1`), and to say the latest builds.
  """
  def read do
    case IO.read(:line) do
      line when is_binary(line) ->
        case told_in(line) do
          {:ok, %{"latest" => target}} ->
            latest(target)

          {:ok, %{"prefetched" => prefetched}} ->
            OneCore.Bucket.Prefetch.told(prefetched)

          {:ok, %{"switch" => %{"build" => build, "root" => root}}} ->
            switch(build, root)

          {:ok, %{"take_over" => true}} ->
            :persistent_term.put({__MODULE__, :standby}, false)

            Registry.dispatch(OneCore.Waiting, :take_over, fn waiting ->
              for {process, _} <- waiting, do: send(process, :take_over)
            end)

          {:ok, %{"relay_registered" => true}} ->
            Server.network_changed()

          {:ok, %{"relay_devices" => runs}} ->
            :persistent_term.put({__MODULE__, :relay_devices}, Enum.map(runs, &List.to_tuple/1))

          {:ok, said} ->
            told(said)

          {:error, why} ->
            OneCore.Bucket.Prefetch.unread()
            Logger.warning("The program keeping this server running said what it doesn't read (#{why}): #{line}")
        end

        read()

      # Once the server has stopped, the runtime ends at once: the applications it started with took 3.6 s more to
      # stop (2 Dec, a release's take-over waiting on them), and what they'd still send of its telemetry didn't arrive.
      # What its ports still have to write is given a second: a halt that flushes waits for every port's program to
      # take it, and one that didn't held the runtime 3 s or more past its stop in a quarter of hand-overs, and
      # until `one serve run` killed it 20 s on in a few, nobody answering by the server's key meanwhile (2-3 Dec).
      _closed ->
        Application.stop(:one_core)
        :erlang.halt(0, flush_timeout: 1_000)
    end
  end

  # Says the latest builds for the kind of machine `target`, as the program keeping this server running asks before it
  # takes them: read from the core's release by this server as it is now, so that taking a build asks no other server,
  # and so none of their apps, which may be restarting in the same release.
  defp latest(target) do
    say(%{"latest" => %{"builds" => Builds.download(target, :now)}})
  rescue
    error -> say(%{"no_latest" => %{"why" => Exception.message(error)}})
  end

  # Says `message`, the terms of one of the `client` crate's `Said` as JSON has them, to the program keeping this
  # server running, or to the program checking this build: a line of JSON.
  @doc """
  Says this server is running, to the program keeping it running, which then says so at the edge, where it's ready:
  once its apps have started, so it answers calls (`OneCore.Application`). Said as its runtime started, the network's
  update had the next server restart while this one's apps were still starting (PTC, 30 Nov, 01:54).
  """
  def running, do: say(%{"running" => %{"key" => Server.key(), "switches" => true}})

  @doc """
  Takes `build`, put together in the folder `root`, in place of the build it runs, as the program keeping it running
  tells it to where `build`'s code is this one's, so nothing is loaded and nothing stops: only the UI library, the
  network's edge and the core's apps may differ between them, as in a release of those alone. From then on it's
  `build`: it says so at the network's edge, which the program waits for (`reported/1`), serves `build`'s UI library
  and deploys its edge, and takes the network's core apps to it and builds again what was built against another UI
  library, as a server does as it starts on a build (`OneCore.Apps.Lifecycle.take_builds/0`). What else it read of
  its build as it started, which `build` has the same, it goes on reading from the folder it started from, which the
  program keeps while it runs.
  """
  def switch(build, root) do
    Application.put_env(:one_core, :build, build)
    Application.put_env(:one_core, :root, root)
    Application.put_env(:one_core, :ui, Path.join(root, "ui"))
    Servers.report()

    Registry.dispatch(OneCore.Waiting, :switched, fn waiting ->
      for {process, _} <- waiting, do: send(process, :switched)
    end)
  end

  @doc """
  Whether this server was started on standby, beside the build it takes over from, which still answers by this
  server's key and holds its leases (`one serve run`'s `go`), and hasn't taken over yet: until then it only loads what
  it runs, and says nothing at the network's edge or in `builds`, which are that build's. It's OTP's takeover, a
  distributed application started on one node while another still runs it, with one VM per build.
  """
  def standby?,
    do: :persistent_term.get({__MODULE__, :standby}, Application.get_env(:one_core, :standby, false))

  @doc """
  Says this server, started on standby, has loaded what it runs, and returns once it's told to take over, as the
  build beside it has stopped: from then on it's this server, and starts the rest of itself (`OneCore.Application`).
  """
  def take_over do
    Registry.register(OneCore.Waiting, :take_over, nil)
    say("standby")
    if standby?(), do: receive(do: (:take_over -> :ok))
    Registry.unregister(OneCore.Waiting, :take_over)
    :ok
  end

  @doc """
  Whether the program keeping this server running runs the network's relay for it, where the edge names it to
  (`OneCore.Tunnel`): it says so as it starts it (`ONE_RELAYS`).
  """
  def relays?, do: System.get_env("ONE_RELAYS") == "1"

  @doc "Has the program keeping this server running run the network's relay, as `run` says, or stop it, `nil`."
  def relay(run), do: say(%{"relay" => run})

  @doc """
  The runs of clients connected to the network's relay the program keeping this server running runs, as it last told
  it, each `{device, run, tools}`.
  """
  def relay_devices, do: :persistent_term.get({__MODULE__, :relay_devices}, [])

  @doc "Says this server is waiting to start, for `why`, so the program keeping it running waits on it."
  def waiting(why), do: say(%{"waiting" => %{"why" => why}})

  defp say(message) do
    {:ok, line} = Iroh.said(JSON.encode!(message))
    IO.puts(line)
  end

  # What a server is as it starts, where nothing says otherwise: one nothing keeps running, as a network being built
  # runs one. The program keeping an installed one says all of it, in `ONE_SERVER_STATUS`.
  @status %{
    "server_membership" => "active",
    "server_daemon_status" => "starting",
    "server_update_status" => "up_to_date",
    "server_update_stage" => nil,
    "next_build" => nil,
    "program_name" => nil,
    "program" => nil,
    "next_program" => nil,
    "went_back" => nil,
    "deploys_edge" => false,
    "edge_went_back" => nil,
    "edge_deployed" => nil
  }

  # What a line the program keeping it running said is, a `Told`.
  defp told_in(line) do
    with {:ok, json} <- Iroh.told(line), do: {:ok, JSON.decode!(json)}
  end

  @doc """
  What this server is, as the program keeping it running last said: `server_membership`, `server_daemon_status`,
  `server_update_status`, with its `server_update_stage` while it's verifying, and `went_back`, why the last update
  didn't take, until one does.
  """
  def status do
    # As it was started, until the program says more.
    Map.merge(@status, :persistent_term.get({__MODULE__, :status}, nil) || Application.get_env(:one_core, :status, %{}))
  end

  @doc """
  Keeps what changed of this server, `said`, as the program keeping it running says it, or as it stops. It's said in
  `builds` and at the network's edge, even where the edge or the bucket can't be reached just now, and whoever waits
  for it (`await/1`) is told, as `OneCore.Apps` is, which tells the clients watching.
  """
  def told(said) do
    was = status()
    now = Map.merge(was, Map.take(said, Map.keys(@status)))

    if now != was do
      # Not the application's environment, which can't be changed while the server stops, when it says so.
      :persistent_term.put({__MODULE__, :status}, now)
      if now["server_update_status"] != was["server_update_status"], do: :persistent_term.erase({__MODULE__, :asked})
      # The edge first: the network's updater waits on it. One on standby says nothing there, as what's said there of
      # this server's key is the build's it takes over from, until it does. Nor does it say anything before it has a
      # key, as the load it reads as it starts is told: a server says what it is as it starts (`OneCore.Server`).
      unless standby?() do
        Servers.report()
        with key when key != nil <- Server.key(), do: Builds.say(key)
      end

      Registry.dispatch(OneCore.Waiting, :status, fn waiting ->
        for {process, _} <- waiting, do: send(process, :status)
      end)
    end
  rescue
    error -> Logger.warning("Couldn't say what changed of this server: #{Exception.message(error)}")
  end

  @doc "Returns once `test` holds of this server's `status/0`, which only what it's told changes."
  def await(test) do
    Registry.register(OneCore.Waiting, :status, nil)
    awaiting(test, :infinity)
  after
    Registry.unregister(OneCore.Waiting, :status)
  end

  defp awaiting(test, within) do
    if test.(status()), do: :ok, else: receive(do: (:status -> awaiting(test, within)), after: (within -> :late))
  end

  @doc """
  Says to the program keeping this server running that the network's edge took what it said it is
  (`OneCore.Servers.say/0`), as `build`: what it waits for to keep a build it started or loaded.
  """
  def reported(build) do
    if served?(), do: say(%{"reported" => %{"build" => build}})
    :ok
  end

  @doc """
  What the network's updater last said of the network's update (`core/edge/updater/updater.ts`), as every server is
  told: its `network_update_status`, the `build` it takes the network to, how many of its servers are `done` `of`
  those taking part, and what it waits for or why it's held; `nil` until it has said.
  """
  def network, do: :persistent_term.get({__MODULE__, :network}, nil)

  @doc """
  What the network's updater says, `update`, as the relay tells every server: kept for whoever asks (`network/0`), told
  to the clients watching this server (`notifications/one/update`), and what this server is to do of it said to the
  program keeping it running: to prepare the latest pair, its build and
  `one`, where it isn't on it or preparing it, and to go where it has checked the pair the network takes. `deploys_edge` says whether an app here deploys the network's edge (the hook `edge`), which is said at
  the edge with the rest; `:deploy_edge` is given where this server is to deploy its build's edge, once for each time
  the edge asks, and `:ok` otherwise.
  """
  def instructed(update, deploys_edge) do
    told(%{"deploys_edge" => deploys_edge})

    if update != network() do
      :persistent_term.put({__MODULE__, :network}, update)
      # The apps watching this server hear it too, as each takes a newer build of itself, or of its page, by itself.
      Server.tell("update", update)

      Registry.dispatch(OneCore.Waiting, :network, fn waiting ->
        for {process, _} <- waiting, do: send(process, :network)
      end)
    end

    act(update)

    # Once for each time the edge asks, which it does until it hears how that went or gives up at its deadline: so
    # what it says again meanwhile isn't asked twice, and an ask whose deploy never started or never ended still
    # leaves the next ask to deploy (PTC, 2 Dec: one that never said held off every ask after it until a restart).
    # Checked and kept as one step, as several are told at once: those held while it starts (`answer/3` in
    # `OneCore.Application`) are let go together, and two deploys in one folder each failed (PTC, 25 Nov).
    asked = update["servers"][Server.key()] == "deploy_edge"

    first =
      :global.trans({{__MODULE__, :edge}, self()}, fn ->
        was = :persistent_term.get({__MODULE__, :edge}, false)
        if was != asked, do: :persistent_term.put({__MODULE__, :edge}, asked)
        asked and not was
      end, [node()])

    if first, do: :deploy_edge, else: :ok
  end

  # What of what this server is `decide/5` reads.
  @decides_by ~w(server_update_status program next_build next_program)

  # What this server is to do of the network's update, `update`, said to the program keeping it running (`decide/5`).
  defp act(update) do
    status = status()
    target = target(update, status)
    told = Application.get_env(:one_core, :installed, false) && update["servers"][Server.key()]
    {decides_by, running, asked} = {Map.take(status, @decides_by), Builds.build(), :persistent_term.get({__MODULE__, :asked}, nil)}

    case said_decision({told, target, decides_by, running, asked}, decide(told, target, decides_by, running, asked)) do
      {:prepare, from} ->
        # Only once the core's list of builds for its kind of machine, read as it is now, has a pair it isn't on or
        # checked, and looked at again a minute on, with the list read no sooner: each kind's list is published apart,
        # the Mac's last, and one told to prepare before its list had the network's build found nothing newer and was
        # told again, every 2 s for as long as the list was behind (25 Nov, 17 minutes on PTC's Mac, each change of it
        # said to every server and client, each of which read the bucket again).
        cond do
          :persistent_term.get({__MODULE__, :looking}, false) ->
            :ok

          listed?(status, from) ->
            :persistent_term.put({__MODULE__, :asked}, target)
            say("prepare")

          true ->
            look_again()
        end

      :go ->
        say("go")

      :nothing ->
        :ok
    end
  end

  @doc """
  What a server does as the network's update tells it `told` (`instructed/2`), with no I/O: given the pair it's taken
  to, `target` (`target/2`), what it is (`status/0`), the build it runs, `running`, and the pair it said `prepare` for
  already, `asked`. `{:prepare, from}`: say `prepare`, where the core's list has a pair other than `from` (`listed?/2`);
  `:go` on the pair it checked; or `:nothing`. What it guarantees the updater, which
  `core/edge/checks/update.ts` relies on, is checked in `core/server/checks/release.exs`.
  """
  def decide(told, target, status, running, asked) do
    at = status["server_update_status"]
    next = %{"build" => status["next_build"], "program" => status["next_program"]}
    checked = at == "checked" and on?(target, next)
    on = Map.put(status, "build", running)

    # One that checked a pair older than the network's is asked again, as the list it read was older than the edge's;
    # one that checked a newer pair isn't, as it would check the same again, over and over (20 Nov, once a second for
    # an hour), and waits for the edge to read the newer list, as it does when a release says it has published, and every
    # five minutes.
    from =
      cond do
        at == "up_to_date" and not on?(target, on) -> on
        at == "checked" and not checked and older?(next, target) -> next
        true -> nil
      end

    # Said once until the program says it began, though the updater says it again to every server as each moves on.
    case told do
      "prepare" when from != nil and asked != target -> {:prepare, from}
      "go" when checked -> :go
      _ -> :nothing
    end
  end

  # Says what `decide/5` was given and decided, as the event `server update decide` of a span `server update`, where
  # any of it changed since this server last said it, as every server is told every change of anyone's update: so
  # `core/server/checks/release.exs trace-validation` runs it again, with the same assumptions. It's builds and statuses, no one's
  # data.
  defp said_decision(given, decided) do
    if :persistent_term.get({__MODULE__, :decided}, nil) != {given, decided} do
      :persistent_term.put({__MODULE__, :decided}, {given, decided})
      {told, {build, program}, status, running, asked} = given

      attributes = %{
        "one.update.told" => JSON.encode!(told),
        "one.update.target" => JSON.encode!([build, program]),
        "one.update.status" => JSON.encode!(status),
        "one.update.running" => JSON.encode!(running),
        "one.update.asked" => JSON.encode!(with({b, p} <- asked, do: [b, p])),
        "one.update.decided" => JSON.encode!(with({:prepare, from} <- decided, do: ["prepare", from]))
      }

      # OpenTelemetry's own functions, not its `Tracer` macros, so `release.exs` loads this module with no OpenTelemetry.
      :otel_tracer.with_span(:opentelemetry.get_application_tracer(__MODULE__), "server update", %{}, fn span ->
        :otel_span.add_event(span, "server update decide", attributes)
      end)
    end

    decided
  end

  # Looks at the network's update again a minute on: until then the updater's other changes read nothing of GitHub.
  defp look_again do
    :persistent_term.put({__MODULE__, :looking}, true)

    Task.start(fn ->
      Process.sleep(60_000)
      :persistent_term.put({__MODULE__, :looking}, false)
      if update = network(), do: act(update)
    end)
  end

  @doc """
  The network's edge as this server's build has it, which `bun core/edge/edge.js build` made and `server-code`
  carries: the folder `deploy.js` deploys it from, or `nil` for a server with none, as one run from source.
  """
  def edge do
    with root when is_binary(root) <- Application.get_env(:one_core, :root),
         folder = Path.join(root, "edge"),
         true <- File.exists?(Path.join(folder, "deploy.js")),
         do: folder,
         else: (_ -> nil)
  end

  @doc """
  Says how deploying the edge of `build` went (the hook `edge`), once it has ended: `:ok`; `{:setup, why}`, where it
  can't as the network isn't set up for it, as with no token; or `{:error, why}`, where the deploy went back. The
  network's update says which once, never holds its servers for it, and starts no other deploy until it's said
  (`edge_deployed`) or its time is up (`core/edge/updater/rules.ts`).
  """
  def edge_deployed(build, result) do
    went =
      case result do
        :ok -> nil
        {:setup, why} -> %{"build" => build, "why" => why, "setup" => true}
        {:error, why} -> %{"build" => build, "why" => why}
      end

    told(%{"edge_went_back" => went, "edge_deployed" => build})
    :ok
  end

  @doc """
  The pair the network's update, `update`, takes a server to, as the server says what it is (`status/0`, which says
  the `program_name` of the `one` running it): `{build, program}`, the latest server build and the latest of that
  `one`, as the updater says what servers take of each name (`serving`, not `latest`, the newest build, which a `one`
  that changed nothing a server runs moves alone), and `program` `nil`, any `one`, where it doesn't say, as one
  deployed before it did.
  """
  def target(update, server) do
    serving = update["serving"] || %{}
    {serving["server-code"] || update["build"], serving[server["program_name"]]}
  end

  # Whether the core's list of builds for the kind of machine `status` names, as it is now
  # (`Builds.download/2`), has a pair other than `from`'s, its `build` and `program`: what the program keeping it
  # running would take if told to prepare (`latest_pair` in `clients/cli/src/serving/record.rs`).
  defp listed?(status, from) do
    with [program, target] <- String.split(status["program_name"] || "", "/", parts: 2) do
      list = Builds.download(target, :now)
      code = list["server-runtime"] && list["server-code"]["build"]
      {code || from["build"], list[program]["build"] || from["program"]} != {from["build"], from["program"]}
    else
      _ -> false
    end
  rescue
    error ->
      Logger.warning("Couldn't read the core's list of builds: #{Exception.message(error)}")
      false
  end

  # Whether the pair `next` a server checked is older than `target` in its build or its `one`.
  defp older?(next, {build, program}),
    do:
      Builds.count(next["build"]) < Builds.count(build) or
        (program != nil and Builds.count(next["program"]) < Builds.count(program))

  @doc """
  Whether a server on the pair `server`, its `build` and `program`, is on `target`, any `one` where either doesn't say,
  and any `one` as new as the target's or newer: the target is the `one` that first ran a server as it's run now
  (`OneCore.Builds`), and one taken since with a server build runs it the same.
  """
  def on?({build, program}, server),
    do: server["build"] == build and (program == nil or server["program"] == nil or Builds.count(server["program"]) >= Builds.count(program))

  # How long Update Now waits for the network's update to finish, in milliseconds: a restart is seconds, and each server
  # restarts in turn.
  @update_now 600_000

  @doc """
  Update Now: tells the network's updater to take every server to the latest build now, those that went back from it too, and gives
  what it says once it's up to date, as every server is told (`instructed/1`), or after
  `@update_now`, as it is then.
  """
  def update_now do
    Registry.register(OneCore.Waiting, :network, nil)

    with {:ok, update} when update != nil <- Servers.network(%{now: true}) do
      await_network(update, System.monotonic_time(:millisecond) + @update_now)
    else
      {:ok, nil} -> raise "This server has no edge address, so there's no network update to ask for."
      {:error, why} -> raise "The network's updater wasn't told: #{why}"
    end
  after
    Registry.unregister(OneCore.Waiting, :network)
  end

  defp await_network(update, until) do
    left = until - System.monotonic_time(:millisecond)

    if update["network_update_status"] == "up_to_date" or left <= 0 do
      update
    else
      receive do
        :network -> await_network(network(), until)
      after
        left -> network()
      end
    end
  end

  @doc """
  The network's update, `update`, as a person reads it, in Software Update's words: "Up to date · 0.20.1",
  "Updating… 2 of 4", and after either, each server that went back and why: "surface didn't
  update: why".
  """
  def software_update(nil), do: "This network's edge has no updater yet."

  def software_update(update) do
    version = (update["build"] || "") |> String.split("+") |> hd()

    now =
      case update["network_update_status"] do
        "up_to_date" -> "Up to date · #{version}"
        _ -> "Updating… #{update["done"]} of #{update["of"]}"
      end

    edge =
      case update["edge_update"] do
        %{"status" => "needs_setup", "why" => why} -> ["The network's address needs setting up to update itself: #{why}"]
        %{"status" => "failed", "why" => why} -> ["The network's address didn't update: #{why}"]
        _ -> []
      end

    Enum.join(
      [now | for(%{"name" => name, "why" => why} <- update["went_back"] || [], do: "#{name} didn't update: #{why}")] ++ edge,
      " · "
    )
  end

  @doc """
  Says which build this is, once its code and NIFs have loaded: what's checked of a build before it's started.
  """
  def check do
    Application.load(:one_core)
    for module <- Application.spec(:one_core, :modules), do: Code.ensure_loaded!(module)

    for module <- Application.spec(:one_core, :modules),
        function_exported?(module, :__nif__, 0),
        do: OneCore.Nif.build(module)

    say(%{"checked" => %{"build" => Builds.build()}})
  end
end
