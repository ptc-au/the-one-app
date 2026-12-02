defmodule OneCore.Servers.Aside do
  @moduledoc """
  Steps this server aside while it's behind its network (`OneCore.Servers.behind?/0`) with no update prepared, as a
  machine back after days away is, or one whose update didn't take: until it's on the network's build, whatever it
  gave would be its older build's, its UI library and One Core's skills among them. Aside, it's as if it were off:
  whoever connects or asks is refused, so clients and servers ask another, and the relay passes outsiders' calls to
  another (`OneCore.Server.aside/1`); and it runs no services, scheduled jobs or looks for apps' updates (`unless/1`).
  It still hears and takes its update, which is all it does.

  One whose update is under way, downloading and checking the build or checked it, takes it in its turn and doesn't
  step aside (`aside?/3`). An update has every awake server prepare, but restarts the first that's checked without
  waiting for the rest, and a newer build has them all prepare again: ptc-network-server, still downloading as the
  Surface restarted on the build, stepped aside and took no calls for 45 s, holding every database's lease while the
  Surface started, so nothing answered for the network's apps (30 Nov, 06:13). One that stepped aside stays aside
  until it's on the network's build, which it starts again for, or no ready server is newer.

  The network's Cloudflare fallback (`core/edge/fallback`) steps aside too while another of the network's servers is
  ready on a build as new as its own (`covered?/0`): calls and leases go to that one, so the fallback takes none, and
  its Durable Object stops it once it has taken no call for a while (`core/edge/fallback/decide.ts`). It held its
  leases and stayed a replica of the network's tunnel, and so took calls, for as long as it ran.

  It looks as it starts, before its services and jobs do, every `@every` after, and as a server comes or goes: a
  laptop that slept through releases is behind once it wakes, without starting again, and the fallback steps aside as
  a server is back and back in as it goes.
  """
  use GenServer
  require Logger
  alias OneCore.{Builds, Release, Server, Servers}

  @every 15_000

  # What runs only while it isn't aside, by its child's id in `OneCore.Supervisor`.
  @work [OneCore.Services, OneCore.Jobs, OneCore.Apps.Lifecycle]

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  `child`'s child spec, as it starts only while this server isn't aside: one that's aside as it starts has it
  started once it's back.
  """
  def unless(child) do
    spec = Supervisor.child_spec(child, [])
    %{spec | start: {__MODULE__, :start, [spec.start]}}
  end

  @doc false
  def start({module, function, arguments}), do: if(Server.aside?(), do: :ignore, else: apply(module, function, arguments))

  @impl true
  def init(nil) do
    # Its supervisor is starting it, and starts what runs only while it isn't aside after it (`unless/1`).
    look(false)
    Process.send_after(self(), :look, @every)
    Registry.register(OneCore.Waiting, :moved, nil)
    {:ok, nil}
  end

  @impl true
  def handle_info(:moved, state) do
    look(true)
    {:noreply, state}
  end

  @impl true
  def handle_info(:look, state) do
    look(true)
    Process.send_after(self(), :look, @every)
    {:noreply, state}
  end

  @doc """
  Whether a server steps aside, or stays aside where it `was`: it's `behind` its network, and was aside already, or
  has no update under way, as its `server_update_status` (`OneCore.Release`) says.
  """
  def aside?(behind, was, update_status), do: behind and (was or update_status not in ~w(downloading checked verifying))

  @doc "Whether this is the network's fallback, and another of its servers is ready on a build as new as its own."
  def covered? do
    if Application.get_env(:one_core, :fallback, false) do
      mine = Builds.count(Builds.build())

      (Servers.listed("network") -- [Server.key()])
      |> Task.async_stream(&(Servers.ready?(&1) == true and Builds.count(Servers.build(&1)) >= mine), timeout: :infinity)
      |> Enum.any?(&(&1 == {:ok, true}))
    else
      false
    end
  end

  defp look(started) do
    was = Server.aside?()
    covered = covered?()
    aside = covered or aside?(Servers.behind?(), was, Release.status()["server_update_status"])
    # Said each time, as the endpoint it's said to may have opened since.
    Server.aside(aside)

    cond do
      aside == was ->
        :ok

      aside ->
        Logger.info(
          if covered,
            do: "This fallback steps aside while another of the network's servers is ready: it takes no calls and runs no services or jobs meanwhile",
            else: "This server steps aside while it's behind the network's build, on #{Builds.build()}: it takes no calls and runs no services or jobs until it's updated"
        )

        if started, do: for(id <- @work, do: Supervisor.terminate_child(OneCore.Supervisor, id))

      true ->
        Logger.info("This server is back: no ready server runs a newer build than its #{Builds.build()}, or covers it")
        for id <- @work, do: Supervisor.restart_child(OneCore.Supervisor, id)
    end
  rescue
    # Where the bucket or the edge can't be reached, as just after a machine wakes, it can't tell, and stays as it was.
    error in OneCore.Edge.Unreachable ->
      Logger.info("Couldn't tell whether this server is behind: #{Exception.message(error)}")
  end
end
