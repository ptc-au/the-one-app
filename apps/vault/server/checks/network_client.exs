# A sign-in renewed with the network's OAuth client, as PTC's Google accounts are: `elixir apps/vault/server/checks/network_client.exs`.
#
# Alice's Vault opens on her own server `a` and on the network's `n`, and its database's lease is on `a`, as One Core
# ranks a person's own server first (`OneCore.Apps.rank/2`). The network's Vault, which keeps the client, opens on `n`
# alone. A call on `a` finds Alice's access token ended and renews it (`Vault.SignIns.renewed/4`, the real one, over
# `world.exs`). It renews, by one request to the service, sent from a server that opens the network's Vault: the
# client's secret goes nowhere else. On 30 Nov, from 08:47 UTC, PTC's renewals all failed, saying no server that
# opens both Vaults answered: `n` passed the call back to `a`, which holds the lease, and `a` can't open the network's.
Code.require_file("world.exs", __DIR__)

network = World.call(actor: nil, subject: "network")

world =
  World.start(fn ->
    World.signed_in(World.call(), network)
    Service.start("r0", [])
    Servers.start(%{a: ["users/alice"], n: ["users/alice", "network"]}, %{"users/alice" => :a, "network" => :n})
  end)

renew = fn _world ->
  OneCore.Call.run(:a, fn server, forwarded ->
    call = World.call(server: server, forwarded: forwarded)
    item = World.item(call)

    try do
      {:ok, Vault.SignIns.renewed(call, World.db(call), item, Vault.Items.fields(item))["access_token"]}
    rescue
      error -> {:told, Exception.message(error)}
    end
  end)
end

always = fn run ->
  cond do
    run.results.a != {:ok, {:ok, "a1"}} -> "the renewal gave #{inspect(run.results.a)}"
    Service.sent("r0") != [:a] -> "the refresh token was sent #{length(Service.sent("r0"))} times"
    Enum.any?(Service.sent_from(), &(&1 not in Servers.opens("network"))) -> "the client's secret was sent from #{inspect(Service.sent_from())}, which don't open the network's Vault"
    true -> nil
  end
end

Explore.main([%{name: "a renewal with the network's client", world: world, requests: %{a: renew}, crashes: 0, loses: 0, always: always}])
