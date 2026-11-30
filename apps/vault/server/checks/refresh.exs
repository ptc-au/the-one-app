# A sign-in's tokens renewed by two servers at once, in every order: `elixir apps/vault/server/checks/refresh.exs`.
#
# Two servers each find an item's access token ended and renew it, as two `fetch` calls do (`Vault.SignIns.renewed/4`,
# the real one, over `world.exs`), with a server stopping at any step and the internet losing a request to the
# service's token address, or its answer. The service gives each refresh token once and rotates it (RFC 9700 4.14.2:
# no doc says it doesn't, `promises.exs`). After each order: no refresh token was sent twice, but after an answer that never came; and the person is told to
# sign in again only where the service's newest refresh token never reached the Vault, as one whose answer was lost, or
# whose request was stopped before it kept it, never does. Never because another server renewed meanwhile.
Code.require_file("world.exs", __DIR__)

call = World.call()

world =
  World.start(fn ->
    World.signed_in(call)
    Service.start("r0", [])
  end)

# A server finds the item's access token ended, and renews it: what it's given is the item's tokens, or it's told why not.
renew = fn _world ->
  item = World.item(call)

  try do
    {:ok, Vault.SignIns.renewed(call, World.db(call), item, Vault.Items.fields(item))}
  rescue
    error ->
      message = Exception.message(error)
      # What the service's newest refresh token was as it said so, and whether it had reached a request then.
      if message =~ "signing in again", do: :ets.insert(Explore.Database, {{:alarm, elem(Process.get(:explore), 1)}, Service.valid()})
      {:told, message}
  end
end

always = fn run ->
  alarms = for [who, valid] <- :ets.match(Explore.Database, {{:alarm, :"$1"}, :"$2"}), do: {who, valid}
  item = World.item(call)
  held = Vault.Items.fields(item)["refresh_token"]

  # Sent again only after an answer that never came, which may have spent it: the tokens it gave are lost either way.
  twice = Enum.find(for(n <- ["r0", "r1", "r2", "r3"], do: {n, Service.sent(n)}), fn {token, sent} -> length(sent) - length(Service.unanswered(token)) > 1 end)

  told = Enum.find(alarms, fn {_who, valid} -> Service.reached?(valid, run.results) end)

  cond do
    twice -> "the refresh token #{elem(twice, 0)} was sent #{length(elem(twice, 1))} times, by #{inspect(elem(twice, 1))}"
    # Told to sign in again, though the newest token reached a request that wasn't stopped, which kept it or handed it over.
    told -> "#{elem(told, 0)} was told to sign in again, though the service's newest refresh token #{elem(told, 1)} had reached #{inspect(:ets.lookup_element(Explore.Database, {:delivered, elem(told, 1)}, 2))}"
    get_in(item, ["status", "state"]) == "needs_action" and Service.reached?(Service.valid(), run.results) -> "the item says sign in again, though the service's newest refresh token #{Service.valid()} reached the Vault and the item holds #{held}"
    true -> nil
  end
end

Explore.main([
  %{
    name: "two servers renew one item's tokens",
    world: world,
    requests: %{a: renew, b: renew},
    crashes: 1,
    loses: 1,
    switches: 4,
    always: always
  }
])
