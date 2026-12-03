# GreptimeDB outliving its runtime, against every election after that runtime ends: `elixir
# apps/greptimedb/server/checks/heartbeat.exs`.
#
# A runtime that runs GreptimeDB touches its heartbeat every `heartbeat_interval/0` until it ends, at any moment between
# two touches; the shell beside GreptimeDB looks at it every `heartbeat_checked/0`, at any phase, and stops GreptimeDB
# once it's older than `heartbeat_timeout/0`, by whole seconds, as `date +%s` and `stat -c %Y` read it
# (`GreptimeDB.Server.start/3`). Another server is elected at any second after (`GreptimeDB.Leader.elect/3`, with the
# leader's last save at any age, or none) and starts once its wait is over (`waits/3`). Of every one:
# - `stopped first`: GreptimeDB is told to stop at least 25 s before the other starts its own, so the two never write
#   the bucket at once where it shuts down within that, which no doc bounds (as leader.exs says of the wait itself);
# - `taken up`: a runtime that takes over within 30 s of the one before ending finds GreptimeDB still running, as a
#   release's hand-over and a restart of `one serve run` take a few seconds.
# Each mutant must be killed, or this check can't tell.
root = Path.expand("../../../..", __DIR__)
Code.require_file("apps/greptimedb/server/greptimedb/leader.ex", root)
alias GreptimeDB.Leader

real = %{
  interval: Leader.heartbeat_interval(),
  timeout: Leader.heartbeat_timeout(),
  checked: Leader.heartbeat_checked()
}

rules = [
  {"as now", real, false},
  {"mutant: touched once a minute, as its save is", %{real | interval: 60_000}, true},
  {"mutant: a timeout as long as the lease's wait", %{real | timeout: 75_000}, true},
  {"mutant: a timeout shorter than a hand-over", %{real | timeout: 20_000}, true}
]

# When the shell tells GreptimeDB to stop: at its first look, at `phase` and every `checked` after, where the heartbeat
# touched at `touched` is older than `timeout` by whole seconds.
stops = fn %{timeout: timeout, checked: checked}, touched, phase ->
  Stream.iterate(phase, &(&1 + checked))
  |> Enum.find(fn now -> div(now, 1000) - div(touched, 1000) > div(timeout, 1000) end)
end

# The runtime ends at `ended`; ms since the epoch, as the blob's times are.
ended = 1_800_000_000_000

failed =
  for {name, rules, must_be_killed} <- rules do
    found =
      Enum.find_value(0..(rules.interval - 1)//1000, fn since ->
        touched = ended - since

        Enum.find_value(0..(rules.checked - 1)//1000, fn phase ->
          stopped = stops.(rules, touched, ended - 120_000 + phase)

          cond do
            stopped <= ended + 30_000 ->
              "taken up: GreptimeDB stopped #{div(stopped - ended, 1000)} s after its runtime ended, touched #{div(since, 1000)} s before"

            true ->
              Enum.find_value([nil, ended - 200_000, ended - 60_000, ended], fn saved ->
                was = %{"leader" => "a", "snapshot" => "s", "saved" => saved}

                Enum.find_value(0..120_000//1000, fn after_ ->
                  elected = ended + after_
                  {blob, _} = Leader.elect(was, "b", elected)
                  starts = blob["leader"] == "b" && elected + Leader.waits(blob, "b", elected)

                  if starts && stopped + 25_000 > starts,
                    do:
                      "stopped first: GreptimeDB stopped #{div(stopped - ended, 1000)} s after its runtime ended, " <>
                        "and b, elected #{div(after_, 1000)} s after, started at #{div(starts - ended, 1000)} s"
                end)
              end)
          end
        end)
      end)

    case {found, must_be_killed} do
      {nil, false} -> IO.puts("ok     #{name}") && false
      {why, true} when why != nil -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {nil, true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't") || true
      {why, false} -> IO.puts("BROKEN #{name}: #{why}") || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
