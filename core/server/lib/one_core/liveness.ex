defmodule OneCore.Liveness do
  @moduledoc """
  Whether this server does real work, as a liveness probe says of a container: every `@every` it signs a request to
  its network's edge, as every bucket read and presence check does (`OneCore.Edge.signed/2`), reads whether each of
  the network's servers is ready as a call does, through the cache every call shares (`OneCore.Servers.presence/1`),
  and asks its apps' process (`OneCore.Apps`), which every call goes through, each within `@deadline`. A part that
  raises has done what it could, as one whose edge can't be reached does, and only one that doesn't finish fails. It
  says what it is at the edge (`OneCore.Servers.Report`) and answers an MCP ping (`OneCore.Mcp`) only while that
  passes, so one that's stuck is pinged in vain, and gone at the edge within a minute, so it isn't ready or anyone's
  cover in the network's update until it passes again. One that fails it for `@restart` restarts:
  the system starts its server again, as the app's GPU watchdog has its app start again.

  PTC's systems server answered pings for hours while every process that signed a request waited for one another in a
  cache (30 Nov): the relay's ping and heartbeat then touched none of what calls need, so it was ready, cover for the others
  in every update, and asked by every server, ~100 times a minute, in vain.
  """
  use GenServer
  require Logger
  alias OneCore.{Apps, Edge, Servers}

  # How often it looks, and how long each look has, in milliseconds: a server says what it is every 15 s, and a
  # server under load took 3 s at most to answer a ping (PTC, 30 Nov).
  @every 15_000
  @deadline 10_000

  # How long since it last passed it still answers, and after how long it restarts, in milliseconds: a look that's
  # late counts, as the look before it passed, and one that doesn't pass for five minutes isn't coming back by itself.
  @stale @every + @deadline
  @restart :timer.minutes(5)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Whether this server answers its heartbeat and pings: it passed its last look, or its apps are starting."
  def working?, do: working?(passed(), now())

  @doc """
  Whether a server that last passed at `passed` (0 while its apps are starting, which answers nothing meanwhile
  anyway) answers at `now`, by the monotonic clock in milliseconds.
  """
  def working?(passed, now), do: passed == 0 or now - passed < @stale

  @doc "Whether a server that last passed at `passed` restarts at `now`."
  def restart?(passed, now), do: passed != 0 and now - passed >= @restart

  # Its state is why its last look failed, or `nil`.
  @impl true
  def init(nil) do
    :persistent_term.put(__MODULE__, :atomics.new(1, signed: true))
    {:ok, nil, {:continue, :started}}
  end

  # It looks once the apps have started, as nothing is answered before, which counts as its first pass.
  @impl true
  def handle_continue(:started, nil) do
    Apps.started()
    pass()
    Process.send_after(self(), :look, @every)
    {:noreply, nil}
  end

  @impl true
  def handle_info(:look, failed) do
    Process.send_after(self(), :look, @every)

    case probe() do
      :ok ->
        if failed, do: Logger.info("This server passes its liveness check again, so it says it's here and answers pings")
        pass()
        # Saying what it is at the edge is how it's here (`OneCore.Servers.Report`), so it says so each time it passes.
        Servers.report()
        {:noreply, nil}

      {:error, why} ->
        if !failed,
          do:
            Logger.warning(
              "This server failed its liveness check, so it answers no ping, isn't here at the edge, and the network sends it nothing until it passes: #{why}"
            )

        if restart?(passed(), now()) do
          Logger.error(
            "This server has failed its liveness check for #{div(@restart, 60_000)} minutes, so it restarts: #{why}"
          )

          # Halted, as stopping would wait on what's stuck: what it logged is written first.
          :logger_std_h.filesync(:default)
          System.halt(1)
        end

        {:noreply, why}
    end
  end

  # Each part in a process of its own, killed if it hasn't finished within `@deadline`.
  defp probe do
    parts = [
      signing: fn -> Edge.signed("/liveness", "") end,
      presence: fn -> Enum.each(Servers.all(), &Servers.presence/1) end,
      apps: &Apps.started/0
    ]

    tasks = for {_part, run} <- parts, do: Task.Supervisor.async_nolink(OneCore.Asks, run)
    results = Task.yield_many(tasks, timeout: @deadline, on_timeout: :kill_task)

    failed =
      for {{part, _run}, {_task, result}} <- Enum.zip(parts, results), why = why(result), do: "#{part} #{why}"

    if failed == [], do: :ok, else: {:error, Enum.join(failed, "; ")}
  end

  defp why(nil), do: "didn't finish within #{div(@deadline, 1000)} s"
  defp why(_finished), do: nil

  defp pass, do: :atomics.put(:persistent_term.get(__MODULE__), 1, now())

  # 0 where it hasn't started, as before its apps have.
  defp passed do
    case :persistent_term.get(__MODULE__, nil) do
      nil -> 0
      passed -> :atomics.get(passed, 1)
    end
  end

  defp now, do: System.monotonic_time(:millisecond)
end
