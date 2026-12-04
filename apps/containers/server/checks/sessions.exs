# A program's container, run as a session over its standard input and output (`OneCore.Container.open/4`, Sandbox's
# wall), in every interleaving: `elixir apps/containers/server/checks/sessions.exs`.
#
# Its caller opens it: a Podman client of its own makes the container, labelled with the server's VM, and starts it,
# each one step. The caller is done with it one of two ways: it closes it (`OneCore.Container.close/1`), doing what
# the real rules say (`OneCore.Container.Rules.close/2`), each action a step; or its port closes, and the program,
# reading the end of its input, ends, and Podman removes it (`--rm`). Around them the environment: the server's VM
# ends and another starts, which sweeps (`Rules.swept/2`) as it starts and as it looks; the old VM's client is killed
# with it (systemd stops the server's cgroup) or goes on (a server not started by systemd), which nothing documents, so
# it's either. Podman's own steps are atomic, as its database's lock makes them.
#
# After each interleaving:
# - no sweep removed a container whose caller's VM is the one running, and which its caller hadn't closed;
# - a container its caller closed doesn't run, and isn't there;
# - an earlier VM's container that was there as a VM looked is gone.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Explore.require(root, ["core/server/lib/one_core/container/rules.ex"])
alias OneCore.Container.Rules

defmodule World do
  def start do
    if :ets.whereis(:world) == :undefined, do: :ets.new(:world, [:named_table, :public]), else: :ets.delete_all_objects(:world)
    # `podman`: each container there, by name, with its state and the VM that started it. `clients`: each Podman client
    # that's alive, by the container it's making. `closed`: the containers whose callers closed them.
    :ets.insert(:world, [{:vm, 1}, {:podman, %{}}, {:clients, MapSet.new()}, {:closed, MapSet.new()}, {:said, []}])
  end

  def get(key), do: :ets.lookup_element(:world, key, 2)
  def put(key, value), do: :ets.insert(:world, {key, value})
  def say(why), do: put(:said, [why | get(:said)])

  # A Podman client makes its container, then starts it, unless it's been killed: each is a step of Podman's own.
  def client(name, vm) do
    put(:clients, MapSet.put(get(:clients), name))
    Explore.step("#{name}'s client makes it", {:write, :podman})
    if alive?(name), do: put(:podman, Map.put(get(:podman), name, %{state: :created, vm: vm}))
    Explore.step("#{name}'s client starts it", {:write, :podman})
    if alive?(name) and Map.has_key?(get(:podman), name), do: put(:podman, put_in(get(:podman), [name, :state], :running))
    put(:clients, MapSet.delete(get(:clients), name))
  end

  def alive?(name), do: MapSet.member?(get(:clients), name)

  # What the rules say to do, each a step: the client killed, or the container removed, made or not.
  def act({:kill, name}) do
    Explore.step("kill #{name}'s client", {:write, :podman})
    put(:clients, MapSet.delete(get(:clients), name))
  end

  def act({:remove, name}) do
    Explore.step("remove #{name}", {:write, :podman})
    container = get(:podman)[name]

    if container && container.vm == get(:vm) and not MapSet.member?(get(:closed), name),
      do: say("a sweep removed #{name}, whose caller's VM runs and hadn't closed it")

    put(:podman, Map.delete(get(:podman), name))
  end

  # The caller closes it: what the rules say, in their order.
  def close(name) do
    Explore.step("#{name}'s caller closes it", {:write, :podman})
    put(:closed, MapSet.put(get(:closed), name))
    Enum.each(Rules.close(name, name), &act/1)
  end

  # A VM looks: what's there, and what the rules say of it, done.
  def look do
    Explore.step("the VM looks", {:write, :podman})
    found = for {name, c} <- get(:podman), do: {name, c.vm}
    earlier = for {name, vm} <- found, vm != get(:vm), do: name
    put(:looked, Enum.uniq(earlier ++ (:ets.lookup(:world, :looked) |> Enum.flat_map(fn {_, l} -> l end))))
    Enum.each(Rules.swept(found, get(:vm)), &act/1)
  end
end

# The caller's port closes: the program reads the end of its input once it runs, and Podman removes it.
ends = fn name ->
  Explore.step("#{name}'s program reads the end of its input", {:write, :podman})

  if get_in(World.get(:podman), [name, :state]) == :running,
    do: World.put(:podman, Map.delete(World.get(:podman), name))
end

opens = fn name -> fn _ -> World.client(name, World.get(:vm)) end end

# The VM ends and another starts and sweeps; the old one's client dies with it, or goes on.
restarts = fn kills -> fn _ ->
  Explore.step("the server's VM ends", {:write, :podman})
  if kills, do: World.put(:clients, MapSet.new())
  World.put(:vm, World.get(:vm) + 1)
  World.look()
end end

always = fn _run ->
  podman = World.get(:podman)
  closed = for name <- World.get(:closed), Map.has_key?(podman, name), do: name
  looked = for name <- :ets.lookup(:world, :looked) |> Enum.flat_map(fn {_, l} -> l end), Map.has_key?(podman, name), do: name

  cond do
    World.get(:said) != [] -> Enum.join(Enum.reverse(World.get(:said)), "; ")
    closed != [] -> "#{Enum.join(closed, ", ")} was closed by its caller and is still there"
    looked != [] -> "#{Enum.join(looked, ", ")}, an earlier VM's, was there as a VM looked, and is still there"
    true -> nil
  end
end

scenarios = [
  %{name: "its caller closes it as its client makes and starts it", world: &World.start/0, requests: %{open: opens.("a"), close: fn _ -> World.close("a") end}, always: always},
  %{name: "two open, one closes, the other's program ends, as the VM looks", world: &World.start/0,
    requests: %{a: fn w -> (opens.("a").(w); World.close("a")) end, b: fn w -> (opens.("b").(w); ends.("b")) end, look: fn _ -> World.look() end}, always: always},
  %{name: "the VM ends as its client makes it, and the next looks again", world: &World.start/0,
    requests: %{open: opens.("a"), restart: fn w -> (restarts.(false).(w); World.look()) end}, always: always},
  %{name: "the VM ends, killing its client, as it opens another", world: &World.start/0,
    requests: %{a: opens.("a"), restart: restarts.(true), b: fn w -> (Explore.step("after", {:write, :podman}); opens.("b").(w)) end, look: fn _ -> World.look() end}, always: always}
]

Explore.main(scenarios)
