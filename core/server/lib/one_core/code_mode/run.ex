defmodule OneCore.CodeMode.Run do
  @moduledoc pure: true
  @moduledoc """
  A run of one code mode script, `codemode_run` (`OneCore.CodeMode`), as plain functions: handed what the process
  running it heard, and the time, `step/2` gives the run after it and what to do. Checked in every order the messages
  it hears may come in (`core/server/checks/code_mode.exs`).

  It's `running`, then `stopping`, then `stopped`. It's stopped only once each call it started has answered or ended,
  and each of their processes' exits has come: they're linked to it, and an exit it no longer traps would leak into
  its caller's mailbox, or stop the caller where it was killed.
  """

  defstruct codemode_run: :running, calls: %{}, linked: MapSet.new(), ended: [], result: nil, exit: nil, until: nil

  @doc """
  The run after `event`, and what to do, in order. Events: `{:runner, message}`, what its runner told
  (`OneCore.CodeMode.Runner`); `{:started, ref, pid, id, name, call}`, a call begun as `{:start, id, name, input}` asked;
  `{:answered, ref, result, stopped}`, a call's answer, and whether it stopped at its cancel; `{:down, ref, why}`, a
  call's process ended without answering; `{:exit, pid, why}`, a linked process's exit; `{:cancelled, now, grace}`
  and `{:gone, id}`, its call cancelled, with how long it has before it's stopped outright, or its caller gone
  (`OneCore.Call.State`); and `{:timeout, now}`, once `timeout/2` has passed. What to do: `{:start, id, name, input}`, `{:reply, json}` to the runner, `:stop_runner`,
  `{:cancel, call, why}`, `{:finish, call}`, `{:demonitor, ref}`, `{:kill, pid}`, and last `{:return, {done, text}}` or
  `{:exit, why}`.
  """
  def step(%__MODULE__{codemode_run: :running} = run, {:runner, {:call, line}}) do
    %{"call" => id, "name" => name} = request = JSON.decode!(line)
    {run, [{:start, id, name, request["input"]}]}
  end

  def step(%__MODULE__{codemode_run: :running} = run, {:runner, {:done, ok, text}}),
    do: stopping(run, {if(ok, do: :ok, else: :error), text}, nil)

  def step(%__MODULE__{codemode_run: :running} = run, {:runner, {:exit, why}}),
    do: stopping(run, {:error, "The script stopped without an answer: " <> why}, nil)

  # What its runner says once it's stopping, which nothing hears now.
  def step(run, {:runner, _message}), do: {run, []}

  def step(run, {:started, ref, pid, id, name, call}) do
    {%{run | calls: Map.put(run.calls, ref, %{id: id, name: name, call: call, pid: pid}), linked: MapSet.put(run.linked, pid)}, []}
  end

  def step(%__MODULE__{codemode_run: :running} = run, {:answered, ref, result, _stopped}) do
    reply = {:reply, JSON.encode!(Map.put(result, :reply, run.calls[ref].id))}
    ended(run, ref, :finished, [{:demonitor, ref}, reply])
  end

  # How each ended is what it gave: one with its answer finished, however late it was cancelled.
  def step(run, {:answered, ref, _result, stopped}), do: ended(run, ref, if(stopped, do: :cancelled, else: :finished), [{:demonitor, ref}])

  # A call whose process ended without answering, as one does when a process it's linked to crashes, failed: the
  # script's call throws why, and the run goes on.
  def step(%__MODULE__{codemode_run: :running} = run, {:down, ref, why}) do
    %{call: call, id: id} = run.calls[ref]
    reply = {:reply, JSON.encode!(%{error: "It ended without an answer: " <> why, reply: id})}
    ended(run, ref, :unanswered, [{:finish, call}, reply])
  end

  def step(run, {:down, ref, _why}), do: ended(run, ref, :unanswered, [{:finish, run.calls[ref].call}])

  def step(run, {:exit, pid, why}) do
    cond do
      MapSet.member?(run.linked, pid) -> stopped(%{run | linked: MapSet.delete(run.linked, pid)}, [])
      # What started it is stopping, and it stops with it, once its calls have.
      run.codemode_run == :running -> stopping(%{run | exit: why}, {:error, "It was stopped."}, nil)
      true -> {%{run | exit: run.exit || why}, []}
    end
  end

  # Its own process is stopped outright once its grace is over, so it gives its calls a little less.
  def step(run, {:cancelled, now, grace}) do
    until = now + grace - 1_000

    case run.codemode_run do
      :running -> stopping(run, {:error, "It was cancelled."}, until)
      _ -> {%{run | until: min(run.until || until, until)}, []}
    end
  end

  # Its caller went away (`OneCore.Call.State.gone/1`), which is its being cancelled.
  def step(run, {:gone, id}), do: {run, [{:cancel, id, "Its caller went away."}]}

  # What hasn't ended by the time the run has to is stopped outright.
  def step(%__MODULE__{codemode_run: :stopping} = run, {:timeout, _now}),
    do: {%{run | until: nil}, for({_ref, %{pid: pid}} <- run.calls, do: {:kill, pid})}

  @doc "How long the run waits for what it hears next, in milliseconds, by `now`: until it has to end, if it does."
  def timeout(%__MODULE__{until: nil}, _now), do: :infinity
  def timeout(%__MODULE__{until: until}, now), do: max(until - now, 0)

  # Stopping: the runner is stopped, so the script calls nothing more, and each call still in flight is cancelled and
  # awaited, until `until` if the run has to end by then.
  defp stopping(run, result, until) do
    cancels = for {_ref, %{call: call}} <- run.calls, do: {:cancel, call, "The script it was called from stopped."}
    stopped(%{run | codemode_run: :stopping, result: result, until: until}, [:stop_runner | cancels])
  end

  defp ended(run, ref, how, actions) do
    {%{name: name}, calls} = Map.pop(run.calls, ref)
    stopped(%{run | calls: calls, ended: [{name, how} | run.ended]}, actions)
  end

  # Stopped: nothing it started is left, and it says which of its calls finished and which were cancelled.
  defp stopped(%__MODULE__{codemode_run: :stopping, calls: calls, linked: linked} = run, actions)
       when map_size(calls) == 0 do
    if MapSet.size(linked) == 0 do
      {done, text} = run.result
      last = if run.exit, do: {:exit, run.exit}, else: {:return, {done, text <> said(Enum.reverse(run.ended))}}
      {%{run | codemode_run: :stopped}, actions ++ [last]}
    else
      {run, actions}
    end
  end

  defp stopped(run, actions), do: {run, actions}

  defp said([]), do: ""

  # Each tool once, with how many times it was called where that's more than once.
  defp said(ended) do
    names = fn how ->
      case for({name, ^how} <- ended, do: name) do
        [] ->
          "none"

        names ->
          Enum.map_join(Enum.frequencies(names), ", ", fn
            {name, 1} -> name
            {name, times} -> "#{name} ×#{times}"
          end)
      end
    end

    unanswered =
      if List.keymember?(ended, :unanswered, 1),
        do: " Ended without answering, so they may or may not have been done: #{names.(:unanswered)}.",
        else: ""

    "\n\nCalls finished: #{names.(:finished)}. Cancelled, as the script stopped first: #{names.(:cancelled)}." <>
      unanswered
  end
end
