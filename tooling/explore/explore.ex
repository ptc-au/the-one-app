defmodule Explore do
  @moduledoc """
  Runs real code through every order of its steps that the outside world's promises allow, and checks what must always
  hold after each order, as `explore.ts` does for TypeScript. A step is one bucket call (`Explore.Bucket`), a sleep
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
  tries.

  Two steps that touch different blobs, or only read one, end the same in either order, so only one of their orders
  is run: each choice puts to sleep the steps tried before it that it doesn't touch, until a step that does runs
  (sleep sets, as Godefroid's "Partial-Order Methods for the Verification of Concurrent Systems" has them, 1996).

  A scenario too big to run every order of may bound how often a run switches away from a request that could go on
  (`switches`), as CHESS's iterative context bounding does: most bugs need only two or three ("Iterative Context
  Bounding for Systematic Testing of Multithreaded Programs", Musuvathi and Qadeer, 2007).

  A scenario is a map: `name`; `world`, a function that sets up a fresh world; `requests`, names to functions that
  run at once; `crashes` and `loses`, how many of each the world may do in a run; `switches`, if bounded; and
  `always`, given the run (`trace`, `results`), giving nil or a sentence saying what broke.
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
      nil -> receive(after: (timeout -> :ok))
      _explored -> step("sleeps", {:read, {__MODULE__, :clock}}) && :ok
    end
  end

  # Has `Process.sleep/1` call `sleep/1`: Elixir's `Process` again, from its own debug info, with that one function
  # changed, as `:meck` replaces a module's functions.
  defp clock do
    {:ok, {_, [abstract_code: {:raw_abstract_v1, forms}]}} = :beam_lib.chunks(:code.which(Process), [:abstract_code])
    at = :erl_anno.new(0)
    timeout = {:var, at, :Timeout}
    sleep = {:function, at, :sleep, 1, [{:clause, at, [timeout], [], [{:call, at, {:remote, at, {:atom, at, __MODULE__}, {:atom, at, :sleep}}, [timeout]}]}]}
    forms = Enum.map(forms, &if(match?({:function, _, :sleep, 1, _}, &1), do: sleep, else: &1))
    {:ok, Process, binary} = :compile.forms(forms, [:binary])
    {:module, Process} = :code.load_binary(Process, ~c"explore", binary)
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
      clock()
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
  # choice that has one that isn't asleep.
  defp next([]), do: nil

  defp next([{pick, of, asleep} | earlier]) do
    case Enum.find((pick + 1)..(of - 1)//1, &(&1 not in asleep)) do
      nil -> next(earlier)
      pick -> earlier |> Enum.reverse() |> Enum.map(&elem(&1, 0)) |> Kernel.++([pick])
    end
  end

  defp run(scenario, prefix) do
    world = scenario.world.()
    explorer = self()

    requests =
      for {name, request} <- scenario.requests, into: %{} do
        pid =
          spawn(fn ->
            Process.put(:explore, {explorer, name})
            :ets.insert(__MODULE__, {self(), {explorer, name}})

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
  defp loop(run, wait \\ 0) do
    receive do
      {:waiting, pid, step} -> loop(%{run | waiting: [{pid, step} | run.waiting]})
      {:done, who, result} -> loop(%{run | results: Map.put(run.results, who, result)})
      {:DOWN, _ref, :process, pid, reason} -> loop(%{run | ended: Map.put(run.ended, pid, reason)})
    after
      wait ->
        cond do
          # Processes run on other schedulers, and a message or an exit may be on its way to one that looks blocked:
          # the explorer looks again a moment later, and goes on only if nothing moved.
          not settled?(run.requests) -> loop(run, 1)
          not still?(run.requests) -> loop(run)
          # Settled, but a message may have come since the mailbox was last looked at.
          match?({:messages, [_ | _]}, Process.info(self(), :messages)) -> loop(run)
          true -> next_step(run)
        end
    end
  end

  # Whether every other process is blocked, so none moves until the explorer lets one go: the requests and their
  # tasks are at a step, waiting for their own tasks, or ended, and every other process waits with nothing to do. A
  # process other than theirs that sleeps moves once its time is up; and a request waiting on another process (the
  # file server writing a backup's file, the code server loading a module) moves once that answers. Taken as blocked,
  # either made a run's next steps whichever had come by then, so a replay on a busier machine chose among others.
  defp settled?(requests) do
    Enum.all?(Process.list() -- [self()], fn pid ->
      case Process.info(pid, [:status, :message_queue_len, :current_function, :dictionary]) do
        nil -> true
        [status: :waiting, message_queue_len: 0, current_function: {Explore, :sleep, 1}, dictionary: _] -> false
        [status: :waiting, message_queue_len: 0, current_function: at, dictionary: dictionary] -> not ours?(pid, dictionary, requests) or blocked?(at)
        _ -> false
      end
    end)
  end

  defp still?(requests) do
    Process.sleep(1)
    settled?(requests)
  end

  # A request's own process, or a task it started (`Task` names its callers in `$callers`).
  defp ours?(pid, dictionary, requests), do: pid in requests or Enum.any?(Keyword.get(dictionary, :"$callers", []), &(&1 in requests))

  # Where a request or its task is blocked till the explorer lets it go: at a step, or waiting for its own tasks.
  defp blocked?({Explore, function, _}) when function in [:step, :ask], do: true
  defp blocked?({module, _, _}), do: module in [Task, Task.Supervised]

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
    pick = Enum.at(run.prefix, length(run.choices)) || Enum.find(0..(length(moves) - 1), &(&1 not in asleep)) || :asleep

    if pick == :asleep do
      # Every step that's next was tried before, in an order that ends the same: this run goes no further.
      for {pid, _} <- waiting, pid, do: send(pid, :cut)
      drained(%{run | asleep: true})
    else
      {move, {pid, {who, label, touches, losable} = step} = picked} = Enum.at(moves, pick)
      if pid, do: send(pid, move), else: elem(losable, 1).()
      # The copy of an ask held up or sent twice, which the network does at a step to come.
      later = if move in [:late, :twice], do: [{nil, {who, "#{label}, #{if move == :late, do: "lands late", else: "lands again"}", touches, losable}}], else: []
      tried = for {{:go, {_pid, step}}, at} <- Enum.with_index(moves), at < pick, at not in asleep, do: step
      # What's cut or lost changes more than its step touches, so nothing stays asleep past it.
      sleep = if move == :go, do: Enum.filter(run.sleep ++ tried, &(not touch?(&1, step))), else: []

      loop(%{
        run
        | waiting: List.delete(waiting, picked) ++ later,
          choices: [{pick, length(moves), asleep} | run.choices],
          trace: [if(move == :go, do: "#{who} #{label}", else: "#{who} #{label}, #{move}") | run.trace],
          crashes: if(move == :cut, do: run.crashes - 1, else: run.crashes),
          loses: if(move in [:dropped, :lost, :late, :twice], do: run.loses - 1, else: run.loses),
          switches: if(switch?.({move, picked}) and run.switches != :infinity, do: run.switches - 1, else: run.switches),
          last: who,
          sleep: sleep
      })
    end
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
      0 -> if settled?(run.requests), do: run, else: :erlang.yield() && drained(run)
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
           DateTime NaiveDateTime Calendar Calendar.ISO)a
        |> Enum.map(&Module.concat([&1]))
        |> Kernel.++([:lists, :maps, :binary, :math, :unicode, :string, :proplists, :queue, :sets, :gb_trees, :gb_sets, :orddict, :ordsets, :crypto, :erlang] ++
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
    NaiveDateTime => [:utc_now, :local_now]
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
  or its answer after it landed, or held up past the server's timeout and land later, or land twice (`Explore.ask/3`);
  the server hears each it isn't answered as `OneCore.Edge.Unreachable`.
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

  @doc "Every key that starts with `prefix`, listed with no step, for a rule to look at."
  def list_all(prefix), do: for([key] <- :ets.match(__MODULE__, {{:blob, :"$1"}, :_, :_, :_}), String.starts_with?(key, prefix), do: key)

  @doc "What's at `key`, read with no step, for a rule to look at."
  def get(key) do
    case :ets.lookup(__MODULE__, {:blob, key}) do
      [{_, data, _tag, _id}] -> data
      [] -> nil
    end
  end

  defp tag, do: :ets.update_counter(__MODULE__, :tag, 1)

  defp step(label, key), do: Explore.step(called(label, key), {touches(label), key})

  defp called(label, key), do: "#{label} #{key |> String.split("/") |> Enum.take(-2) |> Enum.join("/") |> String.replace(~r/([0-9a-f]{8})[0-9a-f]{56}/, "\\1…")}"
  defp touches(label), do: %{"read" => :read, "list" => :list}[label] || :write

  # A change sent across the internet, which may be lost, held up or sent twice on the way.
  defp sent(label, key, made) do
    case Explore.ask(called(label, key), {touches(label), key}, made) do
      {:ok, answer} -> answer
      :timeout -> raise(OneCore.Edge.Unreachable, "the bucket didn't answer in time")
    end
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
  def remove(_, key), do: sent("remove", key, fn -> :ets.delete(__MODULE__, {:blob, key}) && :ok end)

  @impl true
  def list(_, prefix) do
    step("list", prefix)
    list_all(prefix)
  end

  @impl true
  # A listing gives each blob's tag with its key, in the same step, as S3's ListObjectsV2 gives its ETag.
  def list_tagged(_, prefix) do
    step("list", prefix)
    for key <- list_all(prefix), [{_, _data, tag, _id}] <- [:ets.lookup(__MODULE__, {:blob, key})], do: {key, tag}
  end
  @impl true
  def folders(_, _prefix), do: []
  @impl true
  def size(_, key), do: with({:ok, data, _} <- read(nil, key), do: {:ok, byte_size(data)})
  @impl true
  def link(_, _key, _mode, _filename), do: raise("The explorer's bucket hands out no links")
end

defmodule Explore.Database do
  @moduledoc """
  An app's database for the explorer, as `d1.ts` is D1 for `explore.ts`: SQLite in memory (exqlite, which a check
  installs), answering as `Database` does, where a transaction is one step and is committed whole or, cut short, not at
  all (https://www.sqlite.org/lang_transaction.html). It's one database, so one transaction runs at a time, as one
  server holds a database's lease, and a transaction touches no blob.
  """

  @doc "Empties it."
  def start do
    if :ets.whereis(__MODULE__) != :undefined, do: :ets.delete(__MODULE__)
    :ets.new(__MODULE__, [:named_table, :public])
    {:ok, db} = Exqlite.Sqlite3.open(":memory:")
    :ets.insert(__MODULE__, {:db, db})
  end

  @doc "Runs `fun` with the database in a transaction, after the statements of `schema` it hasn't run, as `Database.transaction/3`."
  def transaction(_call, schema, fun) do
    Explore.step("transaction", {:write, {__MODULE__}})
    [{:db, db}] = :ets.lookup(__MODULE__, :db)
    # A transaction whose process was stopped partway, through a link to one cut short, never ended: it's rolled back,
    # as SQLite does one whose connection closed.
    if Exqlite.Sqlite3.transaction_status(db) == {:ok, :transaction}, do: query(db, "rollback")
    [%{"user_version" => ran}] = query(db, "pragma user_version")
    for statement <- Enum.drop(schema, ran), do: query(db, statement)
    query(db, "pragma user_version = #{length(schema)}")
    query(db, "begin")

    try do
      result = fun.(db)
      query(db, "commit")
      result
    catch
      kind, why ->
        query(db, "rollback")
        :erlang.raise(kind, why, __STACKTRACE__)
    end
  end

  @doc "The rows `sql` gives, each a map by column, with no step, as `Database.query/3`; a rule reads with `db` nil."
  def query(db, sql, values \\ []) do
    db = db || :ets.lookup_element(__MODULE__, :db, 2)
    {:ok, statement} = Exqlite.Sqlite3.prepare(db, sql)
    :ok = Exqlite.Sqlite3.bind(statement, values)
    {:ok, columns} = Exqlite.Sqlite3.columns(db, statement)
    {:ok, rows} = Exqlite.Sqlite3.fetch_all(db, statement)
    Exqlite.Sqlite3.release(db, statement)
    for row <- rows, do: Map.new(Enum.zip(columns, row))
  end
end
