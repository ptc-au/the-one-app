defmodule OneCore.Application do
  @moduledoc false
  use Application
  require Logger
  alias OneCore.{Iroh, Jobs, Apps, Release, Server, Servers, Services}
  alias OneCore.Apps.Deploy

  # A server is started for its owner, its `:owner` setting: a user, a group or the network. One that isn't on
  # their list doesn't start: `{:not_joined, key}` says so, with its key. Once it's up (`OneCore.Server.up?/0`), one
  # server builds again the apps built against another UI library than the one it ships with, for everyone
  # (`OneCore.Apps.Deploy.rebuild/0`).

  @impl true
  def start(_type, _args) do
    # What a crash reports holds what it was working with, which may be a person's tokens: none of it reaches the log.
    OneCore.Redact.install()
    # What it logs that's a warning or worse is exported with its spans and metrics (`OneCore.Otlp`).
    OneCore.Otlp.start()
    # What every server caches (`OneCore.Cache`), which this process, the application's, keeps.
    OneCore.Cache.table()
    # When each target this server asks last missed its deadline (`OneCore.Asks`), which this process keeps too.
    OneCore.Asks.table()
    # How long each step of its start took (`OneCore.Start`), which this process keeps too, and when it last took a
    # call and its next alarm is due (`OneCore.Servers.activity/0`).
    OneCore.Start.table()
    OneCore.Servers.activity()

    # A server that couldn't reach the bucket may have missed being told something meanwhile: once it can, it looks again.
    OneCore.Bucket.Fuse.install(&Apps.reconnected/0)
    # Apps tell the time in any zone: `DateTime.new(date, time, "Australia/Sydney")`.
    Calendar.put_time_zone_database(Tz.TimeZoneDatabase)
    {:ok, key} = Iroh.key(Server.key_file())

    if OneCore.Start.step("start joined", fn -> joined?(key, Application.get_env(:one_core, :owner, "network")) end) do
      # What state each call is in, which this process, the application's, keeps.
      OneCore.Call.State.table()
      # What everyone has deployed (`OneCore.Apps.Deploy.deployed/0`), which this process keeps too.
      Deploy.table()
      # What the clock found of everyone's alarms (`OneCore.Jobs.none?/1`), which this process keeps too.
      OneCore.Jobs.table()

      # What it starts once it answers by its key at the network's edge, after `Servers.Report` and its apps: where it's
      # started beside the build it takes over from, which still does (`OneCore.Release.take_over/0`), only once that
      # one has stopped, and its apps meanwhile, so what's slow of a start is done while that one still answers.
      serving = [
        # Whether it does real work, so it answers pings and says it's here only while it does.
        OneCore.Liveness,
        # A message is answered once the server is up, its apps there and running, since they say whose a device is
        # and hold its leases: so whoever asks while it starts waits for it, and isn't told the server can't be
        # reached, that their device isn't signed in, or that it's starting.
        {Server, handle: &answer/4, wake: &OneCore.Hooks.wake/1, started: &Apps.built/0},
        # A network server's connector to the network's tunnel, which passes it what the edge sends servers.
        OneCore.Tunnel,
        # A server behind its network steps aside until it's updated, and the fallback while another is ready, and runs
        # none of what follows meanwhile.
        Servers.Aside
      ]

      # What asks apps for what their databases hold by itself, as their services, scheduled jobs and looks for their
      # updates do, starts once this server is up: one that isn't takes no lease, so with no other server ready,
      # what it asked before then was refused (PTC's single server, 3 Dec: each start refused 8 apps' jobs).
      working = for child <- [Services, Jobs, OneCore.Apps.Lifecycle], do: Servers.Aside.unless(child)

      standby = Release.standby?()

      # It's starting at the network's edge from before it's reached there until it's ready, its apps started and
      # answering by its key, so nobody asks it what it would answer only once they have: another server's lease it
      # held before it stopped among them. `Servers.Report` says so as it starts, before them.
      #
      # `OneCore.Waiting` is who waits for something to happen, by what: `:seen`, another server coming or going
      # (`OneCore.Servers.back/1`), `:status`, what this one is changing (`OneCore.Release.await/1`),
      # `{:watching, device}`, a device's app watching again once it was woken (`OneCore.Server.ask_device/3`), and
      # `:listed`, the network's list of servers that may have changed (`OneCore.Tunnel`).
      children =
        [
          {Registry, keys: :duplicate, name: OneCore.Waiting},
          {Task.Supervisor, name: OneCore.Asks},
          {Task.Supervisor, name: OneCore.Jobs.Running},
          # Apps' containers on this machine (`OneCore.Container`).
          OneCore.Container.Podman,
          # What tells an app's events once the call that kept them has answered (`OneCore.Events.Sender`).
          {Registry, keys: :unique, name: OneCore.Events.Sender.Registry},
          {DynamicSupervisor, name: OneCore.Events.Sender.Supervisor}
        ] ++ Enum.map(if(standby, do: [Apps], else: [Servers.Report, Apps | serving]), &OneCore.Start.child/1)

      with {:ok, _supervisor} = started <-
             Supervisor.start_link(children, strategy: :one_for_one, name: OneCore.Supervisor) do
        # It's running once its apps have started, so it answers calls: one a program keeps running says so to it
        # (`OneCore.Release.served?/0`), and one nothing keeps running is running then.
        up = fn ->
          Apps.started()
          OneCore.Bucket.Prefetch.done()

          Servers.environment(Apps.environment())

          # What its apps need of its environment and it lacks is said now, once, rather than by the first call that needs it.
          # It's a state the network's owners haven't changed yet, not a failure of this start, so it's a warning.
          for {app, missing} <- Apps.missing_environment(),
              do:
                Logger.warning(
                  "#{app} needs #{Enum.map_join(missing, ", ", fn {variable, why} -> "#{variable} (#{why})" end)} in this server's environment, " <>
                    "which the network's owners add to its servers' env file"
                )

          if standby do
            # What its first look after taking over reads, whether it's behind (`Servers.Aside`), is read while the build
            # before still answers.
            OneCore.Start.step("start standby", fn ->
              Servers.behind?()
              Release.take_over()
            end)

            for child <- [Servers.Report | serving],
                do: {:ok, _} = Supervisor.start_child(OneCore.Supervisor, OneCore.Start.child(child))
          end

          Logger.info("This server's apps are started, #{OneCore.Start.done(%{"one.standby" => standby})}")

          if Release.served?(),
            do: Release.running(),
            else: Release.told(%{"server_daemon_status" => "running"})

          Server.await_up()
          for child <- working, do: {:ok, _} = Supervisor.start_child(OneCore.Supervisor, child)
          OneCore.Hooks.observe("started", %{"server" => key}, {nil, OneCore.Servers.owner()})

          # One that put itself on the network's list as it started has the network's owners told (`Servers.joined?/2`).
          if Application.get_env(:one_core, :joined),
            do: OneCore.Hooks.observe("joined", %{"server" => key, "for" => "network", "by" => key}, {nil, "network"})

          # A new network's first server makes it, once it's running (`OneCore.Apps.Lifecycle.found/1`).
          if owner = Application.get_env(:one_core, :first_owner) do
            with {:error, why} <- OneCore.Apps.Lifecycle.found("users/" <> owner),
                 do: Logger.error("users/#{owner} isn't the network's first owner: #{why}")
          end
        end

        Supervisor.start_child(OneCore.Supervisor, Supervisor.child_spec({Task, &OneCore.Apps.Lifecycle.take_builds/0}, id: :rebuild))
        Supervisor.start_child(OneCore.Supervisor, Supervisor.child_spec({Task, up}, id: :up))
        started
      end
    else
      {:error, {:not_joined, key}}
    end
  end

  # A machine that's back from a power cut starts its server before it reaches the network: the edge's name doesn't
  # resolve yet, and nothing here can be done until it does. The server waits for it, looking again after a wait that
  # grows (to `@lookup_max`) as a database does that starts before its disk, rather than stop for the system to
  # start it again, which it does only so often.
  @lookup 1_000
  @lookup_max 30_000

  defp joined?(key, owner, wait \\ @lookup) do
    # Whether it's on the network's list already, as one that starts again is, is read beside who they are: the two are a
    # round trip to the bucket each.
    listed = Task.async(fn -> Servers.chose_and_listed?(key) end)

    Application.put_env(:one_core, :owner, owner)
    Task.await(listed, :infinity) == true or Servers.joined?(key, owner)
  rescue
    unreachable in OneCore.Edge.Unreachable ->
      Logger.warning("Waiting to reach the network's edge, to start: #{Exception.message(unreachable)}")
      Release.waiting(Exception.message(unreachable))
      Process.sleep(wait)
      joined?(key, owner, min(wait * 2, @lookup_max))
  end

  defp answer(message, from, ask, received) do
    Apps.started()
    # One stopping answers what it took already, and takes nothing new (`prep_stop/1`).
    Release.await(&(&1["server_daemon_status"] != "starting"))
    OneCore.Mcp.handle(message, from, ask, received)
  end

  # A server that's stopping, as a system stops one with SIGTERM, drains: it says it's stopping, so it isn't ready
  # and the network sends it nothing new, then takes nothing new, so whoever asks it asks another, and the leases it
  # holds go to another server that's ready, or stay with it as it answers what it took already (`Database.Lease`),
  # then with its next build, where that's taking over from it. What it runs by itself is answered too: the calls of
  # its scheduled jobs and timers (`OneCore.Jobs.drain/1`), with the hooks they ask, and what its apps' observing was given
  # (`OneCore.Hooks.Observer.drain/1`), which were cut as it stopped before. All of it within 15 s, inside the time the
  # program keeping it running gives it to stop (`STOP`).
  @impl true
  def prep_stop(state) do
    until = System.monotonic_time(:millisecond) + :timer.seconds(15)
    told = :timer.tc(fn -> Release.told(%{"server_daemon_status" => "stopping"}) end, :millisecond) |> elem(0)
    left = :timer.tc(&OneCore.Tunnel.leave/0, :millisecond) |> elem(0)
    {answered, closed, unanswered} = Server.close(max(until - System.monotonic_time(:millisecond), 0))
    {drained, running} = :timer.tc(fn -> OneCore.Jobs.drain(until) + OneCore.Hooks.Observer.drain(until) end, :millisecond)
    :persistent_term.put({__MODULE__, :stopping}, {System.monotonic_time(:millisecond), told, left, answered, closed, unanswered, drained, running})
    state
  end

  # How long it took to stop, step by step, in its log: whoever ends up waiting on it is the next build taking over.
  @impl true
  def stop(_state) do
    with {at, told, left, answered, closed, unanswered, drained, running} <- :persistent_term.get({__MODULE__, :stopping}, nil) do
      unanswered = Enum.map_join(unanswered, ", ", fn {named, ran} -> "#{named} (#{ran} ms)" end)

      Logger.info(
        "This server stopped: said it's stopping in #{told} ms, left the tunnel in #{left} ms, answered what it took in " <>
          "#{answered} ms, closed its endpoint in #{closed} ms, finished what it ran by itself in #{drained} ms, and its " <>
          "processes stopped in #{System.monotonic_time(:millisecond) - at} ms" <>
          if(unanswered == "", do: "", else: "; it hadn't answered #{unanswered}") <>
          if(running == 0, do: "", else: "; #{running} of its jobs' calls and observers hadn't finished")
      )
    end
  end
end
