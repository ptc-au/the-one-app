# An encrypted database's lease under the keys each call brings: `elixir apps/database/server/checks/keys.exs`.
#
# Two servers hold the database's lease in turn: `a`, which holds the artifact's keys in its slot (as servers did until the edge alone held them)
# while it has one, and `b`, which has none and is handed them by the edge for each call (`Encryption.Edge`), as is
# `a` once its slot is gone. The outside world is the opponent: in any interleaving, a device rotates the artifact to
# a new epoch, handing `a`'s slot again where it has one, so the keys it held before open nothing more
# (`Cipher.forget/1`); `a`'s slot is deleted, which forgets them too; the edge hands nothing for a call (no signed
# call or grant), which then fails; and `a` hands the lease on as it stops, so its next call opens it again. Each
# lease does with a call's keys what the real `Database.Lease.Rules.keys/2` says. Of every run:
# - no call that brings keys runs under others a server let go of since (`forgotten`), as the slot's are after it's
#   handed again or gone (a call whose own were let go of fails, as it would on any server);
# - no call of the database's own artifact closes the lease (`kept`): before, one compared keys by reference, so a
#   call with the edge's keys closed it every time, and no server could hold it.
# The keys compared by reference, and the keys a lease was opened with kept for its life, must each be killed.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Explore.require(root, ~w(apps/database/server/database/lease/rules.ex))

defmodule World do
  # The artifact's epoch, `a`'s slot (a reference to its keys, or nil), the keys forgotten, each server's lease (the
  # codec it holds, or nil), and what broke.
  def start do
    if :ets.whereis(:world) != :undefined, do: :ets.delete(:world)
    :ets.new(:world, [:named_table, :public])
    :ets.insert(:world, [{:epoch, 1}, {:slot, make_ref()}, {:forgotten, MapSet.new()}, {:lease, %{}}, {:broken, []}])
  end

  def get(key), do: :ets.lookup_element(:world, key, 2)
  def put(key, value), do: :ets.insert(:world, {key, value})
  def broke(why), do: put(:broken, [why | get(:broken)])

  def codec(keys, epoch), do: {Encryption.Codec, %{keys: keys, epoch: epoch}}

  # The keys a call landing on `server` opens the artifact with: `a`'s slot's while it has one, or else the edge's,
  # a new reference for each call, where it hands them.
  def opened(server, edge?) do
    Explore.step("#{server} opens the artifact", {:read, :keys})
    slot = get(:slot)

    cond do
      server == :a and slot != nil -> codec(slot, get(:epoch))
      edge? -> codec(make_ref(), get(:epoch))
      true -> nil
    end
  end

  # The call run by `server`'s lease, as `Database.Lease` does with what `keys` says of the codec it brings.
  def run(server, codec, keys) do
    Explore.step("#{server}'s lease runs a call", {:write, {:lease, server}})
    leases = get(:lease)

    ran =
      case leases[server] do
        nil ->
          codec

        was when was == codec ->
          codec

        was ->
          case keys.(codec, was) do
            :brought -> codec
            :held -> was
            :other -> broke("a call with the artifact's keys closed #{server}'s lease") && codec
          end
      end

    put(:lease, Map.put(get(:lease), server, ran))
    {{Encryption.Codec, %{keys: brought}}, {Encryption.Codec, %{keys: keys_ran}}} = {codec, ran}
    forgotten = get(:forgotten)
    if keys_ran in forgotten and brought not in forgotten, do: broke("#{server}'s lease ran a call under keys it let go of, not the ones the call brought")
  end
end

keys =
  case System.get_env("MUTANT") do
    "reference" -> fn _codec, _was -> :other end
    "first" -> fn _codec, _was -> :held end
    _as_now -> &Database.Lease.Rules.keys/2
  end

call = fn server, edge? ->
  fn _world ->
    with codec when codec != nil <- World.opened(server, edge?), do: World.run(server, codec, keys)
  end
end

forget = fn slot -> if slot, do: World.put(:forgotten, MapSet.put(World.get(:forgotten), slot)) end

scenarios = [
  %{
    name: "calls on a server with a slot and one the edge hands keys, as the world rotates, deletes the slot and moves the lease",
    world: &World.start/0,
    requests: %{
      a1: call.(:a, true),
      a2: call.(:a, true),
      b1: call.(:b, true),
      b2: call.(:b, false),
      rotate: fn _world ->
        Explore.step("a device rotates the artifact", {:write, :keys})
        World.put(:epoch, World.get(:epoch) + 1)
        slot = World.get(:slot)
        forget.(slot)
        if slot, do: World.put(:slot, make_ref())
      end,
      delete: fn _world ->
        Explore.step("a's slot is deleted", {:write, :keys})
        forget.(World.get(:slot))
        World.put(:slot, nil)
      end,
      stop: fn _world ->
        Explore.step("a hands the lease on", {:write, {:lease, :a}})
        World.put(:lease, Map.delete(World.get(:lease), :a))
      end
    },
    always: fn _run -> List.first(World.get(:broken)) end
  }
]

Explore.main(scenarios)
