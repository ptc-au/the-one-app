defmodule OneCore.Container.Rules do
  @moduledoc """
  When an app's container runs, as `OneCore.Container.Podman` keeps it: each is started on the first call that needs
  it and stopped once nobody has started it for a while, as a Knative service scales to zero, and nothing else. Each
  is in one state at a time, which changes only as these say:

      stopped ──start──► starting ──ran: up──► running ──idle──► stopping ──stopped──► stopped
                            │ ▲                   │                 │
                            │ └──── start ────────┼─────────────────┘ (waits, and runs it again once it's stopped)
                            └──ran: failed──► stopped (whoever waited is told why)
                                                  └──gone──► stopped (it ended by itself)

  A `start` while it runs answers at once, and while it's starting or stopping waits for it. Each `start` says it's
  used, as does its coming up, so one is stopped only once `idle` has passed since the last. A server that comes back finds the ones it
  started still running (`adopt`), as they outlive it, and counts each as used then.

  Its state is a map of each container that isn't stopped, by name: its `state`, who `waiting` for it to be up,
  `used`, when it was last started, and its `url` once it's up. Each function is given it and what happened, with the
  time, and gives the new state and what to do: `{:run, name}`, `{:stop, name}` and `{:reply, from, answer}`.
  """
  @moduledoc pure: true

  @doc "Someone (`from`) needs the container `name` up: answered `{:ok, url}` once it is, or `{:error, why}`."
  def start(containers, name, from, now) do
    case containers[name] do
      nil ->
        {Map.put(containers, name, %{state: :starting, waiting: [from], used: now, url: nil}), [{:run, name}]}

      %{state: :running, url: url} = c ->
        {Map.put(containers, name, %{c | used: now}), [{:reply, from, {:ok, url}}]}

      %{state: state} = c when state in [:starting, :stopping] ->
        {Map.put(containers, name, %{c | waiting: c.waiting ++ [from], used: now}), []}
    end
  end

  @doc "What running it gave: `{:ok, url}` once it's up, which counts as used then, as its start may have taken long, or `{:error, why}`."
  def ran(containers, name, result, now) do
    case containers[name] do
      %{state: :starting, waiting: waiting} = c ->
        replies = for from <- waiting, do: {:reply, from, result}

        case result do
          {:ok, url} -> {Map.put(containers, name, %{c | state: :running, waiting: [], url: url, used: now}), replies}
          {:error, _why} -> {Map.delete(containers, name), replies}
        end

      _ ->
        {containers, []}
    end
  end

  @doc "Stops each running container nobody has started for `idle` ms."
  def idle(containers, now, idle) do
    Enum.reduce(containers, {containers, []}, fn
      {name, %{state: :running, used: used} = c}, {containers, actions} when now - used > idle ->
        {Map.put(containers, name, %{c | state: :stopping, url: nil}), actions ++ [{:stop, name}]}

      _, done ->
        done
    end)
  end

  @doc "It has stopped: it runs again at once for whoever started it meanwhile."
  def stopped(containers, name) do
    case containers[name] do
      %{state: :stopping, waiting: []} -> {Map.delete(containers, name), []}
      %{state: :stopping} = c -> {Map.put(containers, name, %{c | state: :starting}), [{:run, name}]}
      _ -> {containers, []}
    end
  end

  @doc "Of those running, only `running` are: the rest ended by themselves, and run again when next started."
  def gone(containers, running) do
    {Map.reject(containers, fn {name, c} -> c.state == :running and name not in running end), []}
  end

  @doc "It was found running, at `url`, as this server started: used now."
  def adopt(containers, name, url, now) do
    if Map.has_key?(containers, name),
      do: {containers, []},
      else: {Map.put(containers, name, %{state: :running, waiting: [], used: now, url: url}), []}
  end
end
