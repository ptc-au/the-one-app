# An app's container, run on demand, in every interleaving: `elixir apps/containers/server/checks/on_demand.exs`.
#
# Services start one container (`OneCore.Container.start/3`) as `OneCore.Container.Podman` keeps it, by its real rules
# (`OneCore.Container.Rules`): each event its keeper is handed is one step, and what the rules say to do is done by a
# task of its own, as the keeper's are, Podman's run and stop each one step. Around them the environment: time passes
# past the idle timeout and the keeper looks, the container ends by itself (killed, out of memory) and the keeper looks
# again, and the server restarts, losing what the keeper held while its container runs on (it's in a scope of its
# own), and what its tasks were doing is told to nobody; it then finds what runs (`adopt`). Its service stops it when
# it's done with it (`OneCore.Container.stop/3`), as a browser's service does once it's kept its profile. A start that fails is a
# Podman run that fails. The server moving to the fallback mid-call is the restart, as the call's server is gone and its
# container runs on here until it's idle, while another server's start (Cloudflare's, `core/edge/fallback/apps.ts`) is
# its own container.
#
# After each interleaving:
# - nobody was answered that it's up while it wasn't running;
# - it was never stopped, or run again over itself, less than the idle timeout after someone was answered it's up,
#   unless its service said to stop it since;
# - each start the keeper took since it last started was answered, once each;
# - what the keeper says runs, runs, unless it ended by itself and the keeper hasn't looked since;
# - once its service has stopped it, and nobody has started it since, it doesn't run.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Explore.require(root, ["core/server/lib/one_core/container/rules.ex"])
alias OneCore.Container.Rules

defmodule World do
  alias OneCore.Container.Rules
  @name "one-app-bridge"
  @idle 300_000
  def name, do: @name
  def idle, do: @idle

  def start(fails) do
    if :ets.whereis(:world) == :undefined, do: :ets.new(:world, [:named_table, :public]), else: :ets.delete_all_objects(:world)
    :ets.insert(:world, [{:keeper, %{}}, {:generation, 0}, {:podman, nil}, {:fails, fails}, {:answers, []}, {:taken, []}, {:ended, false}, {:said, []}, {:stopped_at, nil}, {:stopped_seq, nil}, {:started_seq, nil}])
  end

  def get(key), do: :ets.lookup_element(:world, key, 2)
  def put(key, value), do: :ets.insert(:world, {key, value})
  def say(why), do: put(:said, [why | get(:said)])
  def now, do: System.system_time(:millisecond)

  # Hands the keeper of `generation` an event: one step; one handed to a keeper that's gone since is told to nobody.
  def hand(label, generation, step) do
    Explore.step("keeper: #{label}", {:write, :keeper})

    if generation == get(:generation) do
      {containers, actions} = step.(get(:keeper))
      put(:keeper, containers)
      for action <- actions, do: act(action, generation)
    end
  end

  defp act({:reply, from, answer}, _generation) do
    if Enum.any?(get(:answers), &(elem(&1, 0) == from)), do: say("#{from} was answered twice")
    put(:answers, [{from, answer, now()} | get(:answers)])
    if answer != {:error, "failed"} and get(:podman) != :running and not get(:ended), do: say("#{from} was answered it's up while it isn't running")
  end

  defp act({:run, name}, generation) do
    Task.start(fn ->
      Explore.step("podman runs it", {:write, :podman})
      fails = get(:fails)

      if fails > 0 do
        put(:fails, fails - 1)
        hand("ran: failed", generation, &Rules.ran(&1, name, {:error, "failed"}, now()))
      else
        if get(:podman) == :running, do: in_use("ran again over itself")
        put(:podman, :running)
        put(:ended, false)
        hand("ran: up", generation, &Rules.ran(&1, name, {:ok, "http://127.0.0.1:1"}, now()))
      end
    end)
  end

  defp act({:stop, name}, generation) do
    Task.start(fn ->
      Explore.step("podman stops it", {:write, :podman})
      if get(:podman) == :running, do: in_use("stopped")
      put(:podman, nil)
      hand("stopped", generation, &Rules.stopped(&1, name))
    end)
  end

  # It's in use for the idle timeout after anyone was answered it's up, unless its service has said to stop it since.
  defp in_use(what) do
    stopped_at = get(:stopped_at)

    for {from, {:ok, _}, at} <- get(:answers), now() - at <= @idle, stopped_at == nil or stopped_at < at,
        do: say("it was #{what} #{now() - at} ms after #{from} was answered it's up")
  end
end

name = World.name()
start = fn who -> fn _ -> World.hand("#{who} starts it", World.get(:generation), fn c -> (World.put(:taken, [{who, World.get(:generation)} | World.get(:taken)]); World.put(:started_seq, System.unique_integer([:monotonic])); Rules.start(c, name, who, World.now(), World.idle())) end) end end

# Its service is done with it, as Chrome's is with a browser it closed or kept.
stop = fn _ ->
  World.hand("its service stops it", World.get(:generation), fn c -> (World.put(:stopped_seq, System.unique_integer([:monotonic])); World.put(:stopped_at, World.now()); Rules.stop(c, name)) end)
end

idle = fn _ ->
  Explore.jump(World.idle() + 1)
  World.hand("looks: idle", World.get(:generation), &Rules.idle(&1, World.now()))
end

# Killed, or out of memory: Podman removes it (`--rm`), and the keeper next looks which run.
dies = fn _ ->
  Explore.step("it ends by itself", {:write, :podman})

  if World.get(:podman) == :running do
    World.put(:podman, nil)
    World.put(:ended, true)
    World.hand("looks: gone", World.get(:generation), &Rules.gone(&1, []))
  end
end

# The server stops and starts again: its keeper and its tasks' answers are gone, its container runs on, and it finds it.
restarts = fn _ ->
  Explore.step("the server restarts", {:write, :keeper})
  generation = World.get(:generation) + 1
  World.put(:generation, generation)
  World.put(:keeper, %{})
  running = if World.get(:podman) == :running, do: [name], else: []
  World.hand("adopts", generation, fn c -> Enum.reduce(running, {c, []}, fn n, {c, _} -> Rules.adopt(c, n, "http://127.0.0.1:1", World.now(), World.idle()) end) end)
end

always = fn _run ->
  said = World.get(:said)
  generation = World.get(:generation)
  answered = for {from, _, _} <- World.get(:answers), do: from
  unanswered = for {who, ^generation} <- World.get(:taken), who not in answered, do: who
  keeper = World.get(:keeper)[name]

  cond do
    said != [] -> Enum.join(Enum.reverse(said), "; ")
    unanswered != [] -> "#{Enum.join(unanswered, ", ")} started it and was never answered"
    keeper != nil and keeper.state == :running and World.get(:podman) != :running and not World.get(:ended) -> "the keeper says it runs, and it doesn't"
    World.get(:stopped_seq) != nil and World.get(:stopped_seq) > World.get(:started_seq) and World.get(:podman) == :running -> "its service stopped it, nobody started it since, and it runs"
    true -> nil
  end
end

scenarios = [
  %{name: "two start it at once, as time passes and it's stopped as idle", world: fn -> World.start(0) end, requests: %{a: start.("a"), b: start.("b"), idle: idle}, always: always},
  %{name: "a start as it stops, idle", world: fn -> World.start(0) end, requests: %{a: start.("a"), idle: idle, b: fn w -> (start.("x").(w); idle.(w); start.("b").(w)) end}, always: always},
  %{name: "it ends by itself as it's started", world: fn -> World.start(0) end, requests: %{a: start.("a"), b: start.("b"), dies: dies}, always: always},
  %{name: "its run fails, then a start after", world: fn -> World.start(1) end, requests: %{a: start.("a"), b: fn w -> (start.("b").(w); start.("c").(w)) end}, always: always},
  %{name: "the server restarts mid-start, and is started again", world: fn -> World.start(0) end, requests: %{a: start.("a"), restarts: restarts, b: start.("b"), idle: idle}, always: always},
  %{name: "its service stops it as two start it", world: fn -> World.start(0) end, requests: %{a: start.("a"), stop: stop, b: start.("b")}, always: always},
  %{name: "its service stops it, then starts it again, as it's idle", world: fn -> World.start(0) end, requests: %{a: fn w -> (start.("a").(w); stop.(w); start.("b").(w)) end, idle: idle, dies: dies}, always: always}
]

Explore.main(scenarios)
