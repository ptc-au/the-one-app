# Which backup is the one under way at a destination, in every interleaving:
# `elixir apps/backups/server/checks/claim.exs`.
#
# A backup under way on one server says so (`Backups.Run.beaten/3`) as another server, whose clock runs at any rate,
# tries twice to claim the destination (`claim/6`), the second time a minute on by its own clock: the minute stands
# for any time, since no doc bounds how one server's clock runs from another's. And s1 claims it once more, where the
# backup's process is gone (s1 started again, or the call was cancelled), and takes it over at once; or where it still
# runs, and doesn't. It runs the real `Backups.Run` over
# the model checker's SQLite fake for its database (`tooling/explore`). After each interleaving, the second took
# over only from a backup that said nothing between its two looks, and a backup taken over says it's under way no more.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

defmodule Db do
  defdelegate transaction(call, schema, fun), to: Explore.Database
  defdelegate query(db, sql, values), to: Explore.Database
end

defmodule OneCore.Call do
  def app(_call, "database"), do: Db
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(apps/backups/server/backups.ex apps/backups/server/backups/list.ex apps/backups/server/backups/run.ex),
      do: Code.require_file(file, root)
end)

call = %{app: "backups", subject: "network"}

world = fn ->
  Explore.Database.start()
  # s1's backup, which began at 1 by its clock in its run b1, is under way.
  Backups.transaction(call, &Backups.query(&1, "insert into runs (destination, server, boot, at, beat, beats) values ('d1', 's1', 'b1', 1, 1, 0)", []))
end

# s1's backup says it's under way twice, as it does every 15 s.
live = fn _world -> for _ <- 1..2, do: Backups.transaction(call, &Backups.Run.beaten(&1, "d1", 1)) end

# Where a backup is claimed: the server's run, the process, and which backups that began on it are gone.
here = fn boot, gone -> %{boot: boot, process: "p2", gone?: fn run -> run["boot"] != boot or gone end} end

# s2 looks at the destination, then again a minute on by its own clock.
second = fn _world -> for seen <- [0, 60_000], do: Backups.transaction(call, &Backups.Run.claim(&1, "d1", "s2", here.("b2", false), 2, seen)) end

Explore.main([
  %{
    name: "a server tries to take over a backup under way on another, whose clock runs at any rate",
    world: world,
    requests: %{s1: live, s2: second},
    crashes: 1,
    loses: 1,
    always: fn run ->
      # Which of s1's beats came between s2's two looks, and after them.
      steps = for step <- run.trace, not String.ends_with?(step, ", cut"), do: step |> String.split(" ") |> hd()
      looks = for {"s2", at} <- Enum.with_index(steps), do: at
      beats = for {"s1", at} <- Enum.with_index(steps), do: at
      took = match?({:ok, [_, true]}, run.results[:s2])

      cond do
        took and Enum.any?(beats, &(&1 > hd(looks) and &1 < List.last(looks))) ->
          "s2 took over s1's backup, which said it was under way between s2's looks"

        took and match?({:ok, _}, run.results[:s1]) and Enum.any?(beats, &(&1 > List.last(looks))) ->
          "s1's backup still says it's under way after s2 took over"

        true ->
          nil
      end
    end
  },
  %{
    name: "s1, started again, claims the backup it began in its run before",
    world: world,
    requests: %{s1: fn _world -> Backups.transaction(call, &Backups.Run.claim(&1, "d1", "s1", here.("b3", false), 3, 0)) end},
    always: fn run ->
      if run.results[:s1] != {:ok, true}, do: "s1, started again, didn't take over the backup it began before: #{inspect(run.results[:s1])}"
    end
  },
  %{
    name: "s1 claims the backup it began, whose call was cancelled",
    world: world,
    requests: %{s1: fn _world -> Backups.transaction(call, &Backups.Run.claim(&1, "d1", "s1", here.("b1", true), 3, 0)) end},
    always: fn run ->
      if run.results[:s1] != {:ok, true}, do: "s1 didn't take over the backup whose process is gone: #{inspect(run.results[:s1])}"
    end
  },
  %{
    name: "s1 claims the backup it began, which still runs there",
    world: world,
    requests: %{s1: fn _world -> Backups.transaction(call, &Backups.Run.claim(&1, "d1", "s1", here.("b1", false), 3, 0)) end},
    always: fn run ->
      if run.results[:s1] != {:ok, false}, do: "s1 took over the backup it's still making: #{inspect(run.results[:s1])}"
    end
  }
])
