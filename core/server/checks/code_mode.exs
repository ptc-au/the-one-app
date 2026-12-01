# A code mode script's run, in every order what it hears may come in: `elixir core/server/checks/code_mode.exs`.
#
# `OneCore.CodeMode.Run.step/2` is run, unchanged, as `OneCore.CodeMode` runs it, for a script that makes up to two
# calls and ends or stops, each call answering or its process crashing, before or after it's cancelled, and its caller
# cancelling it, going away or stopping, at any point. What may come in which order is what Erlang promises and no more
# (`assumptions` below). After each, it must keep what its caller relies on:
# - it ends, whatever comes in which order: nothing it waits for never comes;
# - once it ended, nothing of a process it started is still to come: no answer, no `DOWN` and no exit, which would
#   leak into its caller's mailbox, or stop the caller where the process was killed and the caller doesn't trap exits;
# - it ended each call it started, each once, and answered each of the script's calls at most once.
root = Path.expand("../../..", __DIR__)
Code.require_file("core/server/lib/one_core/code_mode/run.ex", root)
alias OneCore.CodeMode.Run

# What the run relies on from outside its own code, each with the doc that states it. Anything else (which of two
# processes' messages comes first; whether a call's process sends its `DOWN` or its exit first) is the environment's
# choice, which every order below takes.
_assumptions = [
  %{
    id: "signal-order",
    says: "Signals from one process to another arrive in the order they were sent.",
    doc: "https://www.erlang.org/doc/system/ref_man_processes.html#signal-delivery",
    rules_out: "a call's process's exit or `DOWN` arriving before the answer it sent before it ended"
  },
  %{
    id: "link-exit",
    says: "A process that ends sends an exit signal to each process linked to it, which one that traps exits receives as {:EXIT, pid, why}.",
    doc: "https://www.erlang.org/doc/system/ref_man_processes.html#receiving-exit-signals",
    rules_out: "a call's process ending with no exit coming"
  },
  %{
    id: "demonitor-flush",
    says: "Process.demonitor(ref, [:flush]) removes the monitor's {_, ref, _, _, _} message, if any, so none comes after it.",
    doc: "https://hexdocs.pm/elixir/Process.html#demonitor/2",
    rules_out: "a call's `DOWN` coming once its answer was heard"
  },
  %{
    id: "runner-stop",
    says: "A stopped runner says nothing more (`OneCore.CodeMode.Runner.stop/1`).",
    doc: "core/server/lib/one_core/code_mode/runner.ex",
    rules_out: "a call the script makes once the run is stopping"
  }
]

line = fn n -> JSON.encode!(%{call: "c#{n}", name: "tool#{n}", input: %{}}) end

# A world: the run, what its runner has still to say, each call's process (`working`, or what it has still to send,
# in no order), what its caller may still do, and what was done.
world = fn calls, ending ->
  %{
    run: struct(Run),
    runner: Enum.map(1..calls//1, &{:call, line.(&1)}) ++ [ending],
    tasks: %{},
    caller: [:cancelled, :gone, :exit],
    replies: %{},
    started: 0,
    ended: nil,
    trace: []
  }
end

# Does what the run said to do, as `OneCore.CodeMode` does.
did = fn
  {:start, id, name, _input}, w ->
    n = w.started + 1
    {run, []} = Run.step(w.run, {:started, {:ref, n}, {:pid, n}, id, name, {:call, n}})
    %{w | run: run, started: n, tasks: Map.put(w.tasks, {:pid, n}, %{ref: {:ref, n}, at: :working, pending: [], cancelled: false})}

  {:reply, json}, w ->
    %{w | replies: Map.update(w.replies, JSON.decode!(json)["reply"], 1, &(&1 + 1))}

  :stop_runner, w ->
    %{w | runner: []}

  {:cancel, {:call, n}, _why}, w ->
    %{w | tasks: Map.update!(w.tasks, {:pid, n}, &%{&1 | cancelled: true})}

  {:cancel, _own, _why}, w ->
    w

  {:finish, _call}, w ->
    w

  {:demonitor, {:ref, n}}, w ->
    %{w | tasks: Map.update!(w.tasks, {:pid, n}, &%{&1 | pending: &1.pending -- [:down]})}

  {:kill, pid}, w ->
    case w.tasks[pid] do
      %{at: :working} = task -> %{w | tasks: Map.put(w.tasks, pid, %{task | at: :ended, pending: [:down, :exit]})}
      _ -> w
    end

  {last, _}, w when last in [:return, :exit] ->
    %{w | ended: last}
end

# What comes in next, each as the environment may choose it: the runner's next word, a call answering or crashing, one
# of what a call's process has still to send, the caller cancelling, going away or stopping, or the time it has to end
# by passing.
moves = fn w ->
  runner = with([next | _] <- w.runner, do: [{:runner, next}], else: (_ -> []))

  tasks =
    for {pid, task} <- w.tasks, move <- (if task.at == :working, do: [{:answer, pid, false}, {:crash, pid}] ++ if(task.cancelled, do: [{:answer, pid, true}], else: []), else: []) ++ for(signal <- task.pending, do: {signal, pid}),
        do: move

  caller = w.caller
  timeout = if Run.timeout(w.run, 0) != :infinity, do: [:timeout], else: []
  runner ++ tasks ++ caller ++ timeout
end

# The world after `move`, with what the run heard of it.
moved = fn w, move ->
  {w, event} =
    case move do
      {:runner, said} -> {%{w | runner: tl(w.runner)}, {:runner, said}}
      {:answer, pid, stopped} -> {put_in(w.tasks[pid], %{w.tasks[pid] | at: :ended, pending: [:exit, :down]}), {:answered, w.tasks[pid].ref, %{ok: 1}, stopped}}
      {:crash, pid} -> {put_in(w.tasks[pid], %{w.tasks[pid] | at: :ended, pending: [:down, :exit]}), nil}
      {:down, pid} -> {update_in(w.tasks[pid].pending, &(&1 -- [:down])), {:down, w.tasks[pid].ref, "crashed"}}
      {:exit, pid} -> {update_in(w.tasks[pid].pending, &(&1 -- [:exit])), {:exit, pid, :normal}}
      :cancelled -> {%{w | caller: w.caller -- [:cancelled]}, {:cancelled, 0, 5_000}}
      :gone -> {%{w | caller: w.caller -- [:gone]}, {:gone, :own}}
      :exit -> {%{w | caller: w.caller -- [:exit]}, {:exit, :parent, :shutdown}}
      :timeout -> {w, {:timeout, 0}}
    end

  w = %{w | trace: [inspect(move) | w.trace]}

  # A `DOWN` of a call the run no longer has stays in its caller's mailbox: it hears nothing of it.
  heard? =
    case event do
      nil -> false
      {:down, ref, _} -> Enum.any?(w.run.calls, fn {r, _} -> r == ref end)
      {:runner, _} -> w.run.codemode_run != :stopped
      _ -> true
    end

  if heard? do
    {run, actions} = Run.step(w.run, event)
    Enum.reduce(actions, %{w | run: run}, did)
  else
    w
  end
end

# What it broke of what its caller relies on, or nil.
broke = fn w ->
  cond do
    id = Enum.find_value(w.replies, fn {id, n} -> if n > 1, do: id end) ->
      "it answered the script's call #{id} #{w.replies[id]} times"

    w.ended == nil and moves.(w) == [] ->
      "it never ends: nothing it waits for is still to come"

    w.ended && Enum.any?(w.tasks, fn {_pid, task} -> task.at == :working end) ->
      "it ended while a call it started was still working"

    w.ended && Enum.any?(w.tasks, fn {_pid, task} -> task.pending != [] end) ->
      {pid, task} = Enum.find(w.tasks, fn {_pid, task} -> task.pending != [] end)
      "it ended with #{inspect(task.pending)} of #{inspect(pid)} still to come, into its caller's mailbox"

    w.ended == :return and length(w.run.ended) != w.started ->
      "it ended #{length(w.run.ended)} of the #{w.started} calls it started"

    true ->
      nil
  end
end

# Every order, depth first, until it ends (and then what may still come is checked) or a broken invariant.
explore = fn explore, w ->
  case broke.(w) do
    nil when w.ended != nil -> {1, nil}
    nil -> Enum.reduce_while(moves.(w), {0, nil}, fn move, {n, nil} ->
             case explore.(explore, moved.(w, move)) do
               {m, nil} -> {:cont, {n + m, nil}}
               {m, found} -> {:halt, {n + m, found}}
             end
           end)
    why -> {1, {why, Enum.reverse(w.trace)}}
  end
end

failed =
  for calls <- 0..2, ending <- [{:done, true, "42"}, {:exit, "out of memory"}], reduce: false do
    failed ->
      {orders, found} = explore.(explore, world.(calls, ending))
      name = "a script making #{calls} call(s) that #{if elem(ending, 0) == :done, do: "ends", else: "stops without an answer"}"

      case found do
        nil ->
          IO.puts("ok     #{name}: #{orders} orders")
          failed

        {why, trace} ->
          IO.puts("BROKEN #{name}: #{why}\n  counterexample:\n    #{Enum.join(trace, "\n    ")}\n")
          true
      end
  end

System.halt(if failed, do: 1, else: 0)
