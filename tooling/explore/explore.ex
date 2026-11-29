defmodule Explore do
  @moduledoc """
  Runs real code through every order of its steps that the outside world's promises allow, and checks what must
  always hold after each order, as `explore.ts` does for TypeScript. A step is one bucket call (`Explore.Bucket`), or
  whatever else calls `step/1`. Each request of a scenario runs in a process of its own until it reaches a step; the
  explorer picks which waiting step goes next, depth first, replaying the scenario from scratch for each sequence of
  choices. A scenario may let the world cut a request short at a step (`crashes`), as a server stops, so the step and
  everything after it never run; and lose a request to the bucket (`loses`), either before it lands (`:dropped`) or
  its answer after (`:lost`), as the internet does, which the request hears as not reaching it.

  A scenario is a map: `name`; `world`, a function that sets up a fresh world; `requests`, names to functions that
  run at once; `crashes` and `loses`, how many of each the world may do in a run; and `always`, given the run
  (`trace`, `results`), giving nil or a sentence saying what broke.
  """

  @doc """
  A point where the world may run another request's step first, or cut this request short; and where it's
  `losable`, a request sent across the internet, lose it: `:go`, `:dropped` or `:lost`.
  """
  def step(label, losable \\ false) do
    case Process.get(:explore) do
      nil ->
        :go

      {explorer, who} ->
        send(explorer, {:waiting, self(), who, label, losable})

        receive do
          :cut -> exit(:cut)
          move -> move
        end
    end
  end

  @doc "Every order of `scenario`'s steps: how many there were, and each rule that broke, once, with an order that broke it."
  def explore(scenario), do: explore(scenario, [], 0, %{})

  defp explore(scenario, prefix, orders, broken) do
    run = run(scenario, prefix)
    rule = scenario.always.(run)
    broken = if rule && !Map.has_key?(broken, rule), do: Map.put(broken, rule, run), else: broken

    case next(Enum.reverse(run.choices)) do
      nil -> {orders + 1, broken}
      prefix -> explore(scenario, prefix, orders + 1, broken)
    end
  end

  # The next choice sequence, depth first, from the last run's choices, latest first.
  defp next([]), do: nil
  defp next([{pick, of} | earlier]) when pick + 1 < of, do: Enum.reverse(earlier, []) |> Enum.map(&elem(&1, 0)) |> Kernel.++([pick + 1])
  defp next([_ | earlier]), do: next(earlier)

  defp run(scenario, prefix) do
    world = scenario.world.()
    explorer = self()

    for {name, request} <- scenario.requests do
      spawn(fn ->
        Process.put(:explore, {explorer, name})

        result =
          try do
            {:ok, request.(world)}
          rescue
            error -> {:raised, Exception.message(error)}
          catch
            :exit, :cut -> :cut
          end

        send(explorer, {:done, name, result})
      end)
    end

    loop(%{
      running: map_size(scenario.requests),
      waiting: [],
      prefix: prefix,
      choices: [],
      trace: [],
      results: %{},
      crashes: Map.get(scenario, :crashes, 0),
      loses: Map.get(scenario, :loses, 0)
    })
    |> Map.put(:world, world)
  end

  defp loop(%{running: 0, waiting: []} = run), do: %{run | trace: Enum.reverse(run.trace), choices: Enum.reverse(run.choices)}

  defp loop(%{running: 0} = run) do
    waiting = Enum.sort_by(run.waiting, fn {_pid, who, _label, _losable} -> who end)

    moves =
      for move <- [:go, :cut, :dropped, :lost],
          {_pid, _who, _label, losable} = one <- waiting,
          move == :go or (move == :cut and run.crashes > 0) or (move in [:dropped, :lost] and losable and run.loses > 0),
          do: {move, one}

    pick = Enum.at(run.prefix, length(run.choices), 0)
    {move, {pid, who, label, _losable} = picked} = Enum.at(moves, pick)
    send(pid, move)

    loop(%{
      run
      | running: 1,
        waiting: List.delete(waiting, picked),
        choices: [{pick, length(moves)} | run.choices],
        trace: [if(move == :go, do: "#{who} #{label}", else: "#{who} #{label}, #{move}") | run.trace],
        crashes: if(move == :cut, do: run.crashes - 1, else: run.crashes),
        loses: if(move in [:dropped, :lost], do: run.loses - 1, else: run.loses)
    })
  end

  defp loop(run) do
    receive do
      {:waiting, pid, who, label, losable} -> loop(%{run | running: run.running - 1, waiting: [{pid, who, label, losable} | run.waiting]})
      {:done, who, result} -> loop(%{run | running: run.running - 1, results: Map.put(run.results, who, result)})
    end
  end

  @doc "Explores each scenario and prints what broke. Halts with 1 if any rule did."
  def main(scenarios) do
    failed =
      Enum.reduce(scenarios, false, fn scenario, failed ->
        {orders, broken} = explore(scenario)
        IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} #{scenario.name}: #{orders} orders")

        for {rule, run} <- broken do
          IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
        end

        failed or broken != %{}
      end)

    System.halt(if failed, do: 1, else: 0)
  end
end

defmodule Explore.Bucket do
  @moduledoc """
  A bucket for the explorer, in memory, where each call is one step. It keeps the promises written in
  `OneCore.Bucket`'s callbacks and no more: a conditional write lands whole or not at all, and a read sees every write
  that landed before it (https://developers.cloudflare.com/r2/reference/consistency/). A write may be lost on the way,
  or its answer after it landed (`Explore.step/2`), which the server hears as `OneCore.Edge.Unreachable`.
  """
  @behaviour OneCore.Bucket

  @doc "Empties it, and has `OneCore.Bucket` use it."
  def start do
    if :ets.whereis(__MODULE__) != :undefined, do: :ets.delete(__MODULE__)
    :ets.new(__MODULE__, [:named_table, :public])
    :ets.insert(__MODULE__, {:tag, 0})
    Application.put_env(:one_core, :bucket, {__MODULE__, nil})
  end

  @doc "Puts `data` at `key` with no step, as a world is set up."
  def put(key, data), do: :ets.insert(__MODULE__, {{:blob, key}, data, tag(), nil})

  @doc "What's at `key`, read with no step, for a rule to look at."
  def get(key) do
    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, _tag, _id}] -> data
      [] -> nil
    end
  end

  defp tag, do: :ets.update_counter(__MODULE__, :tag, 1)

  defp step(label, key, losable \\ false),
    do: Explore.step("#{label} #{key |> String.split("/") |> Enum.take(-2) |> Enum.join("/") |> String.replace(~r/([0-9a-f]{8})[0-9a-f]{56}/, "\\1…")}", losable)

  # A conditional write, which the world may lose before it lands or lose its answer after.
  defp sent(label, key, made) do
    move = step(label, key, true)
    if move == :dropped, do: raise(OneCore.Edge.Unreachable, "the write was lost before it reached the bucket")
    answer = made.()
    if move == :lost, do: raise(OneCore.Edge.Unreachable, "the bucket's answer was lost")
    answer
  end

  @impl true
  def read(_, key) do
    step("read", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, tag, _id}] -> {:ok, data, tag}
      [] -> :absent
    end
  end

  @impl true
  def read_all(where, keys), do: Enum.map(keys, &read(where, &1))

  @impl true
  def write(_, key, data, id) do
    sent("write", key, fn -> if :ets.insert_new(__MODULE__, {{:blob, key}, data, tag(), id}), do: :ok, else: :exists end)
  end

  @impl true
  def replace(_, key, data, tag, id) do
    sent("replace", key, fn ->
      case :ets.lookup(__MODULE__, {:blob, key}) do
        [{_, _, ^tag, _}] -> :ets.insert(__MODULE__, {{:blob, key}, data, tag(), id}) && :ok
        _ -> :changed
      end
    end)
  end

  @impl true
  def writer(_, key) do
    step("read", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, _data, _tag, id}] -> id
      [] -> nil
    end
  end

  @impl true
  def remove(_, key) do
    step("remove", key)
    :ets.delete(__MODULE__, {:blob, key})
    :ok
  end

  @impl true
  def list(_, prefix) do
    step("list", prefix)
    for [key] <- :ets.match(__MODULE__, {{:blob, :"$1"}, :_, :_, :_}), String.starts_with?(key, prefix), do: key
  end

  @impl true
  def list_tagged(_, prefix), do: for(key <- list(nil, prefix), do: {key, elem(read(nil, key), 2)})
  @impl true
  def folders(_, _prefix), do: []
  @impl true
  def size(_, key), do: with({:ok, data, _} <- read(nil, key), do: {:ok, byte_size(data)})
  @impl true
  def link(_, _key, _mode, _filename), do: raise("The explorer's bucket hands out no links")
end
