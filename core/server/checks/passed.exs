# Calls passed from one server to another while that one is slow, stuck, or restarts, in every interleaving:
# `elixir core/server/checks/passed.exs`.
#
# h2 passes calls, one after another, to h1, the server holding what they need (its database's lease, as `Database`
# passes a call to its holder), as `OneCore.Call` asks a server: the real `OneCore.Call.Deadline` gives each its
# deadline, with the real circuit breaker (`OneCore.Asks.within/3`, `next/3`), and h3 is the next ready server, or
# there's none, as where the network's servers that run an app are all but h1 off. Each
# call is a read (safe to ask again), or a write with or without an idempotency key (a Vault fetch from the web has
# none). For each call, h1 answers at once, answers late (after any deadline but a task's), is stuck (never answers,
# and may run it at any later time, as a call blocked on a lock does once it's let go), or restarts before or after it
# ran it. Of every run of up to 3 calls, each a kind and an h1, 1 or 20 s apart:
# - no call waits past its deadline (`deadline`), a read past its caller's: each ends with an answer, or saying it may
#   or may not have been done;
# - a write runs at most once, wherever (`at most once`): one that h2 gave up on, which h1 may yet run, isn't run
#   elsewhere, unless its key makes h1's late run do nothing (`OneCore.Writes`, which the bucket's conditional write
#   keeps to);
# - a read h1 didn't answer in time is answered by h3 (`next server`);
# - a call answered as done was done (`honest`);
# - h1 isn't asked within 15 s of missing a deadline (`breaker`), where h3 is there to run it;
# - h1 isn't skipped for having restarted (`restarted`): only a missed deadline says it's slow, and one that went away
#   is back once it's ready, as a server restarting for a release is (2-3 Dec, dig F2);
# - where h3 isn't, h1 is asked, so no call fails with no server asked (`asked`), as Permissions' did (PTC, 1 Dec),
#   and a database's lease holder that's passed a call alone (`OneCore.Call`'s `asks/7`, 2-3 Dec, dig D).
# The code before (a write passed on had no deadline) and each mutant must be killed, or this check can't tell.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
Code.require_file("core/server/lib/one_core/asks.ex", root)
Code.require_file("core/server/lib/one_core/call/deadline.ex", root)
alias OneCore.{Asks, Call.Deadline}

# How long a write is waited for elsewhere (`OneCore.Writes.awaited/0`), and the deadline `Database` gives a read it
# passes its lease's holder (`@reach`).
awaited = 30_000
reach = 4_000

# What h1 does with a call it's asked, by how long it takes to answer, if ever (`:never`), and whether it runs it.
h1 = %{
  prompt: %{took: 200, runs: :yes},
  late: %{took: 40_000, runs: :yes},
  stuck: %{took: :never, runs: :later},
  restarts_before: %{took: {:stopped, 100}, runs: :no},
  restarts_after: %{took: {:stopped, 100}, runs: :yes}
}

# The rules h2 decides by: the real ones, the code before, and mutants.
real = %{
  deadline: &Deadline.deadline/3,
  heard: &Deadline.heard/1,
  late_write: :may_have,
  unskipped: true
}

rules = [
  {"as now", real, false},
  {"before: a write passed on has no deadline",
   %{real | deadline: fn :once, _breaker, _awaited -> :infinity; kind, breaker, awaited -> Deadline.deadline(kind, breaker, awaited) end}, true},
  {"mutant: the breaker never skips",
   %{real | deadline: fn kind, breaker, awaited -> Deadline.deadline(kind, if(match?({:skip, _}, breaker), do: reach, else: breaker), awaited) end}, true},
  {"mutant: a late answer counts as answered", %{real | heard: fn _ -> :answered end}, true},
  {"before: a restart counts as a missed deadline", %{real | heard: fn :stopped -> :missed; response -> Deadline.heard(response) end}, true},
  {"before: a call only h1 could run fails unasked while its breaker's open", %{real | unskipped: false}, true},
  {"mutant: a write h1 was late with is run on h3", %{real | late_write: :run_elsewhere}, true},
  {"mutant: a read's deadline is a write's", %{real | deadline: fn :again, breaker, awaited -> Deadline.deadline(:once, breaker, awaited); kind, breaker, awaited -> Deadline.deadline(kind, breaker, awaited) end}, true}
]

# One call of `kind` from h2 at `now`, h1 doing `does`, h1's breaker state `missed`, `h3` whether there's another
# server to run it: what happened, and the breaker after.
call = fn rules, kind, does, now, missed, h3 ->
  # A read is safe to ask again, and a write with a key too; one without isn't.
  again = kind in [:read, :keyed]
  within = if kind == :read, do: reach, else: :infinity
  kind_of = if(again, do: :again, else: :once)
  deadline = rules.deadline.(kind_of, Asks.within(missed, within, now), awaited)
  # Where the breaker skips h1 and no other server runs it, h1 is asked after all, as though it hadn't missed
  # (`OneCore.Call`'s `ask_each/5`).
  deadline = if deadline == :skip and not h3 and rules.unskipped, do: rules.deadline.(kind_of, Asks.within(nil, within, now), awaited), else: deadline
  behaviour = h1[does]

  case deadline do
    :skip when h3 ->
      # Not asked: h3 runs it.
      {%{kind: kind, at: now, h3: h3, asked_h1: false, waited: 0, ended: {:ok, :h3}, ran: [:h3]}, missed}

    :skip ->
      {%{kind: kind, at: now, h3: h3, asked_h1: false, waited: 0, ended: :unasked, ran: []}, missed}

    deadline ->
      {response, waited} =
        case behaviour.took do
          {:stopped, after_} -> {:stopped, after_}
          :never when deadline == :infinity -> {:hung, :infinity}
          :never -> {:late, deadline}
          took when deadline != :infinity and took > deadline -> {:late, deadline}
          took -> {{:ok, :h1}, took}
        end

      heard_at = now + if(waited == :infinity, do: 0, else: waited)
      heard = if response != :hung, do: rules.heard.(response)
      missed = if heard, do: Asks.next(missed, heard, heard_at), else: missed
      # Where h1 runs it: as it answers, never, or at any later time while it's stuck.
      h1_ran = if behaviour.runs in [:yes, :later], do: [:h1], else: []

      # A keyed write's key is claimed in the bucket by whichever runs it first, conditionally (`OneCore.Writes`): h1
      # claims it as it begins, so one it began is h1's, which h2 is told is still being done there, and one it hadn't
      # begun (stuck before it) is taken back by h2 and run on h3, h1 finding it claimed and doing nothing.
      ended =
        case response do
          {:ok, _} -> {:ok, :h1}
          :hung -> :hung
          _gone when kind == :keyed and behaviour.runs == :yes -> :may_have
          _gone when again and h3 -> {:ok, :h3}
          _gone when again -> :unanswered
          _gone when rules.late_write == :run_elsewhere and h3 -> {:ok, :h3}
          _gone -> :may_have
        end

      h1_ran = if kind == :keyed and ended == {:ok, :h3} and behaviour.runs == :later, do: [], else: h1_ran
      ran = h1_ran ++ if(ended == {:ok, :h3}, do: [:h3], else: [])
      {%{kind: kind, at: now, h3: h3, asked_h1: true, waited: waited, deadline: deadline, response: response, ended: ended, ran: ran}, missed}
  end
end

broken = fn calls ->
  misses = for %{asked_h1: true, response: :late, at: at, waited: waited} <- calls, do: at + waited

  Enum.find_value(calls, fn c ->
    cond do
      c.ended == :hung or (c.asked_h1 and c.waited != :infinity and c.waited > awaited) ->
        "deadline: a #{c.kind} at #{c.at} ms waited #{inspect(c.waited)} ms"

      c.kind == :read and c.asked_h1 and c.waited > reach ->
        "deadline: a read at #{c.at} ms waited #{c.waited} ms, past its caller's #{reach}"

      c.kind != :read and length(Enum.uniq(c.ran)) > 1 ->
        "at most once: a #{c.kind} write at #{c.at} ms ran on #{inspect(c.ran)}"

      c.ended == :unasked ->
        "asked: a #{c.kind} at #{c.at} ms failed with no server asked"

      not c.asked_h1 and not Enum.any?(misses, &(&1 <= c.at)) ->
        "restarted: h1 was skipped at #{c.at} ms, though it never missed a deadline"

      c.h3 and c.kind == :read and c.asked_h1 and c.response != {:ok, :h1} and c.ended != {:ok, :h3} ->
        "next server: a read at #{c.at} ms that h1 didn't answer ended #{inspect(c.ended)}"

      match?({:ok, _}, c.ended) and elem(c.ended, 1) not in c.ran ->
        "honest: a #{c.kind} at #{c.at} ms was answered as done by #{elem(c.ended, 1)}, which didn't run it"

      c.h3 and c.asked_h1 and Enum.any?(misses, &(&1 < c.at and c.at - &1 < 15_000)) ->
        "breaker: h1 was asked at #{c.at} ms, within 15 s of missing a deadline"

      true ->
        nil
    end
  end)
end

kinds = [:read, :keyed, :unkeyed]
gaps = [1_000, 20_000]
steps = for kind <- kinds, does <- Map.keys(h1), do: {kind, does}

runs = fn ->
  for gap <- gaps, h3 <- [true, false], a <- steps, b <- steps, c <- steps, do: {gap, h3, [a, b, c]}
end

failed =
  for {name, rules, must_be_killed} <- rules do
    {count, found} =
      Enum.reduce(runs.(), {0, nil}, fn {gap, h3, plan}, {count, found} ->
        {calls, _missed, _now} =
          Enum.reduce(plan, {[], nil, 0}, fn {kind, does}, {calls, missed, now} ->
            {result, missed} = call.(rules, kind, does, now, missed, h3)
            # The next call is `gap` after this one ended.
            ended_at = now + if(result.waited == :infinity, do: 0, else: result.waited)
            {calls ++ [result], missed, ended_at + gap}
          end)

        {count + 1, found || (broke = broken.(calls)) && {broke, gap, h3, plan}}
      end)

    case {found, must_be_killed} do
      {nil, false} -> IO.puts("ok     #{name}: #{count} runs") && false
      {{why, _, _, _}, true} -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't in #{count} runs") || true
      {{why, gap, h3, plan}, false} -> IO.puts("BROKEN #{name}: #{why}\n  calls #{gap} ms apart, h3 #{if h3, do: "there", else: "off"}: #{inspect(plan)}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
