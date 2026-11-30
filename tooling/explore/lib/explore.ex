defmodule Explore do
  @moduledoc """
  Runs real code through every order of its steps that the outside world's promises allow, and checks what must always
  hold after each order, as `explore.ts` does for TypeScript. A step is one ask of another service (`ask/3`), a sleep
  (`sleep/1`: time is the explorer's, so a check never waits for real), or whatever else calls `step/3`. Each request
  of a scenario runs in a process of its own, with the tasks it starts (`Task` names their caller in `$callers`),
  until every one of them is at a step or waiting for another; the explorer picks which waiting step goes next, depth
  first, replaying the scenario from scratch for each sequence of choices. A scenario may let the world cut a request
  short at a step (`crashes`), as a server stops, so the step and everything after it never run, nor anything else of
  that request's: what it kept in memory is gone, and what it stored stays. And it may let the network misbehave with
  an ask of another process or service (`ask/3`, as each bucket write is), `loses` times in a run: the ask never
  arrives (`:dropped`), or its answer is lost after it was done (`:lost`), or it's held up past its caller's timeout
  and done at any later step (`:late`), each heard by the caller as a timeout; or it's done twice, the copy at any
  later step (`:twice`). An answer that's merely slow is any order in which other steps go first, which every run
  tries. The time the code reads (`System.system_time`, `os_time` and `monotonic_time`, and `DateTime.utc_now`) is
  the explorer's too, stopped until a scenario moves it (`jump/1`), and each request draws the same random values
  (`:rand`) in every run, so a replay goes as its run did; one that doesn't says where it went otherwise.

  Two steps that touch different blobs, or only read one, end the same in either order, so only one of their orders
  is run: each choice puts to sleep the steps tried before it that it doesn't touch, until a step that does runs
  (sleep sets, as Godefroid's "Partial-Order Methods for the Verification of Concurrent Systems" has them, 1996).

  A scenario too big to run every order of may bound how often a run switches away from a request that could go on
  (`switches`), as CHESS's iterative context bounding does: most bugs need only two or three ("Iterative Context
  Bounding for Systematic Testing of Multithreaded Programs", Musuvathi and Qadeer, 2007).

  A scenario is a map: `name`; `world`, a function that sets up a fresh world, the part of it that costs most done once (`once/1`); `requests`, names to functions that
  run at once; `crashes` and `loses`, how many of each the world may do in a run; `switches`, if bounded; and
  `always`, given the run (`trace`, `results`), giving nil or a sentence saying what broke; and `waits`, modules whose
  `receive` waits only for the request's own tasks, as `Task.yield/2` does (a hedge's, say), so a request waiting
  there is blocked till the explorer lets a task go.

  A check installs it as any Mix package, from this repo's folder `tooling/explore` (a check of another repo pins a
  commit of it), with exqlite beside it for `Explore.Database`:

      Mix.install([
        {:explore, git: "https://github.com/ptc-au/the-one-app.git", sparse: "tooling/explore", ref: "<commit>", depth: 1},
        {:exqlite, "~> 0.43"}
      ])
  """

  @doc """
  A point where the world may run another request's step first, or cut this request short; and where it's
  `losable`, a request sent across the internet, lose it: `:go`, `:dropped` or `:lost`. `touches` is what it reads
  or changes, `{:read, key}`, `{:write, key}` or `{:list, prefix}`, or nil for what may touch anything.
  """
  def step(label, touches \\ nil, losable \\ false) do
    case explored() do
      nil ->
        :go

      {explorer, who} ->
        send(explorer, {:waiting, self(), {who, label, touches, losable}})

        # Only the explorer's moves: a task's answer to the request it runs for waits for the request's own receive.
        receive do
          :cut -> exit(:cut)
          move when move in [:go, :dropped, :lost] -> move
        end
    end
  end

  @doc """
  An ask of another process or service, `answer` being what it does there, as one step (`step/3`): `{:ok, answer}`,
  or `:timeout` where the network lost it, lost its answer or held it up past the caller's timeout (`loses`). One held
  up, or sent twice, is done by the explorer at a later step of its choosing, the caller and its server gone or not.
  An ask that only reads, `touches` being `{:read, _}` or `{:list, _}`, changes nothing there, so it's only ever
  answered or not.
  """
  def ask(label, touches, answer) do
    case explored() do
      nil ->
        {:ok, answer.()}

      {explorer, who} ->
        send(explorer, {:waiting, self(), {who, label, touches, {:ask, answer}}})

        receive do
          :cut ->
            exit(:cut)

          move when move in [:go, :twice] ->
            {:ok, answer.()}

          :lost ->
            answer.()
            :timeout

          move when move in [:dropped, :late] ->
            :timeout
        end
    end
  end

  @doc """
  `Process.sleep/1` while the explorer runs (`explore/1` has it call this). In a request, it's a step that touches
  nothing: the explorer lets it go whenever it chooses, as the world's time may pass faster or slower than anything
  else, so a check never waits for real. Anywhere else, it waits for real.
  """
  def sleep(timeout) do
    case explored() do
      nil -> asleep(timeout)
      _explored -> step("sleeps", {:read, {__MODULE__, :clock}}) && :ok
    end
  end

  # A process that sleeps for real while the explorer runs says so in its table, as it moves once its time is up.
  defp asleep(timeout) do
    if :ets.whereis(__MODULE__) == :undefined do
      receive(after: (timeout -> :ok))
    else
      :ets.insert(__MODULE__, {{:asleep, self()}})
      receive(after: (timeout -> :ok))
      :ets.delete(__MODULE__, {:asleep, self()})
      :ok
    end
  end

  @doc """
  The time while the explorer runs, for `System.system_time`, `os_time` and `monotonic_time` (`explore/1` has them
  call this): stopped at 2026-01-01, as each run starts, and moved only by a scenario (`jump/1`), so every run reads
  the same, as `explore.ts`'s clock does. A step's order stands for any time passing between steps.
  """
  @epoch System.convert_time_unit(DateTime.to_unix(~U[2026-01-01 00:00:00Z]), :second, :native)
  def time(kind, unit \\ :native) do
    now = :ets.lookup_element(__MODULE__, :clock, 2)
    System.convert_time_unit(if(kind == :monotonic, do: now, else: @epoch + now), :native, unit)
  end

  @doc "`DateTime.utc_now/0,1,2` at the explorer's time (`time/2`), which doesn't read the clock through `System`."
  def utc_now(unit_or_calendar \\ :native)
  def utc_now(unit) when is_integer(unit) or unit in [:second, :millisecond, :microsecond, :nanosecond, :native],
    do: utc_now(unit, Calendar.ISO)
  def utc_now(calendar), do: utc_now(:native, calendar)
  def utc_now(unit, calendar), do: DateTime.from_unix!(time(:system, unit), unit, calendar)

  @doc "Moves the explorer's clock (`time/2`) on by `ms` milliseconds."
  def jump(ms), do: :ets.update_counter(__MODULE__, :clock, System.convert_time_unit(ms, :millisecond, :native))

  @doc """
  Does `start`, the part of a scenario's world that's the same in every run and costs the most (calls of the code under
  check that set it up), in the first run only, and gives what it gave. The explorer keeps what it left, the clock, the
  explorer's own named ETS tables (`Explore.Bucket`'s, a check's) and `Explore.Database`, and puts that back in each
  later run instead, as a model checker restores a state rather than take the steps that reached it again. So `start`
  changes nothing else: no file, no process, nothing the world sets up again each run (a fuse).
  """
  def once(start) do
    case :ets.lookup(__MODULE__, :once) do
      [{:once, {clock, tables, database, result}}] ->
        :ets.insert(__MODULE__, {:clock, clock})

        for {table, objects} <- tables do
          :ets.delete_all_objects(table)
          :ets.insert(table, objects)
        end

        if database, do: Explore.Database.restore(database)
        result

      [] ->
        result = start.()
        tables = for table <- :ets.all(), is_atom(table), table != __MODULE__, :ets.info(table, :owner) == self(), do: {table, :ets.tab2list(table)}
        :ets.insert(__MODULE__, {:once, {:ets.lookup_element(__MODULE__, :clock, 2), tables, Explore.Database.snapshot(), result}})
        result
    end
  end

  # Elixir's functions the explorer stands in for while it runs, each with its own, given these arguments first.
  @stood_in [
    {Process, :sleep, 1, :sleep, []},
    {System, :system_time, 0, :time, [:system]},
    {System, :system_time, 1, :time, [:system]},
    {System, :os_time, 0, :time, [:system]},
    {System, :os_time, 1, :time, [:system]},
    {System, :monotonic_time, 0, :time, [:monotonic]},
    {System, :monotonic_time, 1, :time, [:monotonic]},
    {DateTime, :utc_now, 0, :utc_now, []},
    {DateTime, :utc_now, 1, :utc_now, []},
    {DateTime, :utc_now, 2, :utc_now, []}
  ]

  # Loads each module again, from its own debug info, with those functions calling the explorer's, as `:meck`
  # replaces a module's functions.
  defp stand_in do
    at = :erl_anno.new(0)

    for {module, stood} <- Enum.group_by(@stood_in, &elem(&1, 0)) do
      {:ok, {_, [abstract_code: {:raw_abstract_v1, forms}]}} = :beam_lib.chunks(:code.which(module), [:abstract_code])

      forms =
        Enum.map(forms, fn
          {:function, _, name, arity, _} = function ->
            case Enum.find(stood, &match?({_, ^name, ^arity, _, _}, &1)) do
              {_, _, _, ours, first} ->
                arguments = for n <- 1..arity//1, do: {:var, at, :"A#{n}"}
                call = {:call, at, {:remote, at, {:atom, at, __MODULE__}, {:atom, at, ours}}, Enum.map(first, &{:atom, at, &1}) ++ arguments}
                {:function, at, name, arity, [{:clause, at, arguments, [], [call]}]}

              nil ->
                function
            end

          form ->
            form
        end)

      {:ok, ^module, binary} = :compile.forms(forms, [:binary])
      {:module, ^module} = :code.load_binary(module, ~c"explore", binary)
    end
  end

  # The explorer and the request, for a request's own process or a task it started, which may go on after the request
  # ended, as `Task.start` does.
  defp explored do
    Process.get(:explore) ||
      Enum.find_value(Process.get(:"$callers", []), fn caller ->
        case :ets.lookup(__MODULE__, caller) do
          [{_, explored}] -> explored
          [] -> nil
        end
      end)
  end

  @doc "Every order of `scenario`'s steps: how many there were, and each rule that broke, once, with an order that broke it."
  def explore(scenario), do: explore(scenario, make_ref(), [], nil)

  # The orders under `prefix`, of the scenario `key` names in this VM, for `link` where workers share it
  # (`Explore.Workers`), which may ask for a share of what's left.
  defp explore(scenario, key, prefix, link) do
    if :ets.whereis(__MODULE__) == :undefined do
      :ets.new(__MODULE__, [:named_table, :public])
      :ets.insert(__MODULE__, {:clock, 0})
      stand_in()
    end

    # A scenario's world is its own: what `once/1` kept of another's isn't.
    if :ets.lookup(__MODULE__, :scenario) != [{:scenario, key}] do
      :ets.delete(__MODULE__, :once)
      :ets.insert(__MODULE__, {:scenario, key})
    end

    explore(scenario, prefix, length(prefix), 0, %{}, link)
  end

  # Each choice from the `floor`th on is tried every way; those before it are the prefix's, or handed to another worker.
  defp explore(scenario, prefix, floor, orders, broken, link) do
    run = run(scenario, prefix)
    # A run whose every next step was asleep ends as one already run did.
    rule = if !run.asleep, do: scenario.always.(run)
    broken = if rule && !Map.has_key?(broken, rule), do: Map.put(broken, rule, Map.take(run, [:trace, :results])), else: broken
    orders = if run.asleep, do: orders, else: orders + 1
    floor = if Explore.Workers.split?(link), do: split(run.choices, floor, link), else: floor

    case next(Enum.reverse(run.choices), floor) do
      nil -> {orders, broken}
      prefix -> explore(scenario, prefix, floor, orders, broken, link)
    end
  end

  # The next choice sequence, depth first, from the last run's choices, latest first: the next pick at the latest
  # choice from the `floor`th on that has one that isn't asleep, each pick before it with the step it took, which its
  # replay must take too.
  defp next(choices, floor) when length(choices) <= floor, do: nil

  defp next([{pick, of, asleep, _took} | earlier], floor) do
    case Enum.find((pick + 1)..(of - 1)//1, &(&1 not in asleep)) do
      nil -> next(earlier, floor)
      pick -> earlier |> Enum.reverse() |> Enum.map(fn {pick, _of, _asleep, took} -> {pick, took} end) |> Kernel.++([{pick, nil}])
    end
  end

  # Hands another worker the picks not tried yet at the earliest choice from the `floor`th on that has any, each the
  # prefix of a share of its own, and gives the floor this worker goes on from: the choice after that one. Which
  # steps sleep at a choice follows from the picks before it alone, so a share runs the orders this worker would have.
  defp split(choices, floor, link) do
    left =
      choices
      |> Enum.with_index()
      |> Enum.drop(floor)
      |> Enum.find_value(fn {{pick, of, asleep, _took}, at} ->
        with [_ | _] = picks <- for(pick <- (pick + 1)..(of - 1)//1, pick not in asleep, do: pick), do: {at, picks}, else: (_none -> nil)
      end)

    case left do
      nil ->
        Explore.Workers.tell(link, {:work, []})
        floor

      {at, picks} ->
        before = for {pick, _of, _asleep, took} <- Enum.take(choices, at), do: {pick, took}
        Explore.Workers.tell(link, {:work, for(pick <- picks, do: before ++ [{pick, nil}])})
        at + 1
    end
  end

  defp run(scenario, prefix) do
    :ets.insert(__MODULE__, {:clock, 0})
    world = scenario.world.()
    explorer = self()

    requests =
      for {name, request} <- scenario.requests, into: %{} do
        pid =
          spawn(fn ->
            Process.put(:explore, {explorer, name})
            :ets.insert(__MODULE__, {self(), {explorer, name}})
            # The request draws the same random values (`:rand`) in every run, so a replay goes as its run did.
            :rand.seed(:exsss, :erlang.phash2(name))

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

        {pid, name}
      end

    for {pid, _name} <- requests, do: Process.monitor(pid)

    run =
      loop(%{
        requests: Map.keys(requests),
        waits: [Task, Task.Supervised | Map.get(scenario, :waits, [])],
        waiting: [],
        prefix: prefix,
        choices: [],
        trace: [],
        results: %{},
        ended: %{},
        crashes: Map.get(scenario, :crashes, 0),
        loses: Map.get(scenario, :loses, 0),
        switches: Map.get(scenario, :switches, :infinity),
        last: nil,
        sleep: [],
        asleep: false
      })

    # A request whose task was cut stopped with it, as everything a server runs stops with it, and one whose task
    # raised stopped with that.
    results =
      Map.new(requests, fn {pid, name} ->
        reason = Map.get_lazy(run.ended, pid, fn -> receive(do: ({:DOWN, _ref, :process, ^pid, reason} -> reason)) end)
        :ets.delete(__MODULE__, pid)
        {name, Map.get(run.results, name) || ended(reason)}
      end)

    %{run | trace: Enum.reverse(run.trace), choices: Enum.reverse(run.choices), results: results} |> Map.put(:world, world)
  end

  # While a request runs, the explorer waits for what it sends; with nothing sent, it looks whether everything is
  # blocked (`quiet?/0`), letting others run between looks (`:erlang.yield/0`), and after a hundred looks waits a
  # millisecond for each, rather than take a core from what runs. It looks again after asking where each request waits:
  # a process made ready to run as the run queues were read, one after another, can be missed by one look. Then it
  # receives once more: a message sent before its sender blocked is in its mailbox by then.
  defp loop(run, wait \\ 0, looks \\ 0) do
    receive do
      {:waiting, pid, step} -> loop(%{run | waiting: [{pid, step} | run.waiting]})
      {:done, who, result} -> loop(%{run | results: Map.put(run.results, who, result)})
      {:DOWN, _ref, :process, pid, reason} -> loop(%{run | ended: Map.put(run.ended, pid, reason)})
    after
      wait ->
        cond do
          looks == :quiet -> next_step(run)
          quiet?() and blocked?(run) and quiet?() -> loop(run, 0, :quiet)
          looks < 100 -> :erlang.yield() && loop(run, 0, looks + 1)
          true -> loop(run, 1, looks)
        end
    end
  end

  # Whether every process but the explorer is blocked, so none moves until the explorer lets one go: none is running
  # or ready to run, on any scheduler, dirty ones too, nor is any port (`total_active_tasks_all`, which counts the
  # explorer itself), and none ran as the explorer looked, as each scheduler's queue is read in turn, so one that sent
  # a message and then blocked could be missed both times (`context_switches`). A process that sends another a signal
  # (a message, a monitor's `DOWN` as a task ends) makes it ready to run as it sends it
  # (https://www.erlang.org/doc/system/ref_man_processes.html#signals), so one waiting for a task's answer isn't blocked
  # till it has had it. A process that sleeps for real moves once its time is up, so it isn't blocked.
  defp quiet? do
    switches = :erlang.statistics(:context_switches)

    :erlang.statistics(:total_active_tasks_all) == 1 and :erlang.statistics(:context_switches) == switches and
      :ets.match(__MODULE__, {{:asleep, :_}}, 1) == :"$end_of_table"
  end

  # Whether each request that's still on, with no step waiting, waits only for its own tasks, which are at their steps:
  # one waiting for anything else (a timer, a process that won't answer) isn't blocked, as it may move without the
  # explorer. Only a request's is asked where it waits, as a process asked runs to answer.
  defp blocked?(run) do
    at = MapSet.new(run.waiting, &elem(&1, 0))

    Enum.all?(run.requests, fn pid ->
      pid in at or Map.has_key?(run.ended, pid) or
        case Process.info(pid, :current_function) do
          {:current_function, {Explore, function, _}} when function in [:step, :ask] -> true
          {:current_function, {module, _, _}} -> module in run.waits
          nil -> true
        end
    end)
  end

  # A run ends once every request has: one still running is waiting for something on its way.
  defp next_step(%{waiting: []} = run), do: if(Enum.any?(run.requests, &Process.alive?/1), do: loop(run), else: run)

  defp next_step(run) do
    waiting = Enum.sort_by(run.waiting, fn {_pid, {who, label, _, _}} -> {who, label} end)

    # Every step may go next; then, where the world may, each may be cut, each losable one lost, and each ask that
    # changes something held up or sent twice. Asks held up or sent twice wait among the steps, with no process.
    moves =
      for move <- [:go, :cut, :dropped, :lost, :late, :twice],
          {pid, {_who, _label, touches, losable}} = one <- waiting,
          move == :go or (pid != nil and run.crashes > 0 and move == :cut) or (pid != nil and run.loses > 0 and network?(move, touches, losable)),
          do: {move, one}

    # A step of another request where the last one to go could go on switches away from it.
    switch? = fn {_move, {_pid, {who, _, _, _}}} -> who != run.last and Enum.any?(waiting, &(elem(elem(&1, 1), 0) == run.last)) end
    moves = if run.switches == 0, do: Enum.reject(moves, switch?), else: moves

    asleep = for {{:go, {_pid, step}}, at} <- Enum.with_index(moves), step in run.sleep, into: MapSet.new(), do: at
    {pick, took} = Enum.at(run.prefix, length(run.choices)) || {Enum.find(0..(length(moves) - 1), &(&1 not in asleep)) || :asleep, nil}

    if pick == :asleep do
      # Every step that's next was tried before, in an order that ends the same: this run goes no further.
      for {pid, _} <- waiting, pid, do: send(pid, :cut)
      drained(%{run | asleep: true})
    else
      {move, {pid, {who, label, touches, losable} = step} = picked} = replayed(Enum.at(moves, pick), took, run.trace, moves)
      if pid, do: send(pid, move), else: elem(losable, 1).()
      # The copy of an ask held up or sent twice, which the network does at a step to come.
      later = if move in [:late, :twice], do: [{nil, {who, "#{label}, #{if move == :late, do: "lands late", else: "lands again"}", touches, losable}}], else: []
      tried = for {{:go, {_pid, step}}, at} <- Enum.with_index(moves), at < pick, at not in asleep, do: step
      # A step stays asleep past one it doesn't touch. A request cut short, or an ask dropped or held up, changes
      # nothing another reads then, and an ask lost or sent twice was done as it goes; but each changes what its own
      # request does next, so none of that request's steps stays asleep past it.
      sleep =
        for {sleeper, _label, _touches, _losable} = asleep <- run.sleep ++ tried,
            move == :go or sleeper != who,
            move in [:cut, :dropped, :late] or not touch?(asleep, step),
            do: asleep

      loop(%{
        run
        | waiting: List.delete(waiting, picked) ++ later,
          choices: [{pick, length(moves), asleep, traced({move, picked})} | run.choices],
          trace: [traced({move, picked}) | run.trace],
          crashes: if(move == :cut, do: run.crashes - 1, else: run.crashes),
          loses: if(move in [:dropped, :lost, :late, :twice], do: run.loses - 1, else: run.loses),
          switches: if(switch?.({move, picked}) and run.switches != :infinity, do: run.switches - 1, else: run.switches),
          last: who,
          sleep: sleep
      })
    end
  end

  defp traced({:go, {_pid, {who, label, _, _}}}), do: "#{who} #{label}"
  defp traced({move, {_pid, {who, label, _, _}}}), do: "#{who} #{label}, #{move}"

  # The move a replay picks, which must be the one its run took there: a scenario whose runs differ (a random value
  # in a step's label, a clock, a process outside it) can't be replayed.
  defp replayed(move, nil, _trace, _moves) when move != nil, do: move

  defp replayed(move, took, trace, moves) do
    if move == nil or traced(move) != took do
      raise "A replay went otherwise than the run it replays, after #{length(trace)} steps: the run took " <>
              "#{inspect(took)}, and the replay could take #{inspect(Enum.map(moves, &traced/1))}. Something the " <>
              "scenario runs isn't the same each time: a random value or the time in a step's label, or a process " <>
              "outside it."
    end

    move
  end

  # Whether the network may do `move` to a step: lose what's sent across it, and hold up or copy an ask that changes
  # something.
  defp network?(move, _touches, true), do: move in [:dropped, :lost]
  defp network?(move, {kind, _}, {:ask, _}) when kind in [:read, :list], do: move == :dropped
  defp network?(move, _touches, {:ask, _}), do: move in [:dropped, :lost, :late, :twice]
  defp network?(_move, _touches, _losable), do: false

  # Ends a run that goes no further once its requests have.
  defp drained(run) do
    receive do
      {:waiting, pid, _step} ->
        send(pid, :cut)
        drained(run)

      {:done, who, result} -> drained(%{run | results: Map.put(run.results, who, result)})
      {:DOWN, _ref, :process, pid, reason} -> drained(%{run | ended: Map.put(run.ended, pid, reason)})
    after
      0 -> if quiet?(), do: run, else: :erlang.yield() && drained(run)
    end
  end

  defp ended(:cut), do: :cut
  defp ended({error, stack}) when is_exception(error) and is_list(stack), do: {:raised, Exception.message(error)}
  defp ended(reason), do: {:raised, inspect(reason)}

  # Whether two steps may end differently in one order than in the other.
  defp touch?({_, _, nil, _}, _), do: true
  defp touch?(_, {_, _, nil, _}), do: true
  defp touch?({_, _, {:write, key}, _}, {_, _, other, _}), do: on?(key, other)
  defp touch?({_, _, other, _}, {_, _, {:write, key}, _}), do: on?(key, other)
  defp touch?(_, _), do: false

  defp on?(key, {:list, prefix}), do: is_binary(key) and String.starts_with?(key, prefix)
  defp on?(key, {_, other}), do: key == other

  @doc """
  Loads `files`, paths from `root`, as a check does the code it runs, and halts with 1 if a module among them that
  says it's pure (`@moduledoc pure: true`) does any I/O itself. A pure module holds an area's decisions as step
  functions: it's handed what happened (an event, with the time and any random values it needs) and returns what to
  do, so the explorer can give it every order of events. So it calls only Elixir's and Erlang's functions of plain
  data, exceptions, and other pure modules: never another process (`send`, `receive`, `GenServer`, `Task`), shared
  state (ETS, `:persistent_term`, the process dictionary, app env), files, sockets, ports, a clock or randomness.
  What it calls is the module's BEAM imports table, the calls Erlang's own `xref` reads
  (https://www.erlang.org/doc/apps/tools/xref_chapter.html); apps aren't built by Mix, so `mix xref` doesn't see them.
  """
  def require(root, files) do
    {modules, _diagnostics} = Code.with_diagnostics([log: false], fn -> Enum.flat_map(files, &(Code.require_file(&1, root) || [])) end)
    pure = for {module, bytecode} <- modules, pure?(bytecode), into: %{}, do: {module, bytecode}

    found = for {module, bytecode} <- Enum.sort(pure), do: {module, impure(module, bytecode, Map.keys(pure))}

    for {module, whys} <- found,
        do: IO.puts(if(whys == [], do: "ok     #{inspect(module)} does no I/O", else: "IMPURE #{inspect(module)}:\n  #{Enum.join(whys, "\n  ")}"))

    if Enum.any?(found, &(elem(&1, 1) != [])), do: System.halt(1)
    Map.keys(pure)
  end

  defp pure?(bytecode) do
    match?({:ok, {_, [documentation: {:docs_v1, _, _, _, _, %{pure: true}, _}]}}, :beam_lib.chunks(bytecode, [:documentation]))
  end

  # What a pure module may call: functions of plain data, less the few in those modules that reach the world.
  @data ~w(Enum Map MapSet List Keyword String String.Chars Inspect Inspect.Algebra Integer Float Tuple Access Kernel
           Range Stream Regex Base URI Bitwise JSON Enumerable Collectable List.Chars Exception Version Date Time
           DateTime NaiveDateTime Calendar Calendar.ISO Path Kernel.Utils)a
        |> Enum.map(&Module.concat([&1]))
        |> Kernel.++([:lists, :maps, :binary, :math, :unicode, :string, :proplists, :queue, :sets, :gb_trees, :gb_sets, :orddict, :ordsets, :crypto, :erlang] ++
          # A regex compiled with its module (`~r`) is read back by `:re.import/1`; `:io_lib` and `:elixir_quote`
          # format and quote.
          [:re, :io_lib, :elixir_quote] ++
          # How `value.name()` tells a map's field from a call of a module handed in.
          [:elixir_erl_pass])
  @world %{
    :erlang => ~w(send ! spawn spawn_link spawn_monitor spawn_opt self put get erase get_keys now monotonic_time system_time
                  time_offset timestamp unique_integer make_ref process_flag register unregister whereis link unlink monitor
                  demonitor exit apply node nodes open_port port_command port_control port_call port_close statistics
                  processes process_info send_after start_timer cancel_timer read_timer date time localtime universaltime
                  halt display group_leader yield hibernate garbage_collect)a,
    :crypto => ~w(strong_rand_bytes rand_bytes rand_seed rand_uniform)a,
    Date => [:utc_today],
    Time => [:utc_now],
    DateTime => [:utc_now, :now, :now!],
    NaiveDateTime => [:utc_now, :local_now],
    Path => [:absname, :expand, :wildcard, :relative_to_cwd, :safe_relative, :safe_relative_to]
  }

  defp impure(module, bytecode, pure) do
    {:ok, {_, [imports: imports]}} = :beam_lib.chunks(bytecode, [:imports])
    {:beam_file, _, _, _, _, code} = :beam_disasm.file(bytecode)

    called =
      for {to, function, arity} <- imports, function not in [:module_info, :get_module_info], to != module, to not in pure,
          to not in @data or function in Map.get(@world, to, []),
          not exception?(to),
          do: "calls #{inspect(to)}.#{function}/#{arity}"

    received = for {:function, name, arity, _, code} <- code, Enum.any?(code, &match?({:loop_rec, _, _}, &1)), do: "receives a message in #{name}/#{arity}"
    called ++ received
  end

  defp exception?(module), do: Code.ensure_loaded?(module) and function_exported?(module, :exception, 1)

  defp cut_report(%{msg: {:report, %{label: {Task.Supervisor, :terminating}, report: %{reason: {:cut, _stack}}}}}, _), do: :stop
  defp cut_report(_event, _), do: :ignore

  @doc """
  Explores each scenario and prints what broke. Halts with 1 if any rule did. It shares each scenario's orders among
  as many workers as the machine has cores, or `EXPLORE_THREADS` (`Explore.Workers`).
  """
  def main(scenarios) do
    # A task cut short ends with `:cut`, which is the world's move, not an error to report.
    :logger.add_primary_filter(:explore_cut, {&cut_report/2, nil})

    case System.get_env("EXPLORE_COORDINATOR") do
      nil -> coordinate(scenarios)
      port -> Explore.Workers.serve(port, &explore(Enum.at(scenarios, &1), &1, &2, &3))
    end
  end

  defp coordinate(scenarios) do
    workers = Explore.Workers.start(String.to_integer(System.get_env("EXPLORE_THREADS") || "#{System.schedulers_online()}"))

    failed =
      scenarios
      |> Enum.with_index()
      |> Enum.reduce(false, fn {scenario, i}, failed ->
        {took, {orders, broken}} =
          :timer.tc(fn -> if workers, do: Explore.Workers.share(workers, i, &explore(scenario, i, &1, &2)), else: explore(scenario) end)

        IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} #{scenario.name}: #{orders} orders, #{div(took, 1_000_000)} s")

        for {rule, run} <- broken do
          IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
        end

        failed or broken != %{}
      end)

    System.halt(if failed, do: 1, else: 0)
  end
end
