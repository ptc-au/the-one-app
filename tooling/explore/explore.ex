defmodule Explore do
  @moduledoc """
  Runs real code through every order of its steps that the outside world's promises allow, and checks what must
  always hold after each order, as `explore.ts` does for TypeScript. A step is one bucket call (`Explore.Bucket`), or
  whatever else calls `step/1`. Each request of a scenario runs in a process of its own until it reaches a step; the
  explorer picks which waiting step goes next, depth first, replaying the scenario from scratch for each sequence of
  choices. A scenario may let the world cut a request short at a step (`crashes`), as a server stops, so the step and
  everything after it never run.

  A scenario is a map: `name`; `world`, a function that sets up a fresh world; `requests`, names to functions that
  run at once; `crashes`, how many the world may cut short in a run; and `always`, given the run (`trace`, `results`,
  `cut`), giving nil or a sentence saying what broke.
  """

  @doc "A point where the world may run another request's step first, or cut this request short."
  def step(label) do
    case Process.get(:explore) do
      nil ->
        :ok

      {explorer, who} ->
        send(explorer, {:waiting, self(), who, label})

        receive do
          :go -> :ok
          :cut -> exit(:cut)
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

    loop(%{running: map_size(scenario.requests), waiting: [], prefix: prefix, choices: [], trace: [], results: %{}, crashes: Map.get(scenario, :crashes, 0)})
    |> Map.put(:world, world)
  end

  defp loop(%{running: 0, waiting: []} = run), do: %{run | trace: Enum.reverse(run.trace), choices: Enum.reverse(run.choices)}

  defp loop(%{running: 0} = run) do
    waiting = Enum.sort_by(run.waiting, fn {_pid, who, _label} -> who end)
    n = length(waiting)
    pick = Enum.at(run.prefix, length(run.choices), 0)
    {pid, who, label} = Enum.at(waiting, rem(pick, n))
    cut = pick >= n
    send(pid, if(cut, do: :cut, else: :go))
    line = if cut, do: "#{who} cut at #{label}", else: "#{who} #{label}"

    loop(%{
      run
      | running: 1,
        waiting: List.delete(waiting, {pid, who, label}),
        choices: [{pick, if(run.crashes > 0, do: 2 * n, else: n)} | run.choices],
        trace: [line | run.trace],
        crashes: if(cut, do: run.crashes - 1, else: run.crashes)
    })
  end

  defp loop(run) do
    receive do
      {:waiting, pid, who, label} -> loop(%{run | running: run.running - 1, waiting: [{pid, who, label} | run.waiting]})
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
  that landed before it (https://developers.cloudflare.com/r2/reference/consistency/).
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
  def put(key, data), do: :ets.insert(__MODULE__, {{:blob, key}, data, tag()})

  @doc "What's at `key`, read with no step, for a rule to look at."
  def get(key) do
    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, _tag}] -> data
      [] -> nil
    end
  end

  defp tag, do: :ets.update_counter(__MODULE__, :tag, 1)
  defp step(label, key), do: Explore.step("#{label} #{key |> String.split("/") |> Enum.take(-2) |> Enum.join("/") |> String.replace(~r/([0-9a-f]{8})[0-9a-f]{56}/, "\\1…")}")

  @impl true
  def read(_, key) do
    step("read", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, tag}] -> {:ok, data, tag}
      [] -> :absent
    end
  end

  @impl true
  def read_all(where, keys), do: Enum.map(keys, &read(where, &1))

  @impl true
  def write(_, key, data) do
    step("write", key)
    if :ets.insert_new(__MODULE__, {{:blob, key}, data, tag()}), do: :ok, else: :exists
  end

  @impl true
  def replace(_, key, data, tag) do
    step("replace", key)

    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, _, ^tag}] -> :ets.insert(__MODULE__, {{:blob, key}, data, tag()}) && :ok
      _ -> :changed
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
    for [key] <- :ets.match(__MODULE__, {{:blob, :"$1"}, :_, :_}), String.starts_with?(key, prefix), do: key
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
