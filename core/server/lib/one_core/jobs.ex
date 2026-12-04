defmodule OneCore.Jobs do
  @moduledoc """
  The clock that scheduled jobs are called by.

  A job is due at each whole multiple of its `every` seconds since 1970, so every server knows when without any
  telling another. At each of those times, and when this server starts or an app's version changes, the app is
  asked to have what's due called (`OneCore.Apps.Calls.schedule/3`), for each one it was deployed for. Every server
  that would run it asks, and the app keeping the schedule is what makes one of them make each call, once: a time that
  passed with no server up is made up for by the first that's back. What's done for a person is their timer's.

  An app also sets a timer for someone as they do something (`Database.timer/5` in the `database` app), kept with
  their data and said by alarms, keys `<whose>/alarms/<deployed for>/<app>/<due>-<id>`, of which the database holding
  it keeps one no later than its next (`Database.Timers`): one that's early finds nothing due, and goes. Each minute a server acting for the network looks at everyone's alarms, as it acts for
  everyone, and any other server at those of whoever it's for, and one that's due has its app make what's due, on the
  server the one rule picks (`OneCore.Apps.Calls.schedule/4`), once.

  A look is a list for each person and group, a list being the bucket's dearest kind of request, so the network's active
  server (`OneCore.Servers.active?/0`) keeps the keys of the alarms it found, by whose they are, and lists again only the
  folders of those that have one that's due: an alarm set meanwhile says so (`armed/1`, which `Database.Timers`
  calls), and the databases that set them are on the active server, as it's ready (`OneCore.Placement`). It starts
  knowing none, as it does when the edge names another server active or this one isn't, so what another server set
  meanwhile is found.
  """

  use GenServer
  require Logger
  alias OneCore.{Apps, Bucket, Edge, Servers}
  alias OneCore.Apps.Calls

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  Makes a call of a job or timer that's due, `call`, in a process of its own under `OneCore.Jobs.Running`
  (`OneCore.Application`), which a server stopping waits for (`drain/1`).
  """
  def run(call), do: Task.Supervisor.start_child(OneCore.Jobs.Running, call)

  @doc "Where the alarms `known` are kept for `none?/1`, which the application's process keeps."
  def table, do: :ets.new(__MODULE__, [:named_table, :public, read_concurrency: true])

  @doc """
  Whether this server, the network's active one, knows there's no alarm under `prefix` (`<whose>/alarms/<for>/<app>/`):
  it listed whose it is since it became the active one, and none was written there since. Where it doesn't know, it
  isn't so, and the bucket is listed. A database that has no timer and no alarm so needs no list to leave it so
  (`Database.Timers.reconcile/2`).
  """
  def none?(prefix) do
    active = Servers.active?() == true and Servers.here?("network")

    with true <- active,
         [{:known, {epoch, alarms}}] <- :ets.lookup(__MODULE__, :known),
         true <- epoch == Servers.active()["epoch"],
         {:ok, keys} <- Map.fetch(alarms, whose(prefix)) do
      not Enum.any?(keys, &String.starts_with?(&1, prefix))
    else
      _ -> false
    end
  end

  @doc """
  Waits for the calls of jobs and timers this server is making (`run/1`) to end, those started meanwhile too, until
  `until` by the monotonic clock, in milliseconds, as a server stopping does once it has answered what it took
  (`OneCore.Application.prep_stop/1`): one cut as its server stopped was made again only at the job's next time. Gives
  how many hadn't ended by then.
  """
  def drain(until), do: Task.async(fn -> drained(until) end) |> Task.await(:infinity)

  # In a process of its own, so the monitors' messages are its alone.
  defp drained(until) do
    case Task.Supervisor.children(OneCore.Jobs.Running) do
      [] ->
        0

      running ->
        Enum.each(running, &Process.monitor/1)

        receive do
          {:DOWN, _ref, :process, _pid, _why} -> drained(until)
        after
          max(until - System.monotonic_time(:millisecond), 0) -> length(Task.Supervisor.children(OneCore.Jobs.Running))
        end
    end
  end

  @doc "The apps running changed: every app's jobs are looked at now. With no clock running, nothing is."
  def reload, do: GenServer.cast(__MODULE__, :reload)

  @doc """
  Notes an alarm was written at `key` (`Database.Timers` says so for each, and the sandbox's op for an untrusted
  app's), which a clock that doesn't look at every alarm each minute needs to know.
  """
  def armed(key), do: GenServer.cast(__MODULE__, {:armed, key})

  # `at` is the second up to which what was due has been asked for, `alarms` the minute (`@alarms`) alarms were last
  # looked at in, `timer` wakes this at the next, and `unreachable` is whether the last time couldn't say which apps
  # run here. `known` is what looks at everyone's alarms found, while this server stays the network's active one:
  # `{epoch, alarms}`, the keys of each one's alarms by whose they are. Nil where it found none.
  @impl true
  def init(nil), do: {:ok, %{at: 0, alarms: 0, timer: nil, unreachable: false, known: nil}, {:continue, :reload}}

  @impl true
  def handle_continue(:reload, clock), do: {:noreply, schedule_next(%{clock | at: 0})}

  @impl true
  def handle_cast(:reload, clock), do: {:noreply, schedule_next(kept(%{clock | at: 0, known: nil}))}

  def handle_cast({:armed, key}, %{known: {epoch, alarms}} = clock) do
    whose = whose(key)
    alarms = Map.update(alarms, whose, MapSet.new([key]), &MapSet.put(&1, key))
    Servers.alarm(next(alarms, System.os_time(:second)))
    {:noreply, kept(%{clock | known: {epoch, alarms}})}
  end

  def handle_cast({:armed, _key}, clock), do: {:noreply, clock}

  @impl true
  def handle_info(:due, clock), do: {:noreply, schedule_next(clock)}

  # Every server's clock would wake at the same whole minute, and each asks the server holding an app's schedule for
  # what's due at once. So each wakes a random part of `@spread` milliseconds after it, as systemd's timers do with
  # `RandomizedDelaySec`, so that machines don't all fire together. It's well short of the shortest job's `every`.
  @spread 10_000

  # How often alarms are looked for, in seconds: a timer fires within a minute of when it was set for.
  @alarms 60

  # Asks for each app that has a job due since `at` and runs here, apart from the others, and waits for the next time
  # any app has one. A server that isn't up asks for none, as one stopping waits for the calls it's making (`drain/1`)
  # and starts nothing more: whichever is up asks for what was due meanwhile.
  defp schedule_next(%{at: at, timer: timer} = clock) do
    if timer, do: Process.cancel_timer(timer)
    now = System.os_time(:second)
    scheduled = Apps.scheduled()
    clock = if OneCore.Server.up?(), do: asked(clock, scheduled, at, now), else: clock

    next =
      for {_owner, _name, jobs, _trusted, _own} <- scheduled, job <- jobs, do: (div(now, job.every) + 1) * job.every

    next = Enum.min([(div(now, @alarms) + 1) * @alarms | next])
    timer = Process.send_after(self(), :due, max(next * 1000 - System.os_time(:millisecond), 0) + :rand.uniform(@spread))

    kept(%{clock | timer: timer})
  end

  # `known` is kept in `table/0` too, for what's asked of it from other processes.
  defp kept(%{known: nil} = clock), do: tap(clock, fn _ -> :ets.delete(__MODULE__, :known) end)
  defp kept(%{known: known} = clock), do: tap(clock, fn _ -> :ets.insert(__MODULE__, {:known, known}) end)

  # Which apps run here is read from the bucket, through the edge, which may not answer for a while
  # (`OneCore.Edge.Unreachable`): then nothing is asked this time, and what was due since `at` is asked for at the
  # next, once it does. Said once each time it stops answering.
  defp asked(clock, scheduled, at, now) do
    for {owner, name, jobs, trusted, _own} <- scheduled,
        Enum.any?(jobs, &(div(now, &1.every) > div(at, &1.every))),
        Apps.runs?(trusted) and Servers.first?(Apps.servers(trusted)) do
      run(fn -> Calls.schedule(owner, name, owner) end)
    end

    # Once a minute, not again as the apps running change: each looks at everyone's alarms, a list for each person and
    # app, and a new network's first apps changed them 11 times in its first seconds, beside each deploy's own asks.
    alarms = div(now, @alarms)
    clock = if alarms > clock.alarms, do: alarmed(clock, now), else: clock

    if clock.unreachable, do: Logger.info("Scheduled jobs are asked for again: the bucket answers")
    %{clock | at: now, alarms: alarms, unreachable: false}
  rescue
    unreachable in Edge.Unreachable ->
      if not clock.unreachable,
        do: Logger.warning("No scheduled job is asked for until the bucket answers: #{Exception.message(unreachable)}")

      %{clock | unreachable: true}
  end

  # Has each alarm that's due, of whoever this server looks at, make what's due. Where it knows the alarms (`known`), it
  # lists the folders of only those with one that's due, and none where there's none. Where the bucket won't list them yet,
  # as for a server whose start the presigner hasn't heard of, they're looked for again the next minute. An app with
  # several alarms due is asked once.
  defp alarmed(clock, now) do
    active = Servers.active?() == true and Servers.here?("network")
    epoch = if active, do: Servers.active()["epoch"]

    case clock.known do
      {^epoch, alarms} when active ->
        case for({whose, keys} <- alarms, due?(whose, keys, now), do: whose) do
          [] -> clock
          due -> look(clock, now, epoch, alarms, due)
        end

      _ ->
        look(%{clock | known: nil}, now, if(active, do: epoch), %{}, looked_at())
    end
  end

  # `alarms` are those known, and those of `whose` are listed again.
  defp look(clock, now, epoch, alarms, whose) do
    alarms = for(whose <- whose, into: alarms, do: {whose, MapSet.new(Bucket.list(whose <> "/alarms/"))})
    due = for {whose, keys} <- alarms, {at, name, due} <- deployed(whose, keys), due <= now, uniq: true, do: {at, name, whose}
    Servers.alarm(next(alarms, now))

    for {at, name, whose} <- due do
      run(fn -> Calls.schedule(at, name, whose) end)
    end

    # What was due is looked at again next minute, so a call that was cut short is made again.
    if epoch, do: %{clock | known: {epoch, alarms}}, else: clock
  rescue
    refused in Bucket.Refused ->
      Logger.info("Alarms are looked for again in a minute: #{Exception.message(refused)}")
      clock
  end

  # An alarm of an app that isn't deployed for whoever it says, as one deleted, has nobody to make what's due: it's
  # looked for again when the apps running change (`reload/0`).
  defp deployed(whose, keys) do
    for key <- keys, {at, name, _due} = alarm = alarm(whose, key), Apps.app(at, name) != nil, do: alarm
  end

  defp due?(whose, keys, now), do: Enum.any?(deployed(whose, keys), fn {_at, _name, due} -> due <= now end)

  # When the next alarm that isn't due is, which it says at the edge, where the network's fallback server is woken for
  # it, or 0 for none.
  defp next(alarms, now) do
    future = for {whose, keys} <- alarms, {_at, _name, due} <- deployed(whose, keys), due > now, do: due
    if future == [], do: 0, else: Enum.min(future)
  end

  # Whose alarm a key is, as `alarm/2` takes it: the network's, or a person's or a group's, by their two parts.
  defp whose(key) do
    case String.split(key, "/") do
      ["network" | _] -> "network"
      [kind, name | _] -> kind <> "/" <> name
    end
  end

  # Whose alarms this server looks at: whoever it's for, and everyone's, which it lists by their folders, for the one
  # acting for the network that comes first by its key of those ready and on a build as new as its own. One look a
  # minute has each that's due made, and a list is the bucket's dearest kind of request, a person's a minute for each
  # server that looked. A server that's stepped aside runs no jobs and is behind (`OneCore.Servers.Aside`), so the next
  # looks in its place.
  defp looked_at do
    everyone =
      if Servers.here?("network") and Servers.first?(Servers.own()),
        do: ["network" | for(folder <- Bucket.folders("users/") ++ Bucket.folders("groups/"), do: String.trim_trailing(folder, "/"))],
        else: []

    Enum.uniq(everyone ++ Servers.here())
  end

  # An alarm's key: whoever the app was deployed for, the app's name, and when it's due, in seconds since 1970,
  # with the id that tells it from another alarm due then.
  defp alarm(whose, key) do
    {at, [name, due]} = Enum.split(String.split(String.replace_prefix(key, whose <> "/alarms/", ""), "/"), -2)
    {due, _id} = Integer.parse(due)
    {Enum.join(at, "/"), name, due}
  end
end
