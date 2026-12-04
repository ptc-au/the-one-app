defmodule OneCore.Container.Rules do
  @moduledoc """
  When an app's container runs, as `OneCore.Container.Podman` keeps it: each is started on the first call that needs
  it and stopped once nobody has started it for its idle time, as a Knative service scales to zero, or when its service
  says (`stop`), and nothing else. Each is in one state at a time, which changes only as these say:

      stopped ──start──► starting ──ran: up──► running ──idle, stop──► stopping ──stopped──► stopped
                            │ ▲                   │                       │
                            │ └──── start ────────┼───────────────────────┘ (waits, and runs it again once it's stopped)
                            ├──ran: failed──► stopped (whoever waited is told why)
                            └──stop: stopped as it's up (whoever waited is told so)
                                                  └──gone──► stopped (it ended by itself)

  A `start` while it runs answers at once, unless it asks for another version (its image and its environment, as its
  app's new version or a changed key of its Vault item does), which stops it and runs it again from that, as a
  Deployment's new pod template replaces its pods; while it's starting or stopping it waits for it, and it's run from
  the version last asked for. Each `start` says it's
  used, as does its coming up, so one is stopped as idle only once its `idle` has passed since the last. A server that
  comes back finds the ones it started still running (`adopt`), as they outlive it, and counts each as used then.

  Its state is a map of each container that isn't stopped, by name: its `state`, its `version`, who `waiting` for
  it to be up, `used`, when it was last started, how long it may go unused, `idle`, its `url` once it's up, and whether it's to
  `stop` once it is. Each function is given it and what happened, with the time, and gives the new state and what to
  do: `{:run, name}`, `{:stop, name}` and `{:reply, from, answer}`.

  A program's container (`OneCore.Container.open/4`) isn't kept here: it's its caller's, and goes as its program ends,
  or as its caller closes it (`close/2`); one whose caller's VM ended is stopped as the next looks (`swept/2`).
  """
  @moduledoc pure: true

  @doc """
  Someone (`from`) needs the container `name` up from `version`, and stopped once it's gone unused for `idle` ms: answered
  `{:ok, url}` once it is, or `{:error, why}`.
  """
  def start(containers, name, version, from, now, idle) do
    case containers[name] do
      nil ->
        {Map.put(containers, name, %{state: :starting, version: version, waiting: [from], used: now, idle: idle, url: nil, stop: false}), [{:run, name}]}

      %{state: :running, version: ^version, url: url} = c ->
        {Map.put(containers, name, %{c | used: now, idle: idle}), [{:reply, from, {:ok, url}}]}

      %{state: :running} = c ->
        {Map.put(containers, name, %{c | state: :stopping, version: version, waiting: [from], used: now, idle: idle, url: nil}), [{:stop, name}]}

      %{state: state} = c when state in [:starting, :stopping] ->
        {Map.put(containers, name, %{c | version: version, waiting: c.waiting ++ [from], used: now, idle: idle, stop: false}), []}
    end
  end

  @doc "Its service used the container `name` while it runs, without starting it: used now. One that isn't up stays as it is."
  def used(containers, name, now) do
    case containers[name] do
      %{state: :running} = c -> {Map.put(containers, name, %{c | used: now}), []}
      _ -> {containers, []}
    end
  end

  @doc "Its service is done with the container `name`: it's stopped now, or as soon as it's up, if it's starting."
  def stop(containers, name) do
    case containers[name] do
      %{state: :running} = c -> {Map.put(containers, name, %{c | state: :stopping, url: nil}), [{:stop, name}]}
      %{state: :starting} = c -> {Map.put(containers, name, %{c | stop: true}), []}
      _ -> {containers, []}
    end
  end

  @doc """
  What running it from `version` gave: `{:ok, url}` once it's up, which counts as used then, as its start may have taken
  long, or `{:error, why}`. One up from a version older than was asked for since is stopped and run again.
  """
  def ran(containers, name, version, result, now) do
    case containers[name] do
      %{state: :starting, version: wanted} = c when version != wanted and elem(result, 0) == :ok ->
        {Map.put(containers, name, %{c | state: :stopping}), [{:stop, name}]}

      %{state: :starting, waiting: waiting} = c ->
        replies = for from <- waiting, do: {:reply, from, result}

        case result do
          {:ok, _url} when c.stop ->
            replies = for from <- waiting, do: {:reply, from, {:error, "It was stopped as it started"}}
            {Map.put(containers, name, %{c | state: :stopping, waiting: [], stop: false}), replies ++ [{:stop, name}]}

          {:ok, url} ->
            {Map.put(containers, name, %{c | state: :running, waiting: [], url: url, used: now}), replies}

          {:error, _why} ->
            {Map.delete(containers, name), replies}
        end

      _ ->
        {containers, []}
    end
  end

  @doc "Stops each running container nobody has started for its `idle` ms."
  def idle(containers, now) do
    Enum.reduce(containers, {containers, []}, fn
      {name, %{state: :running, used: used, idle: idle} = c}, {containers, actions} when now - used > idle ->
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

  @doc """
  Of those running, only `running` are, each from the version it gives: the rest ended by themselves, and run again when
  next started. One from another version, as one a server's VM before this one ran as it stopped, is from that one, and
  is replaced as it's next started from the version asked for.
  """
  def gone(containers, running) do
    containers =
      for {name, c} <- containers, c.state != :running or Map.has_key?(running, name), into: %{} do
        if c.state == :running, do: {name, %{c | version: running[name]}}, else: {name, c}
      end

    {containers, []}
  end

  @doc "It was found running, at `url`, as this server started, to be stopped once unused for `idle` ms: used now."
  def adopt(containers, name, version, url, now, idle) do
    if Map.has_key?(containers, name),
      do: {containers, []},
      else: {Map.put(containers, name, %{state: :running, version: version, waiting: [], used: now, idle: idle, url: url, stop: false}), []}
  end

  @doc """
  What stops a program's container (`OneCore.Container.open/4`), named `name`, whose Podman client is the process
  `client`: the client first, so it can't go on to make or start it, then the container, made or not.
  """
  def close(client, name), do: [{:kill, client}, {:remove, name}]

  @doc """
  What stops the programs' containers found here that an earlier VM of this server started, whose callers are gone
  with it: `found` is each one's name with the VM that started it, and `vm` this one.
  """
  def swept(found, vm), do: for({name, started} <- found, started != vm, do: {:remove, name})
end
