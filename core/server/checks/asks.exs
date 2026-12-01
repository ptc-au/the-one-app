# How a server asks a target that missed its deadline, in every interleaving: `elixir core/server/checks/asks.exs`.
#
# `OneCore.Asks.within/3` and `next/3` are run, unchanged, for every run of up to 7 calls that each ask one target,
# that many seconds apart, while it's down from the start, back after 30 s or 200 s, or never back: one that's down
# misses its deadline, and one that's up answers, at once or in 1.5 s, as a busy server does, which misses a deadline
# shorter than that. Of each run:
# - it backs off: after k misses in a row, it's asked again no sooner than 15 s × 2^(k-1), or 2 min from then on,
#   after the last, so one that hung costs calls a wait that often at most, not each of them;
# - it isn't forgotten: it's left unasked only within 2 min of its last miss, so one that's back is asked again;
# - once it answers, the next call gives it its full deadline;
# - once it's back, every call that asks it is answered, a busy one's too.
# The mutant before this, a short deadline for a minute after a miss, violates the first, and the code before, a
# half-open ask with 1 s (PTC, 1 Dec: a busy server was left unasked for minutes), the last; each must be killed.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/asks.ex", root)

deadline = 8_000

# The mutant: 1 s for a minute after it missed its full deadline, then the full deadline again.
before = %{
  within: fn
    nil, deadline, _now -> deadline
    {at, _}, deadline, now -> if now - at < 60_000, do: min(deadline, 1_000), else: deadline
  end,
  next: fn
    _missed, :answered, _now, _full -> nil
    _missed, :missed, now, true -> {now, nil}
    missed, :missed, _now, false -> missed
  end
}

# The code before: a half-open ask has a second.
short = %{
  within: fn
    nil, deadline, _now -> deadline
    {at, wait}, deadline, now -> if now - at < wait, do: {:skip, at + wait - now}, else: min(deadline, 1_000)
  end,
  next: fn missed, outcome, at, _full -> OneCore.Asks.next(missed, outcome, at) end
}

now = %{
  within: &OneCore.Asks.within/3,
  next: fn missed, outcome, at, _full -> OneCore.Asks.next(missed, outcome, at) end
}

gaps = [500, 5_000, 20_000, 70_000]
backs = [30_000, 200_000, nil]
# How long the target takes to answer once it's back: at once, or as a busy server does.
tooks = [200, 1_500]

runs = fn ->
  Enum.reduce(1..7, [[]], fn _, runs -> for run <- runs, gap <- gaps, do: [gap | run] end)
end

# Each call of a run, as `{at, asked, outcome}`: `asked` is its deadline or `{:skip, in}`.
play = fn rules, gaps, back, took ->
  {calls, _missed, _at} =
    Enum.reduce(gaps, {[], nil, 0}, fn gap, {calls, missed, at} ->
      at = at + gap

      case rules.within.(missed, deadline, at) do
        {:skip, _} = skip ->
          {[{at, skip, nil} | calls], missed, at}

        within ->
          outcome = if back == nil or at < back or took > within, do: :missed, else: :answered
          {[{at, within, outcome} | calls], rules.next.(missed, outcome, at, within == deadline), at}
      end
    end)

  Enum.reverse(calls)
end

broken = fn calls, back ->
  asked = Enum.reject(calls, &match?({_, {:skip, _}, _}, &1))

  backs_off =
    asked
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.reduce_while(0, fn [{at, _, outcome}, {next, _, _}], misses ->
      misses = if outcome == :missed, do: misses + 1, else: 0
      least = if misses > 0, do: min(15_000 * Integer.pow(2, misses - 1), 120_000), else: 0

      if next - at < least,
        do: {:halt, "asked again #{next - at} ms after #{misses} misses in a row"},
        else: {:cont, misses}
    end)

  last_miss = fn at ->
    Enum.filter(asked, fn {asked_at, _, outcome} -> asked_at < at and outcome == :missed end) |> List.last()
  end

  forgotten =
    Enum.find_value(calls, fn
      {at, {:skip, _}, _} ->
        if (miss = last_miss.(at)) == nil or at - elem(miss, 0) >= 120_000,
          do: "left unasked #{at} ms in, 2 min or more after its last miss"

      _ ->
        nil
    end)

  full =
    asked
    |> Enum.chunk_every(2, 1, :discard)
    |> Enum.find_value(fn [{_, _, outcome}, {at, within, _}] ->
      if outcome == :answered and within != deadline, do: "given #{within} ms at #{at}, after it answered"
    end)

  heard =
    Enum.find_value(asked, fn {at, within, outcome} ->
      if back != nil and at >= back and outcome == :missed, do: "missed at #{at} ms, given #{within} ms, though it's back"
    end)

  Enum.find([backs_off, forgotten, full, heard], &is_binary/1)
end

check = fn name, rules, must_be_killed ->
  found =
    Enum.find_value(runs.(), fn gaps ->
      Enum.find_value(for(back <- backs, took <- tooks, do: {back, took}), fn {back, took} ->
        if why = broken.(play.(rules, gaps, back, took), back), do: {why, gaps, {back, took}}
      end)
    end)

  count = length(runs.()) * length(backs) * length(tooks)

  case {found, must_be_killed} do
    {nil, false} ->
      IO.puts("ok     #{name}: #{count} runs")

    {{why, _, _}, true} ->
      IO.puts("ok     #{name}: killed as it must: #{why}")

    {nil, true} ->
      IO.puts("BROKEN #{name}: it must be killed, and wasn't")
      System.halt(1)

    {{why, gaps, back}, false} ->
      IO.puts("BROKEN #{name}: #{why}, calls #{inspect(gaps)} apart, back at #{inspect(back)}")
      System.halt(1)
  end
end

check.("a target that missed, as asked now", now, false)
check.("a target that missed, as asked before", before, true)
check.("a target that missed, with a half-open ask of 1 s", short, true)
