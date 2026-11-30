defmodule Explore.Workers do
  @moduledoc """
  Shares a scenario's orders among workers, as TLC and Stateright search on each core: this VM, and more VMs that run
  the same check (`elixir <check>`, `EXPLORE_COORDINATOR` saying the port to ask for work at), since a world is one to
  a VM (its named tables, the clock, a fuse). A worker runs the orders under the prefix of choices it's given, depth
  first. When one is idle and nothing's left to give out, a busy one is asked to hand over the picks it hasn't tried at
  its earliest choice that has any (work stealing), so each order is run once, by one of them, and they count the
  orders one explorer does. A worker stops when the VM that started it does.
  """

  @doc "The process that shares out the work among `threads` workers, this VM's explorer among them, or nil for one."
  def start(1), do: nil

  def start(threads) do
    explorer = self()
    spawn_link(fn -> coordinate(threads, explorer) end)
  end

  @doc "The orders of scenario `i`, this explorer running `job` (a prefix, and its link to the others) for its shares."
  def share(coordinator, i, job) do
    send(coordinator, {:scenario, i})
    shared(coordinator, i, job)
  end

  defp shared(coordinator, i, job) do
    receive do
      {:explore, {:job, ^i, prefix}} ->
        {orders, broken} = job.(prefix, {:local, coordinator})
        tell({:local, coordinator}, {:done, orders, broken})
        shared(coordinator, i, job)

      {:explore, :split} ->
        tell({:local, coordinator}, {:work, []})
        shared(coordinator, i, job)

      {:explore, {:finished, orders, broken}} ->
        {orders, broken}
    end
  end

  @doc "A worker of another VM: runs `job` (a scenario's index, a prefix, its link) for each share it's given."
  def serve(port, job) do
    {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, String.to_integer(port), [:binary, packet: 4, active: true])
    served(socket, job)
  end

  defp served(socket, job) do
    receive do
      {:tcp, ^socket, data} ->
        case :erlang.binary_to_term(data) do
          {:job, i, prefix} ->
            {orders, broken} = job.(i, prefix, socket)
            tell(socket, {:done, orders, broken})

          :split ->
            tell(socket, {:work, []})
        end

        served(socket, job)

      {:tcp_closed, ^socket} ->
        System.halt(0)
    end
  end

  @doc "Whether the coordinator asked this worker, between runs, for a share of what it has left."
  def split?(nil), do: false
  def split?({:local, _coordinator}), do: receive(do: ({:explore, :split} -> true), after: (0 -> false))

  # A worker whose coordinator is gone stops at once: nothing would hear what it found.
  def split?(socket) do
    receive do
      {:tcp, ^socket, data} -> :split = :erlang.binary_to_term(data)
      {:tcp_closed, ^socket} -> System.halt(0)
    after
      0 -> false
    end
  end

  @doc "Tells the coordinator what a worker did."
  def tell({:local, coordinator}, message), do: send(coordinator, {:local, message})
  def tell(socket, message), do: :ok = :gen_tcp.send(socket, :erlang.term_to_binary(message))

  defp coordinate(threads, explorer) do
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

    loop(%{explorer: explorer, workers: %{local: :idle}, asked: MapSet.new(), dry: MapSet.new(), queue: [], scenario: nil, orders: 0, broken: %{}, said: %{}})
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
        {:scenario, i} -> %{state | scenario: i, queue: [[]], orders: 0, broken: %{}}
        {:joined, socket} -> :inet.setopts(socket, active: true) && put_in(state.workers[socket], :idle)
        {:local, message} -> heard(state, :local, message)
        {:tcp, socket, data} -> heard(state, socket, :erlang.binary_to_term(data))
        {:tcp_closed, socket} -> if state.workers[socket] == :busy, do: stop("A worker stopped partway through its share."), else: %{state | workers: Map.delete(state.workers, socket)}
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

  defp heard(state, worker, {:done, orders, broken}) do
    # Of the orders that broke a rule, the shortest.
    broken = Map.merge(state.broken, broken, fn _rule, one, other -> Enum.min_by([one, other], &length(&1.trace)) end)
    %{state | orders: state.orders + orders, broken: broken, workers: %{state.workers | worker => :idle}}
  end

  defp heard(state, worker, {:work, prefixes}) do
    dry = if prefixes == [], do: MapSet.put(state.dry, worker), else: state.dry
    %{state | queue: state.queue ++ prefixes, asked: MapSet.delete(state.asked, worker), dry: dry}
  end

  # Gives the idle workers what's left to give out, and asks busy ones for more where it's not enough: a busy worker
  # that had none to give is on its last share's last picks. Once all are idle with nothing left, the scenario's done.
  defp dispatched(%{scenario: nil} = state), do: state

  defp dispatched(state) do
    idle = for {worker, :idle} <- state.workers, do: worker
    {given, queue} = Enum.split(state.queue, length(idle))

    state =
      Enum.reduce(Enum.zip(idle, given), %{state | queue: queue}, fn {worker, prefix}, state ->
        tell(state, worker, {:job, state.scenario, prefix})
        %{state | workers: %{state.workers | worker => :busy}, dry: MapSet.delete(state.dry, worker)}
      end)

    idle = length(idle) - length(given)
    busy = for {worker, :busy} <- state.workers, do: worker

    cond do
      busy == [] and queue == [] and MapSet.size(state.asked) == 0 ->
        send(state.explorer, {:explore, {:finished, state.orders, state.broken}})
        %{state | scenario: nil}

      idle > 0 ->
        asked = busy |> Enum.reject(&(&1 in state.asked or &1 in state.dry)) |> Enum.take(idle - MapSet.size(state.asked))
        for worker <- asked, do: tell(state, worker, :split)
        %{state | asked: MapSet.union(state.asked, MapSet.new(asked))}

      true ->
        state
    end
  end

  defp tell(state, :local, message), do: send(state.explorer, {:explore, message})
  defp tell(_state, socket, message), do: :ok = :gen_tcp.send(socket, :erlang.term_to_binary(message))
end
