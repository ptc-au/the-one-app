# GreptimeDB outliving its runtime, against every election after that runtime's last write: `elixir
# apps/greptimedb/server/checks/heartbeat.exs`.
#
# Server a runs GreptimeDB, and its lease began at `kept`, its last write naming it the leader that landed
# (`GreptimeDB.Leader.resume/3`, `save/4`). After that none of its writes lands, whether its runtime ended (at any
# moment after) or it only stopped reaching the blob. While it runs, it touches GreptimeDB's heartbeat every
# `heartbeat_interval/0`, at any phase, where `beats?/2` lets it. The shell beside GreptimeDB looks at the heartbeat
# every `heartbeat_checked/0`, at any phase, tells GreptimeDB to stop (SIGTERM) once it's older than
# `heartbeat_timeout/0`, and kills it (SIGKILL) at its first look `kill_after/0` after, by whole seconds, as `date +%s`
# and `stat -c %Y` read them (`GreptimeDB.Server.start/3`). How long GreptimeDB takes to stop once told is any time
# at all, as no doc bounds it; SIGKILL ends it, as nothing can catch it (`sigkill`, `checks/assumptions.exs`).
# Server b is elected at the first second the real election names it (`GreptimeDB.Leader.elect/3`), and starts once its
# wait is over (`waits/3`). Of every one:
# - `one writer`: GreptimeDB on a is gone before b starts its own, so the two never write the bucket at once;
# - `taken up`: where a's runtime ends while it renews its lease each minute, a runtime that takes over within 30 s finds
#   GreptimeDB still running, as a release's hand-over and a restart of `one serve run` take a few seconds.
# - `held`: while a's renewals land (`GreptimeDB.Leader.minute/2`, each within 60 s, as the blob's conditional write
#   does or fails), its heartbeat is touched however long its saves take, never ending or failing (4 Dec: two slow
#   flushes in a row stopped it, as the renewal waited on them).
# Each mutant must be killed, or this check can't tell; `before` is the code before GreptimeDB was fenced (3 Dec), which
# relied on GreptimeDB stopping within 25 s, and touched its heartbeat while its runtime ran, lease or none.
root = Path.expand("../../../..", __DIR__)
Code.require_file("apps/greptimedb/server/greptimedb/leader.ex", root)
alias GreptimeDB.Leader

real = %{
  interval: Leader.heartbeat_interval(),
  timeout: Leader.heartbeat_timeout(),
  checked: Leader.heartbeat_checked(),
  kill_after: Leader.kill_after(),
  beats?: &Leader.beats?/2
}

always = fn _kept, _now -> true end

rules = [
  {"as now", real, false},
  {"mutant: before, no SIGKILL and touched whatever the lease", %{real | kill_after: nil, beats?: always}, true},
  {"mutant: no SIGKILL", %{real | kill_after: nil}, true},
  {"mutant: touched whatever the lease", %{real | beats?: always}, true},
  {"mutant: killed 80 s after it's told to stop", %{real | kill_after: 80_000}, true},
  {"mutant: touched once a minute, as its save is", %{real | interval: 60_000}, true},
  {"mutant: a timeout shorter than a hand-over", %{real | timeout: 20_000}, true}
]

# The shell's first look at or after `time`, where it looks at `phase` and every `checked` after.
look = fn time, phase, checked -> time + rem(rem(phase - time, checked) + checked, checked) end

# When GreptimeDB on a is told to stop, and when it's killed (nil: never), where its heartbeat was last touched at
# `touched`.
stops = fn rules, touched, phase ->
  term =
    Stream.iterate(look.(touched, phase, rules.checked), &(&1 + rules.checked))
    |> Enum.find(fn now -> div(now, 1000) - div(touched, 1000) > div(rules.timeout, 1000) end)

  kill =
    rules.kill_after &&
      Stream.iterate(term + rules.checked, &(&1 + rules.checked))
      |> Enum.find(fn now -> div(now, 1000) - div(term, 1000) >= div(rules.kill_after, 1000) end)

  {term, kill}
end

# a's last touch: at `phase` and every `interval` after, until `ended` (nil: it runs on), while `beats?` lets it.
touched = fn rules, kept, ended, phase ->
  until = ended || kept + 600_000

  Stream.iterate(look.(kept - rules.interval, phase, rules.interval), &(&1 + rules.interval))
  |> Stream.take_while(&(&1 <= until))
  |> Enum.filter(&rules.beats?.(kept, &1))
  |> List.last()
end

# When b starts, elected at the first second the election names it, over a's blob with its lease at `kept`.
starts = fn kept ->
  was = %{"leader" => "a", "snapshot" => "s", "saved" => kept}

  Stream.iterate(kept, &(&1 + 1000))
  |> Enum.find_value(fn elected ->
    {blob, _} = Leader.elect(was, "b", elected)
    if blob["leader"] == "b", do: elected + Leader.waits(blob, "b", elected)
  end)
end

# ms since the epoch, as the blob's times are.
kept = 1_800_000_000_000
b_starts = starts.(kept)
halves = fn every -> 0..(every - 1)//500 end

failed =
  for {name, rules, must_be_killed} <- rules do
    one_writer =
      Enum.find_value([nil | Enum.to_list(0..300_000//1000)], fn after_kept ->
        ended = after_kept && kept + after_kept

        Enum.find_value(halves.(rules.interval), fn phase ->
          last = touched.(rules, kept, ended, kept + phase)

          Enum.find_value(halves.(rules.checked), fn look_phase ->
            {term, kill} = stops.(rules, last, kept + look_phase)

            if kill == nil or kill >= b_starts do
              runtime = if ended, do: "its runtime ended #{div(after_kept, 1000)} s after", else: "its runtime ran on"

              "one writer: a's lease began at 0 and #{runtime}; GreptimeDB was told to stop at " <>
                "#{div(term - kept, 1000)} s, " <>
                if(kill, do: "killed at #{div(kill - kept, 1000)} s", else: "and may run on") <>
                ", and b started at #{div(b_starts - kept, 1000)} s"
            end
          end)
        end)
      end)

    taken_up =
      Enum.find_value(0..75_000//1000, fn renewed_before ->
        ended = kept + renewed_before

        Enum.find_value(halves.(rules.interval), fn phase ->
          last = touched.(rules, kept, ended, kept + phase)

          Enum.find_value(halves.(rules.checked), fn look_phase ->
            {term, _kill} = stops.(rules, last, kept + look_phase)

            if term <= ended + 30_000,
              do:
                "taken up: GreptimeDB was told to stop #{div(term - ended, 1000)} s after its runtime ended, " <>
                  "#{div(renewed_before, 1000)} s after its lease was renewed"
          end)
        end)
      end)

    case {one_writer || taken_up, must_be_killed} do
      {nil, false} -> IO.puts("ok     #{name}") && false
      {why, true} when why != nil -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't") || true
      {why, false} -> IO.puts("BROKEN #{name}: #{why}") || true
    end
  end

# `held`: a's minutes, at `phase` (s) after its lease began, and every 60 s after, start what `minute` says; a renewal
# takes `renewal` s and lands, renewing the lease as of when it began; the saves take what `saves` says, in turn
# (`:never`: it never ends), each `:kept`, renewing the lease as of when it ended, or `:unsaved`. In `before`, the save
# renewed the lease as it began and said so only as it ended, unsaved or not. Every second, the lease lets a touch.
minute_before = fn running, _ready -> if :save in running, do: [], else: [:save] end

held_rules = [
  {"as now", %{minute: &Leader.minute/2, before: false}, false},
  {"mutant: before, the renewal waited on the save", %{minute: minute_before, before: true}, true},
  {"mutant: no renewal while a save runs",
   %{minute: fn running, ready -> if :save in running, do: [], else: Leader.minute(running, ready) end, before: false},
   true}
]

held = fn rules, phase, renewal, saves ->
  Enum.reduce_while(0..600, {0, [], saves}, fn t, {kept, running, saves} ->
    {done, running} = Enum.split_with(running, fn {_kind, _began, ends, _outcome} -> ends == t end)

    kept =
      Enum.reduce(done, kept, fn
        {:renew, began, _ends, _} = _task, kept -> max(kept, began)
        {:save, _began, ends, :kept}, kept -> max(kept, ends)
        {:save, began, _ends, :unsaved}, kept -> if rules.before, do: max(kept, began), else: kept
      end)

    {running, saves} =
      if t >= phase and rem(t - phase, 60) == 0 do
        kinds = Enum.map(running, &elem(&1, 0))

        Enum.reduce(rules.minute.(kinds, true), {running, saves}, fn
          :renew, {running, saves} ->
            {[{:renew, t, t + renewal, nil} | running], saves}

          :save, {running, [{takes, outcome} | rest] = saves} ->
            ends = if takes == :never, do: nil, else: t + takes
            {[{:save, t, ends, outcome} | running], if(rest == [], do: saves, else: rest)}
        end)
      else
        {running, saves}
      end

    if Leader.beats?(kept * 1000, t * 1000),
      do: {:cont, {kept, running, saves}},
      else: {:halt, "held: the heartbeat stopped #{t - kept} s after the lease was renewed, at #{t} s"}
  end)
  |> case do
    why when is_binary(why) -> why
    _ -> nil
  end
end

save_kinds = for takes <- [1, 70, 200, :never], outcome <- [:kept, :unsaved], do: {takes, outcome}

failed =
  failed ++
    for {name, rules, must_be_killed} <- held_rules do
      why =
        Enum.find_value([1, 15, 30, 45, 60], fn phase ->
          Enum.find_value([1, 30, 60], fn renewal ->
            Enum.find_value(for(a <- save_kinds, b <- save_kinds, c <- save_kinds, do: [a, b, c]), fn saves ->
              with why when why != nil <- held.(rules, phase, renewal, saves),
                   do: "#{why} (minutes at #{phase} s, renewals take #{renewal} s, saves #{inspect(saves)})"
            end)
          end)
        end)

      case {why, must_be_killed} do
        {nil, false} -> IO.puts("ok     #{name}") && false
        {why, true} when why != nil -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
        {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't") || true
        {why, false} -> IO.puts("BROKEN #{name}: #{why}") || true
      end
    end

System.halt(if Enum.any?(failed), do: 1, else: 0)
