# The ask to allow an item while its person is away, in every interleaving: `elixir apps/vault/server/checks/away.exs`.
#
# An item a scheduled job uses while nobody asks says so on it, once, and its person is notified once (`Vault.Items.away/4`,
# the real one, and `Vault.SignIns.renewed/4` over `world.exs`). Two jobs use it, as `fetch` does, and a third's renewal
# of its tokens is opened by the edge as tokens it moved just now, for anyone, which says nothing of a grant
# (`vaultOpened`, `Edge.unproven/1`), until ten minutes pass. Its person allows it and takes that back, at any step.
# After each interleaving: the ask is there unless a use the person had allowed ended it, and the person was
# notified once, however many times it was set.
Code.require_file("world.exs", __DIR__)

call = World.call()
title = "Allow Google a while you're away"

world =
  World.start(fn ->
    World.signed_in(call)
    Service.start("r0", [])
    :ets.insert(Explore.Database, [{:untrusted, true}, {:moved, true}, {:granted, false}])
    # A job's use that nobody allowed asked already, as the one before these did.
    Vault.Items.away(call, World.db(call), World.item(call), "nothing a device signed says it was asked")
  end)

set = fn name, value ->
  Explore.step("#{name} is #{value}", {:write, {:edge, name}})
  :ets.insert(Explore.Database, {name, value})
end

# A job's use of the item while nobody asks, the edge opening it or not as its person allowed.
use = fn _world ->
  Explore.step("the edge opens it", {:read, {:edge, :granted}})
  unproven = Edge.unproven(false)
  if unproven == nil, do: :ets.insert(Explore.Database, {:used_granted, true})
  Vault.Items.away(call, World.db(call), World.item(call), unproven)
  :ok
end

renew = fn _world ->
  try do
    item = World.item(call)
    Vault.SignIns.renewed(call, World.db(call), item, Vault.Items.fields(item))
    :ok
  rescue
    error -> :ets.insert(Explore.Database, {:renewal_failed, Exception.message(error)})
  end
end

person = fn _world ->
  set.(:granted, true)
  set.(:granted, false)
end

pass = fn _world -> set.(:moved, false) end

always = fn _run ->
  item = World.item(call)
  asking = get_in(item, ["status", "action", "tool"]) == "grant"
  sent = Notifications.sent(title)
  granted_use = :ets.lookup(Explore.Database, :used_granted) != []

  failed = :ets.lookup(Explore.Database, :renewal_failed)

  cond do
    failed != [] -> "the renewal failed: #{inspect(failed)}"
    sent > 1 -> "#{title} was sent #{sent} times"
    not asking and not granted_use -> "the ask was cleared, though no use the person had allowed ran: #{inspect(item["status"])}"
    true -> nil
  end
end

Explore.main([
  %{
    name: "two jobs use an item, its tokens are renewed, and its person allows it and takes that back",
    world: world,
    requests: %{a: use, b: use, c: renew, d: person, e: pass},
    preemptions: 2,
    always: always
  }
])
