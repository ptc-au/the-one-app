defmodule Explore.Workers do
  @moduledoc """
  Shares a scenario's runs among workers, as TLC and Stateright search on each core: this VM, and more VMs that run
  the same check (`elixir <check>`, `EXPLORE_COORDINATOR` saying the port to ask for work at), since a world is one to
  a VM (its named tables, the clock, a fuse). One process keeps the scenario's `Explore.Tree` and hands each idle
  worker the next run it has; the worker replays it and says what it found, which the tree takes in. A worker stops
  when the VM that started it does.
  """

  @doc "The process that shares out the runs among `threads` workers, this VM's model checker among them."
  def start(threads) do
    checker = self()
    spawn_link(fn -> coordinate(threads, checker) end)
  end

  @doc """
  The interleavings of scenario `i`, which bounds its preemptions or not (`bounded`), this model checker running `ran`
  (`Explore.ran/3`) for each run it's handed.
  """
  def share(coordinator, i, bounded, ran) do
    send(coordinator, {:scenario, i, bounded})
    shared(coordinator, i, ran)
  end

  defp shared(coordinator, i, ran) do
    receive do
      {:explore, {:job, ^i, job}} ->
        send(coordinator, {:local, {:ran, ran.(job)}})
        shared(coordinator, i, ran)

      {:explore, {:finished, interleavings, violated}} ->
        {interleavings, violated}
    end
  end

  @doc "A worker of another VM: runs `ran` (a scenario's index, a job) for each run it's handed."
  def serve(port, ran) do
    {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, String.to_integer(port), [:binary, packet: 4, active: true])
    served(socket, ran)
  end

  # A worker whose coordinator is gone stops at once: nothing would hear what it found.
  defp served(socket, ran) do
    receive do
      {:tcp, ^socket, data} ->
        {:job, i, job} = :erlang.binary_to_term(data)
        :ok = :gen_tcp.send(socket, :erlang.term_to_binary({:ran, ran.(i, job)}))
        served(socket, ran)

      {:tcp_closed, ^socket} ->
        System.halt(0)
    end
  end

  defp coordinate(threads, checker) do
    {:ok, listen} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listen)
    coordinator = self()
    spawn_link(fn -> accept(listen, coordinator) end)
    # The check this VM runs, as it was started.
    arguments = Enum.map(:init.get_plain_arguments(), &to_string/1)

    for _ <- 2..threads//1 do
      Port.open({:spawn_executable, System.find_executable("elixir")}, [
        :binary,
        :exit_status,
        :stderr_to_stdout,
        args: arguments,
        env: [{~c"EXPLORE_COORDINATOR", ~c"#{port}"}]
      ])
    end

    loop(%{checker: checker, workers: %{local: :idle}, scenario: nil, tree: nil, interleavings: 0, violated: %{}, said: %{}})
  end

  defp accept(listen, coordinator) do
    {:ok, socket} = :gen_tcp.accept(listen)
    :ok = :gen_tcp.controlling_process(socket, coordinator)
    send(coordinator, {:joined, socket})
    accept(listen, coordinator)
  end

  defp loop(state) do
    state =
      receive do
        {:scenario, i, bounded} -> %{state | scenario: i, tree: Explore.Tree.new(bounded), interleavings: 0, violated: %{}}
        {:joined, socket} -> :inet.setopts(socket, active: true) && put_in(state.workers[socket], :idle)
        {:local, message} -> heard(state, :local, message)
        {:tcp, socket, data} -> heard(state, socket, :erlang.binary_to_term(data))
        {:tcp_closed, socket} -> if state.workers[socket] != :idle, do: stop("#{Enum.join(Map.values(state.said))}A worker stopped partway through a run."), else: %{state | workers: Map.delete(state.workers, socket)}
        {port, {:data, data}} -> %{state | said: Map.update(state.said, port, data, &(&1 <> data))}
        {_port, {:exit_status, 0}} -> state
        {port, {:exit_status, status}} -> stop("#{state.said[port]}A worker stopped, with #{status}.")
      end

    loop(dispatched(state))
  end

  defp stop(why) do
    IO.puts(:stderr, why)
    System.halt(1)
  end

  defp heard(state, worker, {:ran, ran}) do
    {:running, job} = state.workers[worker]

    %{
      state
      | tree: Explore.Tree.put(state.tree, job, ran),
        interleavings: state.interleavings + ran.interleavings,
        violated: Explore.merge(state.violated, ran.violated),
        workers: %{state.workers | worker => :idle}
    }
  end

  # Gives each idle worker the tree's next run. Once none is left and none is running, the scenario's done.
  defp dispatched(%{scenario: nil} = state), do: state

  defp dispatched(state) do
    state =
      state.workers
      |> Enum.filter(&(elem(&1, 1) == :idle))
      |> Enum.reduce_while(state, fn {worker, :idle}, state ->
        case Explore.Tree.take(state.tree) do
          nil ->
            {:halt, state}

          {tree, job} ->
            tell(worker, {:job, state.scenario, job}, state.checker)
            {:cont, %{state | tree: tree, workers: %{state.workers | worker => {:running, job}}}}
        end
      end)

    if Enum.all?(state.workers, &(elem(&1, 1) == :idle)) do
      send(state.checker, {:explore, {:finished, state.interleavings, state.violated}})
      %{state | scenario: nil, tree: nil}
    else
      state
    end
  end

  defp tell(:local, message, checker), do: send(checker, {:explore, message})
  defp tell(socket, message, _checker), do: :ok = :gen_tcp.send(socket, :erlang.term_to_binary(message))
end
