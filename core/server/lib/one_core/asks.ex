defmodule OneCore.Asks do
  @moduledoc """
  What this server asks of others, and the calls it makes by itself (its scheduled jobs' and timers'), in processes of
  their own under the `Task.Supervisor` of this name (`OneCore.Application`), which a server stopping waits for
  (`drain/1`), and the one way to ask several at once: `each/3`.

  A target that missed its deadline isn't asked for a while (`@first`), as a circuit breaker opens, and its part fails
  at once. Then one ask is let through with its full deadline, as a breaker half-opens: if it misses that too, it isn't
  asked for twice as long as before, up to `@most`. Anything it answers closes it, a call with no deadline too. A
  half-open ask once had a second (PTC, 1 Dec): a busy server that answers in two missed it every time, so it was
  never asked for minutes on end while it answered other calls, and a call it alone could run failed unasked. A
  machine that's connected but too slow to answer, as the Surface was, cost every call that asked every server its
  full wait, each time (1,304 times in 6 days), and one that hung, as PTC's systems server did (30 Nov), still cost
  every call a second, and one in each minute its full eight, ~100 times a minute on each server.
  """
  require Logger

  # How long each has to answer `each/3`, in milliseconds, unless it says otherwise: short of the ten seconds an app
  # has to answer a hook (`OneCore.Hooks.within/3`), so a hook that asks several still has what the others said when
  # one doesn't.
  @deadline 8_000

  # How long a target that missed its deadline isn't asked after it missed, in milliseconds, at first and at most, as a
  # server restarting is back within a minute or two.
  @first 15_000
  @most 120_000

  @doc "Makes the table of when each target last missed its deadline. Whatever calls this owns it."
  def table, do: :ets.new(__MODULE__, [:named_table, :public, write_concurrency: true])

  @doc """
  Asks each of `targets` (servers, devices, apps) at once, by calling `ask` with it, each under its own deadline of
  `deadline` milliseconds, eight seconds unless given, as `Promise.allSettled` does, in this call's trace, but one that
  missed its deadline lately as `within/3` says. Gives `{answers, failed}`: what each that answered gave, as
  `{target, answer}` in the order of `targets`, and why each that didn't couldn't, by target: it raised or exited,
  didn't answer in time and was stopped, or wasn't asked as it missed lately. One that doesn't answer takes away only
  its own part, and none keeps the caller past its deadline.
  """
  def each(targets, ask, deadline \\ @deadline) do
    {trace, call} = {OpenTelemetry.Ctx.get_current(), OneCore.Call.State.id()}
    began = System.monotonic_time(:millisecond)

    asked = fn target ->
      OpenTelemetry.Ctx.attach(trace)
      OneCore.Call.State.follow(call)

      try do
        {:ok, ask.(target)}
      rescue
        problem -> {:error, Exception.message(problem)}
      catch
        kind, reason -> {:error, Exception.format_banner(kind, reason)}
      end
    end

    asking =
      for target <- targets do
        missed = missed(target)

        case within(missed, deadline, began) do
          {:skip, _in} = skip -> {target, missed, skip, nil}
          within -> {target, missed, within, Task.Supervisor.async_nolink(__MODULE__, fn -> asked.(target) end)}
        end
      end

    results =
      for {target, missed, within, task} <- asking do
        result =
          if task do
            left = max(began + within - System.monotonic_time(:millisecond), 0)
            result = Task.yield(task, left) || Task.shutdown(task, :brutal_kill) || {:exit, :timeout}
            keep(target, next(missed, if(result == {:exit, :timeout}, do: :missed, else: :answered), began))
            result
          end

        {target, within, result}
      end

    answers = for {target, _within, {:ok, {:ok, answer}}} <- results, do: {target, answer}
    failed = for {target, within, result} <- results, why = why(result, within), into: %{}, do: {target, why}

    for {target, within, result} <- results,
        result != nil,
        why = why(result, within),
        do: Logger.warning("Asking #{inspect(target)} failed: #{why}")

    {answers, failed}
  end

  @doc """
  Waits for every process under this supervisor to end, those started meanwhile too, until `until` by the monotonic
  clock, in milliseconds, as a server stopping does once it has answered what it took (`OneCore.Application.prep_stop/1`):
  a scheduled job's call cut as its server stopped was made again only at the job's next time, and a hook's asks failed.
  Gives how many hadn't ended by then.
  """
  def drain(until), do: Task.async(fn -> drained(until) end) |> Task.await(:infinity)

  # In a process of its own, so the monitors' messages are its alone.
  defp drained(until) do
    case Task.Supervisor.children(__MODULE__) do
      [] ->
        0

      running ->
        Enum.each(running, &Process.monitor/1)

        receive do
          {:DOWN, _ref, :process, _pid, _why} -> drained(until)
        after
          max(until - System.monotonic_time(:millisecond), 0) -> length(Task.Supervisor.children(__MODULE__))
        end
    end
  end

  @doc """
  The deadline a target has at `now`, of `deadline` it's given, where it last `missed` (`{at, wait}`: it isn't asked
  for `wait` milliseconds after `at`), or `nil` for not lately: `{:skip, in}` where it isn't asked, and is in `in`.
  """
  def within(nil, deadline, _now), do: deadline

  def within({at, wait}, deadline, now),
    do: if(now - at < wait, do: {:skip, at + wait - now}, else: deadline)

  @doc "Whether `target` isn't asked at `now`, as it missed lately (`within/3`)."
  def skipped?(target, now), do: match?({:skip, _in}, within(missed(target), 0, now))

  @doc "What a target that `missed` as `within/3` has it, asked at `now`, has missed after it `:missed` or `:answered`."
  def next(_missed, :answered, _now), do: nil
  def next(nil, :missed, now), do: {now, @first}
  def next({_at, wait}, :missed, now), do: {now, min(wait * 2, @most)}

  @doc """
  When `target` last missed its deadline, as `within/3` takes it, or `nil` for not lately: a server that missed one
  here, as one that was passed a call (`OneCore.Call`), isn't asked anything else either.
  """
  def missed(target) do
    case :ets.lookup(__MODULE__, target) do
      [{_target, missed}] -> missed
      [] -> nil
    end
  end

  @doc "Notes what `target`, asked at `now`, did: `:missed` its deadline, `:answered`, or `nil` for neither (`next/3`)."
  def noted(_target, nil, _now), do: :ok
  def noted(target, outcome, now), do: keep(target, next(missed(target), outcome, now))

  defp keep(target, nil), do: :ets.delete(__MODULE__, target)
  defp keep(target, missed), do: :ets.insert(__MODULE__, {target, missed})

  defp why({:ok, {:ok, _answer}}, _within), do: nil
  defp why({:ok, {:error, why}}, _within), do: why
  defp why({:exit, :timeout}, within), do: "didn't answer within #{div(within, 1000)} seconds"
  defp why({:exit, reason}, _within), do: Exception.format_exit(reason)
  defp why(nil, {:skip, in_}), do: "it didn't answer lately, so it's asked again in #{div(in_ + 999, 1000)} s"
end
