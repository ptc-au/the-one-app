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
  tries. The time the code reads (`System.system_time`, `os_time` and `monotonic_time`) is the explorer's too, stopped
  until a scenario moves it (`jump/1`), and each request draws the same random values (`:rand`) in every run, so a
  replay goes as its run did; one that doesn't says where it went otherwise.

  Two steps that touch different blobs, or only read one, end the same in either order, so only one of their orders
  is run: each choice puts to sleep the steps tried before it that it doesn't touch, until a step that does runs
  (sleep sets, as Godefroid's "Partial-Order Methods for the Verification of Concurrent Systems" has them, 1996).

  A scenario too big to run every order of may bound how often a run switches away from a request that could go on
  (`switches`), as CHESS's iterative context bounding does: most bugs need only two or three ("Iterative Context
  Bounding for Systematic Testing of Multithreaded Programs", Musuvathi and Qadeer, 2007).

  A scenario is a map: `name`; `world`, a function that sets up a fresh world; `requests`, names to functions that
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

        receive do
          :cut -> exit(:cut)
          move -> move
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

  @doc "Moves the explorer's clock (`time/2`) on by `ms` milliseconds."
  def jump(ms), do: :ets.update_counter(__MODULE__, :clock, System.convert_time_unit(ms, :millisecond, :native))

  # Elixir's functions the explorer stands in for while it runs, each with its own, given these arguments first.
  @stood_in [
    {Process, :sleep, 1, :sleep, []},
    {System, :system_time, 0, :time, [:system]},
    {System, :system_time, 1, :time, [:system]},
    {System, :os_time, 0, :time, [:system]},
    {System, :os_time, 1, :time, [:system]},
    {System, :monotonic_time, 0, :time, [:monotonic]},
    {System, :monotonic_time, 1, :time, [:monotonic]}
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
  def explore(scenario) do
    if :ets.whereis(__MODULE__) == :undefined do
      :ets.new(__MODULE__, [:named_table, :public])
      :ets.insert(__MODULE__, {:clock, 0})
      stand_in()
    end

    explore(scenario, [], 0, %{})
  end

  defp explore(scenario, prefix, orders, broken) do
    run = run(scenario, prefix)
    # A run whose every next step was asleep ends as one already run did.
    rule = if !run.asleep, do: scenario.always.(run)
    broken = if rule && !Map.has_key?(broken, rule), do: Map.put(broken, rule, run), else: broken
    orders = if run.asleep, do: orders, else: orders + 1

    case next(Enum.reverse(run.choices)) do
      nil -> {orders, broken}
      prefix -> explore(scenario, prefix, orders, broken)
    end
  end

  # The next choice sequence, depth first, from the last run's choices, latest first: the next pick at the latest
  # choice that has one that isn't asleep, each pick before it with the step it took, which its replay must take too.
  defp next([]), do: nil

  defp next([{pick, of, asleep, _took} | earlier]) do
    case Enum.find((pick + 1)..(of - 1)//1, &(&1 not in asleep)) do
      nil -> next(earlier)
      pick -> earlier |> Enum.reverse() |> Enum.map(fn {pick, _of, _asleep, took} -> {pick, took} end) |> Kernel.++([{pick, nil}])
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

  # While a request runs, the explorer waits for what it sends, or a millisecond, rather than look again and again,
  # which took the request's scheduler from it.
  defp loop(run, wait \\ 0, still \\ false) do
    receive do
      {:waiting, pid, step} -> loop(%{run | waiting: [{pid, step} | run.waiting]})
      {:done, who, result} -> loop(%{run | results: Map.put(run.results, who, result)})
      {:DOWN, _ref, :process, pid, reason} -> loop(%{run | ended: Map.put(run.ended, pid, reason)} |> owed(pid))
    after
      wait ->
        # Processes run on other schedulers, so one looked at as blocked may be sent a message by one looked at after
        # it, which then blocks too: the explorer looks again, and goes on only if no process ran in between, by
        # the work each has done (its reductions). Then it receives once more: a message sent before its sender
        # blocked reaches its mailbox only as it receives (`Process.info/2` doesn't see one that hasn't).
        looked = if !still, do: looked(run)

        cond do
          still -> next_step(run)
          looked == nil -> loop(run, 1)
          looked(run) != looked -> loop(run)
          true -> loop(run, 0, true)
        end
    end
  end

  # Whether every other process is blocked, so none moves until the explorer lets one go: the requests and their
  # tasks are at a step, waiting for their own tasks, or ended, and every other process waits with nothing to do. A
  # process other than theirs that sleeps moves once its time is up; and a request waiting on another process (the
  # file server writing a backup's file, the code server loading a module) moves once that answers. Taken as blocked,
  # either made a run's next steps whichever had come by then, so a replay on a busier machine chose among others.
  # Each is given with the work it's done (where it's a request's, where it waits), or it's nil where one isn't
  # blocked. A process that's asked where it waits, or what it holds, runs to answer: so only a request's is asked.
  #
  # A task that ended sent what watched it word, which may not be in its mailbox yet, as Erlang orders signals only
  # between one sender and one receiver (https://www.erlang.org/doc/system/ref_man_processes.html): one that watched it
  # isn't blocked till it has run since the explorer last saw the task (`owed/2`).
  defp looked(%{requests: requests, waits: waits}) do
    Enum.reduce_while(Process.list() -- [self()], %{}, fn pid, looked ->
      case Process.info(pid, [:status, :message_queue_len, :reductions]) do
        nil ->
          {:cont, looked}

        [status: :waiting, message_queue_len: 0, reductions: done] ->
          cond do
            Process.get({:owed, pid}) == done -> {:halt, nil}
            not ours?(pid, requests) -> if :ets.member(__MODULE__, {:asleep, pid}), do: {:halt, nil}, else: {:cont, Map.put(looked, pid, done)}
            blocked?(at = Process.info(pid, :current_function), waits) -> {:cont, Map.put(looked, pid, watched(pid, requests, at))}
            true -> {:halt, nil}
          end

        _ ->
          {:halt, nil}
      end
    end)
  end

  # A request's own process, or a task it started (`Task` names its callers in `$callers`), which is asked once, and
  # watched till it ends (`owed/2`).
  defp ours?(pid, requests) do
    pid in requests or
      case Process.get({__MODULE__, pid}) do
        nil ->
          callers = with({:dictionary, dictionary} <- Process.info(pid, :dictionary), do: Keyword.get(dictionary, :"$callers", []), else: (_ -> []))
          ours = Enum.any?(callers, &(&1 in requests))
          Process.put({__MODULE__, pid}, ours)
          if ours and pid not in requests, do: Process.monitor(pid)
          ours

        ours ->
          ours
      end
  end

  # What watches a task of a request, as the explorer saw it: each process that monitors it, or traps exits and is
  # linked to it, by the work it had done. Each of them is told as the task ends, so runs after.
  # Gives `at`, where it's blocked.
  defp watched(pid, requests, at) do
    with false <- pid in requests,
         [monitored_by: monitors, links: links] <- Process.info(pid, [:monitored_by, :links]) do
      trapping = for link <- links, is_pid(link), Process.info(link, :trap_exit) == {:trap_exit, true}, do: link

      watching =
        for watcher <- Enum.uniq(monitors ++ trapping), is_pid(watcher), watcher != self(), {:reductions, done} <- [Process.info(watcher, :reductions)],
            do: {watcher, done}

      Process.put({:watching, pid}, watching)
    end

    at
  end

  # A task that ended: what watched it is owed word of it till it has run since the explorer last saw the task.
  defp owed(run, pid) do
    for {watcher, done} <- Process.delete({:watching, pid}) || [], do: Process.put({:owed, watcher}, done)
    run
  end

  # Where a request or its task is blocked till the explorer lets it go: at a step, or waiting for its own tasks.
  defp blocked?({:current_function, {Explore, function, _}}, _waits) when function in [:step, :ask], do: true
  defp blocked?({:current_function, {module, _, _}}, waits), do: module in waits
  defp blocked?(_gone, _waits), do: false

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
      # What's cut or lost changes more than its step touches, so nothing stays asleep past it.
      sleep = if move == :go, do: Enum.filter(run.sleep ++ tried, &(not touch?(&1, step))), else: []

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
      0 -> if looked(run), do: run, else: :erlang.yield() && drained(run)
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

  @doc "Explores each scenario and prints what broke. Halts with 1 if any rule did."
  def main(scenarios) do
    # A task cut short ends with `:cut`, which is the world's move, not an error to report.
    :logger.add_primary_filter(:explore_cut, {&cut_report/2, nil})

    failed =
      Enum.reduce(scenarios, false, fn scenario, failed ->
        {took, {orders, broken}} = :timer.tc(fn -> explore(scenario) end)
        IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} #{scenario.name}: #{orders} orders, #{div(took, 1_000_000)} s")

        for {rule, run} <- broken do
          IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
        end

        failed or broken != %{}
      end)

    System.halt(if failed, do: 1, else: 0)
  end
end
