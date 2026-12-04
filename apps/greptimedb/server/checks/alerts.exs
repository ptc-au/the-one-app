# Alert rules firing and resolving, in every interleaving: `elixir apps/greptimedb/server/checks/alerts.exs`.
#
# Two servers evaluate one rule at once, as each minute's job does on the server holding the app's database lease while
# the lease moves (`GreptimeDB.Rules.evaluate/2`): each reads the rule's rows from GreptimeDB, moves its alerts on in one
# transaction of the app's database (`GreptimeDB.Alerts.evaluate/6`), which keeps the resolved events with them
# (`OneCore.Events.emit/4`), asks the model about each candidate, and takes the verdict in another transaction with the
# firing event (`judged/5`). Either server may stop at any step, and a transaction's or the model's answer may be lost:
# one the model doesn't answer is sent unjudged (`GreptimeDB.Judge`). The minute passes between any two steps.
#
# After each interleaving, the evaluations that would follow (the minutes after, past a stale claim), with the row
# still there and then gone. The invariants: an incident fires once and resolves once, in that order, however the
# servers interleave, stop or lose answers; and a judge that says no keeps it quiet, never firing.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Code.require_file("apps/greptimedb/server/greptimedb/alerts.ex", root)
alias GreptimeDB.Alerts

defmodule World do
  # The rule's alerts and every event kept, in the database; whether its row shows, in GreptimeDB.
  # `releases` is when the network took a build lately (`GreptimeDB.Alerts.evaluate/6`).
  def start(row, send, releases \\ []) do
    if :ets.whereis(:world) != :undefined, do: :ets.delete(:world)
    :ets.new(:world, [:named_table, :public])
    :ets.insert(:world, [{:alerts, %{}}, {:events, []}, {:row, row}, {:send, send}, {:claims, 0}, {:releases, releases}])
  end

  def get(key), do: :ets.lookup_element(:world, key, 2)
  def put(key, value), do: :ets.insert(:world, {key, value})

  def claim, do: "c#{:ets.update_counter(:world, :claims, 1)}"

  def rows, do: if(get(:row), do: [%{"labels" => %{"host" => "james"}, "value" => 10}], else: [])
end

rule = %{"for" => 60, "keep_firing_for" => 120}

# The verdict taken, as now or, with `MUTANT=any`, whatever the alert is now, which must fail: a verdict that comes
# back after another server's fired the same incident fires it again.
judged =
  if System.get_env("MUTANT") == "any",
    do: fn alerts, key, claim, verdict, at ->
      if alerts[key],
        do:
          Alerts.judged(
            Map.update!(alerts, key, &Map.merge(&1, %{"state" => "judging", "claim" => claim})),
            key,
            claim,
            verdict,
            at
          ),
        else: {alerts, nil}
    end,
    else: &Alerts.judged/5

# One evaluation, as `GreptimeDB.Rules.evaluate/2` makes it: the rows read, the alerts moved on, each candidate judged.
# `ask` asks GreptimeDB or the model, and `transaction` runs one transaction: each gives `{:ok, answer}` or `:timeout`.
evaluation = fn now, ask, transaction ->
  moved = fn rows, at ->
    fn ->
      {alerts, actions} = Alerts.evaluate(World.get(:alerts), rows, rule, at, &World.claim/0, World.get(:releases))
      World.put(:alerts, alerts)
      World.put(:events, World.get(:events) ++ for({:resolve, key, _} <- actions, do: {:resolved, key}))
      for {:judge, key, alert} <- actions, do: {key, alert}
    end
  end

  with {:ok, rows} <- ask.("greptimedb", {:read, "row"}, &World.rows/0),
       {:ok, judging} <- transaction.(moved.(rows, now.())) do
    for {key, alert} <- judging do
      verdict =
        case ask.("model", {:read, "model"}, fn -> %{"send" => World.get(:send), "reason" => "judged"} end) do
          {:ok, verdict} -> verdict
          :timeout -> %{"send" => true, "reason" => "sent unjudged"}
        end

      at = now.()

      transaction.(fn ->
        case judged.(World.get(:alerts), key, alert["claim"], verdict, at) do
          {alerts, {:fire, key, _}} ->
            World.put(:alerts, alerts)
            World.put(:events, World.get(:events) ++ [{:fired, key}])

          {alerts, _} ->
            World.put(:alerts, alerts)
        end
      end)
    end
  end
end

explored_ask = fn label, touches, answer -> Explore.ask(label, touches, answer) end
explored_transaction = fn change -> Explore.ask("transaction", {:write, "database"}, change) end

# A server's minute, twice, the clock moving a minute before each.
server = fn _world ->
  for _ <- 1..2 do
    Explore.jump(60_000)
    evaluation.(fn -> Explore.time(:system, :second) end, explored_ask, explored_transaction)
  end

  :ok
end

# The incident's row goes.
clears = fn _world ->
  Explore.step("cleared", {:write, "row"})
  World.put(:row, false)
end

# The minutes after the run, every step done, well after its clock: past a stale claim with the row still there, if it
# is, and then gone past `keep_firing_for`.
settle = fn ->
  plain_ask = fn _label, _touches, answer -> {:ok, answer.()} end
  plain_transaction = fn change -> {:ok, change.()} end
  row = World.get(:row)

  for {at, row} <- [
        {1_800_000_000, row},
        {1_800_000_000 + Alerts.judging(), row},
        {1_800_001_000, false},
        {1_800_002_000, false}
      ] do
    World.put(:row, row)
    evaluation.(fn -> at end, plain_ask, plain_transaction)
  end
end

# `expect` is how many times the incident fires: once, or never where the judge keeps it quiet, or at most once where
# it clears meanwhile.
always = fn expect ->
  fn run ->
    settle.()
    events = World.get(:events)
    fired = Enum.count(events, &match?({:fired, _}, &1))
    resolved = Enum.count(events, &match?({:resolved, _}, &1))

    cond do
      raised = Enum.find(Map.values(run.results), &match?({:raised, _}, &1)) -> "a request raised: #{inspect(raised)}"
      fired > 1 -> "fired #{fired} times: #{inspect(events)}"
      fired != resolved -> "fired #{fired} and resolved #{resolved} times: #{inspect(events)}"
      match?([{:resolved, _} | _], events) -> "resolved before it fired: #{inspect(events)}"
      expect == :once and fired != 1 -> "an incident the judge sends never fired: #{inspect(events)}"
      expect == :never and fired != 0 -> "an incident the judge keeps quiet fired: #{inspect(events)}"
      true -> nil
    end
  end
end

Explore.main([
  %{
    name: "an incident fires once and resolves once, with two servers evaluating, one stopping",
    world: fn -> World.start(true, true) end,
    requests: %{a: server, b: server},
    crashes: 1,
    loses: 1,
    preemptions: 3,
    always: always.(:once)
  },
  %{
    name: "an incident that begins as a release settles is held, then fires once and resolves once",
    world: fn -> World.start(true, true, [1_767_225_600 + 30]) end,
    requests: %{a: server, b: server},
    crashes: 1,
    loses: 1,
    preemptions: 2,
    always: always.(:once)
  },
  %{
    name: "an incident that clears while it's judged fires and resolves at most once",
    world: fn -> World.start(true, true) end,
    requests: %{a: server, b: server, cleared: clears},
    crashes: 1,
    preemptions: 2,
    always: always.(:at_most_once)
  },
  %{
    name: "an incident the judge keeps quiet never fires",
    world: fn -> World.start(true, false) end,
    requests: %{a: server, b: server},
    crashes: 1,
    preemptions: 2,
    always: always.(:never)
  }
])
