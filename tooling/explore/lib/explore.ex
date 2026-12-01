defmodule Explore do
  @moduledoc """
  A stateless model checker: runs real code through every interleaving of its steps that its environment's assumptions
  allow, and checks the invariants that must hold after each, as `explore.ts` does for TypeScript. A step is one ask of
  another service (`ask/3`), a sleep (`sleep/1`: time is the model checker's, so a check never waits for real), or
  whatever else calls `step/3`. Each request of a scenario runs in a process of its own, with the tasks it starts
  (`Task` names their caller in `$callers`), until every one of them is at a step or waiting for another; the model
  checker picks which waiting step goes next, depth first, replaying the scenario from scratch for each sequence of
  choices. A scenario may let the environment cut a request short at a step (`crashes`), as a server stops, so the step
  and everything after it never run, nor anything else of that request's: what it kept in memory is gone, and what it
  stored stays. And it may let the network misbehave with an ask of another process or service (`ask/3`, as each bucket
  write is), `loses` times in a run: the ask never arrives (`:dropped`), or its answer is lost after it was done
  (`:lost`), or it's held up past its caller's timeout and done at any later step (`:late`), each heard by the caller as
  a timeout; or it's done twice, the copy at any later step (`:twice`). An answer that's merely slow is any interleaving
  in which other steps go first, which every run tries. The time the code reads (`System.system_time`, `os_time` and
  `monotonic_time`, and `DateTime.utc_now`) is the model checker's too, stopped until a scenario moves it (`jump/1`),
  and each request draws the same random values (`:rand`) in every run, so a replay goes as its run did; one that
  doesn't says where it went otherwise.

  Two steps that touch different blobs, or only read one, end the same in either order, so of the interleavings that
  differ only in the order of such steps, one is run, by dynamic partial-order reduction with source sets
  (`Explore.Tree`): a run goes on with whichever step comes first, and where two of its steps touch and the second
  could have gone first, the model checker tries next an interleaving in which it does.

  A scenario too big to run every interleaving of may bound how often a run preempts a request that could go on
  (`preemptions`), as CHESS's iterative context bounding does: most bugs need only two or three ("Iterative Context
  Bounding for Systematic Testing of Multithreaded Programs", Musuvathi and Qadeer, 2007). Every interleaving within
  the bound is then run, or one that ends the same within it (bounded partial-order reduction), which takes longer than
  the reduction does unbounded: two interleavings that end the same may preempt a different number of times.

  For a quick pass while working, `EXPLORE_SIMULATE=<runs>` runs that many interleavings of each scenario instead, each
  choice made at random, as TLC's `-simulate num=<runs>` does. It prints its seed, and `EXPLORE_SEED=<seed>` runs the
  same interleavings again. A pass says only that no run violated an invariant: every interleaving is what runs before
  a release.

  A scenario is a map: `name`; `world`, a function that sets up a fresh world, the part of it that costs most done once
  (`once/1`); `requests`, names to functions that run at once; `crashes` and `loses`, how many of each the environment
  may do in a run; `preemptions`, if bounded; and `always`, given the run (`trace`, `results`), giving nil or a sentence
  saying which invariant it violated; and `waits`, modules whose `receive` waits only for the request's own tasks, as
  `Task.yield/2` does (a hedge's, say), so a request waiting there is blocked till the model checker lets a task go.

  A check installs it as any Mix package, from this repo's folder `tooling/explore` (a check of another repo pins a
  commit of it), with exqlite beside it for `Explore.Database`:

      Mix.install([
        {:explore, git: "https://github.com/ptc-au/the-one-app.git", sparse: "tooling/explore", ref: "<commit>", depth: 1},
        {:exqlite, "~> 0.43"}
      ])
  """

  @doc """
  A point where the environment may run another request's step first, or cut this request short; and where it's
  `losable`, a request sent across the internet, lose it: `:go`, `:dropped` or `:lost`. `touches` is what it reads
  or changes, `{:read, key}`, `{:write, key}` or `{:list, prefix}`, or nil for what may touch anything.
  """
  def step(label, touches \\ nil, losable \\ false) do
    case explored() do
      nil ->
        :go

      {checker, who} ->
        send(checker, {:waiting, self(), {who, label, touches, losable}})

        # Only the model checker's moves: a task's answer waits for its request's own receive.
        receive do
          :cut -> exit(:cut)
          move when move in [:go, :dropped, :lost] -> move
        end
    end
  end

  @doc """
  An ask of another process or service, `answer` being what it does there, as one step (`step/3`): `{:ok, answer}`,
  or `:timeout` where the network lost it, lost its answer or held it up past the caller's timeout (`loses`). One held
  up, or sent twice, is done by the model checker at a later step it chooses, the caller and its server gone or not.
  An ask that only reads, `touches` being `{:read, _}` or `{:list, _}`, changes nothing there, so it's only ever
  answered or not.
  """
  def ask(label, touches, answer) do
    case explored() do
      nil ->
        {:ok, answer.()}

      {checker, who} ->
        send(checker, {:waiting, self(), {who, label, touches, {:ask, answer}}})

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
  `Process.sleep/1` while the model checker runs (`explore/1` has it call this). In a request, it's a step that touches
  nothing: the model checker lets it go whenever it chooses, as the environment's time may pass faster or slower than
  anything else, so a check never waits for real. Anywhere else, it waits for real.
  """
  def sleep(timeout) do
    case explored() do
      nil -> asleep(timeout)
      _explored -> step("sleeps", {:read, {__MODULE__, :clock}}) && :ok
    end
  end

  # A process that sleeps for real while the model checker runs says so in its table, as it moves once its time is up.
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
  The time while the model checker runs, for `System.system_time`, `os_time` and `monotonic_time` (`explore/1` has them
  call this): stopped at 2026-01-01, as each run starts, and moved only by a scenario (`jump/1`), so every run reads
  the same, as `explore.ts`'s clock does. A step's order stands for any time passing between steps.
  """
  @epoch System.convert_time_unit(DateTime.to_unix(~U[2026-01-01 00:00:00Z]), :second, :native)
  def time(kind, unit \\ :native) do
    now = :ets.lookup_element(__MODULE__, :clock, 2)
    System.convert_time_unit(if(kind == :monotonic, do: now, else: @epoch + now + Process.get({__MODULE__, :skew}, 0)), :native, unit)
  end

  @doc """
  Sets the clock of the request that calls this `ms` milliseconds off the model checker's (`time/2`), as a server's whose
  clock runs ahead or behind: its system time only, as NTP steps a machine's wall clock and its monotonic time goes on.
  """
  def skew(ms) do
    Process.put({__MODULE__, :skew}, System.convert_time_unit(ms, :millisecond, :native))
    :ok
  end

  @doc "`DateTime.utc_now/0,1,2` at the model checker's time (`time/2`), which doesn't read the clock through `System`."
  def utc_now(unit_or_calendar \\ :native)
  def utc_now(unit) when is_integer(unit) or unit in [:second, :millisecond, :microsecond, :nanosecond, :native],
    do: utc_now(unit, Calendar.ISO)
  def utc_now(calendar), do: utc_now(:native, calendar)
  def utc_now(unit, calendar), do: DateTime.from_unix!(time(:system, unit), unit, calendar)

  @doc "Moves the model checker's clock (`time/2`) on by `ms` milliseconds."
  def jump(ms), do: :ets.update_counter(__MODULE__, :clock, System.convert_time_unit(ms, :millisecond, :native))

  @doc """
  Does `start`, the part of a scenario's world that's the same in every run and costs the most (calls of the code under
  check that set it up), in the first run only, and gives what it gave. The model checker keeps what it left, the clock,
  its own named ETS tables (`Explore.Bucket`'s, a check's) and `Explore.Database`, and puts that back in each later run
  instead, as a model checker restores a state rather than take the steps that reached it again. So `start` changes
  nothing else: no file, no process, nothing the environment sets up again each run (a fuse).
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

  # Elixir's functions the model checker fakes while it runs, each with its own, given these arguments first.
  @faked [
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

  # Loads each module again, from its own debug info, with those functions calling the model checker's, as `:meck`
  # replaces a module's functions.
  defp fake do
    at = :erl_anno.new(0)

    for {module, faked} <- Enum.group_by(@faked, &elem(&1, 0)) do
      {:ok, {_, [abstract_code: {:raw_abstract_v1, forms}]}} = :beam_lib.chunks(:code.which(module), [:abstract_code])

      forms =
        Enum.map(forms, fn
          {:function, _, name, arity, _} = function ->
            case Enum.find(faked, &match?({_, ^name, ^arity, _, _}, &1)) do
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

  # The model checker and the request, for a request's own process or a task it started, which may go on after the
  # request ended, as `Task.start` does.
  defp explored do
    Process.get(:explore) ||
      Enum.find_value(Process.get(:"$callers", []), fn caller ->
        case :ets.lookup(__MODULE__, caller) do
          [{_, checker}] -> checker
          [] -> nil
        end
      end)
  end

  @doc """
  Every interleaving of `scenario`'s steps: how many, and each invariant violated, once, with a counterexample. With
  `EXPLORE_SIMULATE` set, that many random ones instead (`simulate/3`).
  """
  def explore(scenario) do
    case simulation() do
      {runs, seed} ->
        {_first, violated} = simulate(scenario, runs, seed)
        {runs, violated}

      nil ->
        key = make_ref()
        explored(Explore.Tree.new(Map.has_key?(scenario, :preemptions)), &ran(scenario, key, &1), 0, %{})
    end
  end

  @doc """
  `runs` interleavings of `scenario`'s steps, each choice made at random from `seed`, as TLC's simulation does: the run
  that first violated an invariant, or nil, and each invariant violated, once, with the first counterexample found.
  """
  def simulate(scenario, runs, seed) do
    key = make_ref()

    Enum.reduce(1..runs//1, {nil, %{}, :rand.seed_s(:exsss, seed)}, fn at, {first, violated, random} ->
      prepared(key)
      run = run(scenario, [], [], random)
      invariant = scenario.always.(run)
      violated = if invariant, do: Map.put_new(violated, invariant, Map.take(run, [:trace, :results])), else: violated
      {first || (invariant && at), violated, run.random}
    end)
    |> then(fn {first, violated, _random} -> {first, violated} end)
  end

  # `EXPLORE_SIMULATE`'s runs and the seed, `EXPLORE_SEED` or one drawn and said once, or nil for every interleaving.
  defp simulation do
    with runs when is_binary(runs) <- System.get_env("EXPLORE_SIMULATE") do
      seed =
        :persistent_term.get({__MODULE__, :seed}, nil) ||
          (
            seed = String.to_integer(System.get_env("EXPLORE_SEED") || "#{:rand.uniform(2 ** 32)}")
            IO.puts("simulating #{runs} runs of each, seed #{seed} (EXPLORE_SEED=#{seed} runs them again)")
            :persistent_term.put({__MODULE__, :seed}, seed)
            seed
          )

      {String.to_integer(runs), seed}
    end
  end

  defp explored(tree, ran, interleavings, violated) do
    case Explore.Tree.take(tree) do
      nil ->
        {interleavings, violated}

      {tree, job} ->
        found = ran.(job)
        explored(Explore.Tree.put(tree, job, found), ran, interleavings + found.interleavings, merge(violated, found.violated))
    end
  end

  @doc "The invariants violated in `violated` and in `more`, each with the shorter counterexample."
  def merge(violated, more), do: Map.merge(violated, more, fn _invariant, one, other -> Enum.min_by([one, other], &length(&1.trace)) end)

  @doc """
  Runs `job` of `scenario`, which `key` names in this VM, as `Explore.Tree` handed it out: its prefix replayed, then on
  from there with the steps it says are asleep. Gives whether it was an interleaving (one whose every next step was
  asleep ends as an interleaving already run does), what invariant it violated, and what the tree needs: the choices it
  made after the prefix, and its races.
  """
  def ran(scenario, key, job) do
    prepared(key)
    run = run(scenario, job.prefix, job.sleep)
    invariant = if !run.asleep, do: scenario.always.(run)

    %{
      interleavings: if(run.asleep, do: 0, else: 1),
      violated: if(invariant, do: %{invariant => Map.take(run, [:trace, :results])}, else: %{}),
      states: run.states,
      races: races(run.events, length(job.prefix) - 1, Map.has_key?(scenario, :preemptions))
    }
  end

  # The model checker's table, its fakes, and what `once/1` kept, for the scenario `key` names.
  defp prepared(key) do
    if :ets.whereis(__MODULE__) == :undefined do
      :ets.new(__MODULE__, [:named_table, :public])
      :ets.insert(__MODULE__, {:clock, 0})
      fake()
    end

    # A scenario's world is its own: what `once/1` kept of another's isn't.
    if :ets.lookup(__MODULE__, :scenario) != [{:scenario, key}] do
      :ets.delete(__MODULE__, :once)
      :ets.insert(__MODULE__, {:scenario, key})
    end
  end

  # The races of a run's steps from the `from`th on with those before them, as source sets' Algorithm 1 finds them:
  # two steps of different processes that touch, the second not caused by the first (a step's process waits for the
  # model checker, or was started, as one went: that one caused it), nor ordered after it by any step between. For each,
  # the choice the first was made at, and the steps any of which, going first there, begin an interleaving with the
  # second before the first: of the steps between them not ordered after the first, and the second, those that nothing
  # among them orders after another (`notdep(e, E).e'`'s initials). A step's past is a bitmask of the steps before it.
  defp races(events, from, false) do
    events = events |> Enum.reverse() |> List.to_tuple()
    bit = &Bitwise.bsl(1, &1)

    {races, pasts} =
      Enum.reduce(0..(tuple_size(events) - 1)//1, {[], {}}, fn j, {races, pasts} ->
        %{event: event, thread: thread, cause: cause} = elem(events, j)
        touched = for k <- 0..(j - 1)//1, elem(events, k).thread == thread or not independent?(elem(events, k).event, event), do: k
        before = Enum.sort(Enum.uniq(if(cause >= 0, do: [cause | touched], else: touched)), :desc)
        past = Enum.reduce(before, 0, &Bitwise.bor(&2, Bitwise.bor(elem(pasts, &1), bit.(&1))))

        {raced, _later} =
          Enum.reduce(before, {[], 0}, fn k, {raced, later} ->
            raced =
              if j >= from and k != cause and elem(events, k).thread != thread and Bitwise.band(later, bit.(k)) == 0 do
                between = for x <- (k + 1)..(j - 1)//1, Bitwise.band(elem(pasts, x), bit.(k)) == 0, do: x
                mask = Enum.reduce(between, 0, &Bitwise.bor(&2, bit.(&1)))

                initials =
                  for {x, past} <- Enum.map(between, &{&1, elem(pasts, &1)}) ++ [{j, past}], Bitwise.band(past, mask) == 0, uniq: true,
                    do: elem(events, x).event.key

                [{k, initials} | raced]
              else
                raced
              end

            {raced, Bitwise.bor(later, elem(pasts, k))}
          end)

        {raced ++ races, Tuple.insert_at(pasts, j, past)}
      end)

    races ++ taken(events, pasts, from)
  end

  # Where the scenario bounds its preemptions, the races as Flanagan and Godefroid's DPOR finds them ("Dynamic
  # Partial-Order Reduction for Model Checking Software", POPL 2005), each with the choices it asks a step to go at, as
  # bounded partial-order reduction does (Coons, Musuvathi and McKinley, "Bounded Partial-Order Reduction", OOPSLA
  # 2013): a step and each step before it that it touches, of another process, after its own process came to wait at
  # it, and the latest before then that didn't cause it. Its own step is asked to go at the earlier's choice, and again
  # where the earlier's request began the steps it ran with no preemption, as going first at the earlier's choice may
  # take a preemption more than the bound allows, and a preemption was made there anyway; or every step, where its
  # process wasn't waiting there. No step sleeps: two interleavings that end the same may preempt a different number of
  # times.
  defp races(events, from, true) do
    events = events |> Enum.reverse() |> List.to_tuple()
    bit = &Bitwise.bsl(1, &1)

    {races, _pasts} =
      Enum.reduce(0..(tuple_size(events) - 1)//1, {[], {}}, fn j, {races, pasts} ->
        %{event: event, thread: thread, cause: cause} = elem(events, j)
        own = for k <- 0..(j - 1)//1, elem(events, k).thread == thread, do: k
        touched = for k <- 0..(j - 1)//1, elem(events, k).thread != thread, not independent?(elem(events, k).event, event), do: k
        before = Enum.uniq(own ++ touched ++ if(cause >= 0, do: [cause], else: []))
        past = Enum.reduce(before, 0, &Bitwise.bor(&2, Bitwise.bor(elem(pasts, &1), bit.(&1))))
        # What the process had done, or been caused by, as it came to wait at this step.
        came = Enum.reduce(own ++ if(cause >= 0, do: [cause], else: []), 0, &Bitwise.bor(&2, Bitwise.bor(elem(pasts, &1), bit.(&1))))
        waited = Enum.max([cause | own], fn -> -1 end)
        {since, earlier} = Enum.split_with(touched, &(&1 > waited))
        latest = earlier |> Enum.reverse() |> Enum.find(&(Bitwise.band(came, bit.(&1)) == 0))

        wanted = fn at ->
          case Enum.find(at..j, &(elem(events, &1).thread == thread)) do
            x when elem(events, x).cause < at -> {at, {:step, elem(events, x).event.key}}
            _ -> {at, :all}
          end
        end

        began = fn k -> Enum.find(k..0//-1, &(&1 == 0 or elem(events, &1 - 1).event.who != elem(events, &1).event.who)) end

        raced =
          for k <- if(j >= from, do: Enum.reject([latest | since], &is_nil/1), else: []), at <- Enum.uniq([k, began.(k)]), do: wanted.(at)

        # A step this one took away could have gone first, and what its process did after it.
        gone =
          for %{event: taken, cause: came} <- elem(events, j).gone, j >= from, at <- Enum.uniq([j, began.(j)]),
              do: {at, if(came < at, do: {:step, taken.key}, else: :all)}

        {Enum.uniq(raced ++ gone) ++ races, Tuple.insert_at(pasts, j, past)}
      end)

    races
  end

  # A step a move took away (its process stopped) could have gone before it, and what its process did after. It stands
  # after the run's last step, ordered after each step it touches, and races with the move as a step that went would.
  defp taken(events, pasts, from) do
    bit = &Bitwise.bsl(1, &1)
    last = tuple_size(events) - 1

    for j <- max(from, 0)..last//1, %{event: taken, cause: cause} <- elem(events, j).gone do
      before = for(k <- 0..last//1, k == cause or not independent?(elem(events, k).event, taken), do: k)
      past = Enum.reduce(before, 0, &Bitwise.bor(&2, Bitwise.bor(elem(pasts, &1), bit.(&1))))
      between = for x <- (j + 1)..last//1, Bitwise.band(elem(pasts, x), bit.(j)) == 0, do: x
      mask = Enum.reduce(between, 0, &Bitwise.bor(&2, bit.(&1)))
      initials = for x <- between, Bitwise.band(elem(pasts, x), mask) == 0, do: elem(events, x).event.key
      {j, Enum.uniq(initials ++ if(Bitwise.band(past, mask) == 0, do: [taken.key], else: []))}
    end
  end

  defp run(scenario, prefix, sleep, random \\ nil) do
    :ets.insert(__MODULE__, {:clock, 0})
    world = scenario.world.()
    checker = self()

    requests =
      for {name, request} <- scenario.requests, into: %{} do
        pid =
          spawn(fn ->
            Process.put(:explore, {checker, name})
            :ets.insert(__MODULE__, {self(), {checker, name}})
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

            send(checker, {:done, name, result})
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
        at: 0,
        trace: [],
        results: %{},
        ended: %{},
        crashes: Map.get(scenario, :crashes, 0),
        loses: Map.get(scenario, :loses, 0),
        preemptions: Map.get(scenario, :preemptions, :infinity),
        last: nil,
        sleep: sleep,
        states: [],
        events: [],
        asleep: false,
        random: random
      })

    # A request whose task was cut stopped with it, as everything a server runs stops with it, and one whose task
    # raised stopped with that.
    results =
      Map.new(requests, fn {pid, name} ->
        reason = Map.get_lazy(run.ended, pid, fn -> receive(do: ({:DOWN, _ref, :process, ^pid, reason} -> reason)) end)
        :ets.delete(__MODULE__, pid)
        {name, Map.get(run.results, name) || ended(reason)}
      end)

    %{run | trace: Enum.reverse(run.trace), states: Enum.reverse(run.states), results: results} |> Map.put(:world, world)
  end

  # While a request runs, the model checker waits for what it sends; with nothing sent, it looks whether everything is
  # blocked (`quiet?/0`), letting others run between looks (`:erlang.yield/0`), and after a hundred looks waits a
  # millisecond for each, rather than take a core from what runs. It looks again after asking where each request waits:
  # a process made ready to run as the run queues were read, one after another, can be missed by one look. Then it
  # receives once more: a message sent before its sender blocked is in its mailbox by then. A step that comes to wait
  # was caused by the last step to go: nothing else moved since.
  defp loop(run, wait \\ 0, looks \\ 0) do
    receive do
      {:waiting, pid, step} -> loop(%{run | waiting: [{pid, step, run.at - 1} | run.waiting]})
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

  # Whether every process but the model checker is blocked, so none moves until the model checker lets one go: none is
  # running or ready to run, on any scheduler, dirty ones too, nor is any port (`total_active_tasks_all`, which counts
  # the model checker itself), and none ran as the model checker looked, as each scheduler's queue is read in turn, so
  # one that sent a message and then blocked could be missed both times (`context_switches`). A process that sends
  # another a signal (a message, a monitor's `DOWN` as a task ends) makes it ready to run as it sends it
  # (https://www.erlang.org/doc/system/ref_man_processes.html#signals), so one waiting for a task's answer isn't blocked
  # till it has had it. A process that sleeps for real moves once its time is up, so it isn't blocked.
  defp quiet? do
    switches = :erlang.statistics(:context_switches)

    :erlang.statistics(:total_active_tasks_all) == 1 and :erlang.statistics(:context_switches) == switches and
      :ets.match(__MODULE__, {{:asleep, :_}}, 1) == :"$end_of_table"
  end

  # Whether each request that's still on, with no step waiting, waits only for its own tasks, which are at their steps:
  # one waiting for anything else (a timer, a process that won't answer) isn't blocked, as it may move without the
  # model checker. Only a request's is asked where it waits, as a process asked runs to answer.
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
    # A step whose process stopped, as one of its request's was cut short, never goes: the last step to go took it away.
    {waiting, gone} = Enum.split_with(run.waiting, fn {pid, _step, _cause} -> pid == nil or Process.alive?(pid) end)
    run = if gone == [], do: run, else: %{run | waiting: waiting, events: gone(run.events, gone)}
    waiting = Enum.sort_by(waiting, fn {_pid, {who, label, _, _}, _} -> {who, label} end)
    if waiting == [], do: next_step(run), else: next_step(run, waiting)
  end

  defp next_step(run, waiting) do
    case Enum.map(waiting, fn {_pid, {who, label, _, _}, _} -> {who, label} end) |> then(&(&1 -- Enum.uniq(&1))) do
      [] -> :ok
      [{who, label} | _] -> raise "Two of #{who}'s steps wait at once as #{inspect(label)}: a step's label says which it is, so a replay can take the same one."
    end

    # Every step may go next; then, where the environment may, each may be cut, each losable one lost, and each ask
    # that changes something held up or sent twice. Asks held up or sent twice wait among the steps, with no process.
    moves =
      for move <- [:go, :cut, :dropped, :lost, :late, :twice],
          {pid, {_who, _label, touches, losable}, _cause} = one <- waiting,
          move == :go or (pid != nil and run.crashes > 0 and move == :cut) or (pid != nil and run.loses > 0 and network?(move, touches, losable)),
          do: {move, one}

    # A step of another request, where the last request could go on, preempts it.
    preempts? = fn {_move, {_pid, {who, _, _, _}, _}} -> who != run.last and Enum.any?(waiting, &(elem(elem(&1, 1), 0) == run.last)) end
    moves = if run.preemptions == 0, do: Enum.reject(moves, preempts?), else: moves
    events = Enum.map(moves, &event/1)
    replaying = run.at < length(run.prefix)

    # Past the prefix, the first step that isn't asleep goes.
    {pick, took, random} =
      cond do
        replaying ->
          {pick, took} = Enum.at(run.prefix, run.at)
          {pick, took, run.random}

        # In a simulation, a move at random.
        run.random ->
          {pick, random} = :rand.uniform_s(length(moves), run.random)
          {pick - 1, nil, random}

        true ->
          # Under a bound, the last request goes on where it can, as a run takes no preemption it isn't asked to.
          asleep = MapSet.new(run.sleep, & &1.traced)
          on = if run.preemptions != :infinity, do: Enum.find_index(events, &(&1.who == run.last and &1.traced not in asleep))
          {on || Enum.find_index(events, &(&1.traced not in asleep)) || :asleep, nil, nil}
      end

    if pick == :asleep do
      # Every step that's next was tried before, in an interleaving that ends the same: this run goes no further.
      for {pid, _, _} <- waiting, pid, do: send(pid, :cut)
      drained(%{run | asleep: true})
    else
      {move, {pid, {who, label, touches, losable}, cause} = picked} = replayed(Enum.at(moves, pick), took, run.trace, moves)
      event = Enum.at(events, pick)
      if pid, do: send(pid, move), else: elem(losable, 1).()
      # The copy of an ask held up or sent twice, which the network does at a step to come, caused by this one.
      later = if move in [:late, :twice], do: [{nil, {who, "#{label}, #{if move == :late, do: "lands late", else: "lands again"}", touches, losable}, run.at}], else: []

      loop(%{
        run
        | waiting: List.delete(waiting, picked) ++ later,
          at: run.at + 1,
          trace: [event.traced | run.trace],
          crashes: if(move == :cut, do: run.crashes - 1, else: run.crashes),
          loses: if(move in [:dropped, :lost, :late, :twice], do: run.loses - 1, else: run.loses),
          preemptions:
            if(preempts?.({move, picked}) and run.preemptions != :infinity, do: run.preemptions - 1, else: run.preemptions),
          last: who,
          random: random,
          # A step stays asleep past one it doesn't touch.
          sleep: if(replaying, do: run.sleep, else: Enum.filter(run.sleep, &independent?(&1, event))),
          states: if(replaying, do: run.states, else: [%{moves: events, sleep: run.sleep, took: {pick, event.traced}} | run.states]),
          # A copy is a process of its own, which the step that made it caused. A step races as each of its moves
          # here would: one that went could have been cut short, and the other way round.
          events: [%{event: whole(events, event), thread: pid || {:copy, cause}, cause: cause, gone: []} | run.events]
      })
    end
  end

  # A step as all its moves are: touching what it touches, and the environment's where any of its moves is.
  defp whole(events, event) do
    moves = Enum.filter(events, &(&1.key == event.key))
    %{event | touches: hd(moves).touches, world: Enum.any?(moves, & &1.world)}
  end

  # The last step to go, with the steps it took away.
  defp gone([last | events], gone), do: [%{last | gone: last.gone ++ for({_pid, _step, cause} = one <- gone, do: %{event: event({:go, one}), cause: cause})} | events]

  # A move of a step as `Explore.Tree` and its races see it: what it reads or changes, `:none` where the environment
  # cut it short, dropped it or held it up, so it changed nothing anyone reads then; and whether it's the environment's,
  # as each such move changes what its own request does next.
  defp event({move, {pid, {who, label, touches, _losable}, _cause}} = moved) do
    %{
      traced: traced(moved),
      key: "#{who} #{label}",
      who: who,
      world: pid != nil and move != :go,
      touches: if(move in [:cut, :dropped, :late], do: :none, else: touches)
    }
  end

  @doc """
  Whether two moves (as a run gives them to `Explore.Tree`) end the same in either order: they're moves of different
  steps, neither changes what the other reads, and neither is the environment's move on a step of the other's request
  where the other changes something: a request the environment cut short, or that heard a timeout, may stop, and what
  it only read goes with it.
  """
  def independent?(a, b),
    do: a.key != b.key and not (a.world and a.who == b.who and changes?(b)) and not (b.world and b.who == a.who and changes?(a)) and not touch?(a.touches, b.touches)

  defp changes?(move), do: move.touches == nil or match?({:write, _}, move.touches)

  defp traced({:go, {_pid, {who, label, _, _}, _}}), do: "#{who} #{label}"
  defp traced({move, {_pid, {who, label, _, _}, _}}), do: "#{who} #{label}, #{move}"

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

  # Whether two moves may end differently in one order than in the other: one changes what the other reads or changes.
  defp touch?(:none, _), do: false
  defp touch?(_, :none), do: false
  defp touch?(nil, _), do: true
  defp touch?(_, nil), do: true
  defp touch?({:write, key}, other), do: on?(key, other)
  defp touch?(other, {:write, key}), do: on?(key, other)
  defp touch?(_, _), do: false

  defp on?(key, {:list, prefix}), do: is_binary(key) and String.starts_with?(key, prefix)
  defp on?(key, {_, other}), do: key == other


  @doc """
  Loads `files`, paths from `root`, as a check does the code it runs, and halts with 1 if a module among them that
  says it's pure (`@moduledoc pure: true`) does any I/O itself. A pure module holds an area's decisions as step
  functions: it's handed what happened (an event, with the time and any random values it needs) and returns what to
  do, so the model checker can give it every interleaving of events. So it calls only Elixir's and Erlang's functions
  of plain data, exceptions, and other pure modules: never another process (`send`, `receive`, `GenServer`, `Task`),
  shared state (ETS, `:persistent_term`, the process dictionary, app env), files, sockets, ports, a clock or
  randomness. What it calls is the module's BEAM imports table, the calls Erlang's own `xref` reads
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

  # What a pure module may call: functions of plain data, less the few in those modules that do I/O.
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
  @io %{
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
          to not in @data or function in Map.get(@io, to, []),
          not exception?(to),
          do: "calls #{inspect(to)}.#{function}/#{arity}"

    received = for {:function, name, arity, _, code} <- code, Enum.any?(code, &match?({:loop_rec, _, _}, &1)), do: "receives a message in #{name}/#{arity}"
    called ++ received
  end

  defp exception?(module), do: Code.ensure_loaded?(module) and function_exported?(module, :exception, 1)

  defp cut_report(%{msg: {:report, %{label: {Task.Supervisor, :terminating}, report: %{reason: {:cut, _stack}}}}}, _), do: :stop
  defp cut_report(_event, _), do: :ignore

  @doc """
  Explores each scenario and prints the invariants it violated. Halts with 1 if any did. It shares each scenario's runs
  among as many workers as the machine has cores, or `EXPLORE_THREADS` (`Explore.Workers`). With `EXPLORE_SIMULATE`
  set, it runs that many random interleavings of each instead, on one (`simulate/3`).
  """
  def main(scenarios) do
    # A task cut short ends with `:cut`, which is the environment's move, not an error to report.
    :logger.add_primary_filter(:explore_cut, {&cut_report/2, nil})

    case System.get_env("EXPLORE_COORDINATOR") do
      nil -> coordinate(scenarios)
      port -> Explore.Workers.serve(port, &ran(Enum.at(scenarios, &1), &1, &2))
    end
  end

  defp coordinate(scenarios) do
    simulation = simulation()
    workers = if !simulation, do: Explore.Workers.start(String.to_integer(System.get_env("EXPLORE_THREADS") || "#{System.schedulers_online()}"))

    failed =
      scenarios
      |> Enum.with_index()
      |> Enum.reduce(false, fn {scenario, i}, failed ->
        {took, {interleavings, violated}} =
          :timer.tc(fn ->
            case simulation do
              {runs, seed} ->
                {first, violated} = simulate(scenario, runs, seed)
                {"#{runs} runs#{if first, do: ", first violated in run #{first}"}", violated}

              nil ->
                {interleavings, violated} = Explore.Workers.share(workers, i, Map.has_key?(scenario, :preemptions), &ran(scenario, i, &1))
                {"#{interleavings} interleavings", violated}
            end
          end)

        IO.puts("#{if violated == %{}, do: "ok    ", else: "BROKEN"} #{scenario.name}: #{interleavings}, #{div(took, 1_000_000)} s")

        for {invariant, run} <- violated do
          IO.puts("  #{invariant}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
        end

        failed or violated != %{}
      end)

    System.halt(if failed, do: 1, else: 0)
  end
end
