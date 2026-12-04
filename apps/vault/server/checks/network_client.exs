# A sign-in renewed with the network's OAuth client, as PTC's Google accounts are: `elixir apps/vault/server/checks/network_client.exs`.
#
# Alice's Vault opens on her own server `a` and on the network's `n`, and its database's lease is on `a`, where it
# stays while `a` is ready (`OneCore.Placement`). The network's client is the Google app's, in the environment of the
# network's servers, so its calls run only there. A call on `a` finds Alice's access token ended and renews it
# (`Vault.SignIns.renewed/4`, the real one, over `world.exs`). It renews, by one request to the service, sent from a
# server of the network's: the client's secret goes nowhere else.
Code.require_file("world.exs", __DIR__)

world =
  World.start(fn ->
    World.signed_in(World.call(), false)
    Service.start("r0", [])
    Servers.start(%{a: ["users/alice"], n: ["users/alice", "network"]}, %{"users/alice" => :a, "network" => :n})
  end)

renew = fn _world ->
  OneCore.Call.run(:a, fn server, forwarded ->
    call = World.call(server: server, forwarded: forwarded)
    item = World.item(call)

    try do
      {:ok, World.value(Vault.SignIns.renewed(call, World.db(call), item, Vault.Items.fields(item)), "access_token")}
    rescue
      error -> {:told, Exception.message(error)}
    end
  end)
end

always = fn run ->
  cond do
    run.results.a != {:ok, {:ok, "a1"}} -> "the renewal gave #{inspect(run.results.a)}"
    Service.sent("r0") != [:a] -> "the refresh token was sent #{length(Service.sent("r0"))} times"
    Enum.any?(Service.sent_from(), &(&1 not in Servers.opens("network"))) -> "the client's secret was sent from #{inspect(Service.sent_from())}, which aren't the network's servers"
    true -> nil
  end
end

# A request for a key of an app deployed for the network, made on Alice's `a` (as `vault_request` does for her
# agent): it waits in the network's Vault, which `a` can't open. On 1 Dec PTC's `workspace` opened it itself and the
# presigner refused it the network's data.
request = fn _world ->
  OneCore.Call.run(:a, fn server, forwarded ->
    call = World.call(server: server, forwarded: forwarded)
    network = %{call | subject: "network"}

    try do
      db = Vault.Store.opened(call, network)
      {:ok, Vault.Requests.create(network, db, "google", %{"api_key" => %{}}, [], "apps/ai-gateway", nil, nil), server}
    rescue
      error -> {:told, Exception.message(error)}
    end
  end)
end

asked = fn run ->
  waiting = World.rows("select count(*) as n from requests") |> hd() |> Map.fetch!("n")

  case run.results.a do
    {:ok, {:ok, _id, :n}} when waiting == 1 -> nil
    result -> "the request gave #{inspect(result)}, with #{waiting} waiting"
  end
end

Explore.main([
  %{name: "a renewal with the network's client", world: world, requests: %{a: renew}, crashes: 0, loses: 0, always: always},
  %{name: "a request in the network's Vault, asked on Alice's server", world: world, requests: %{a: request}, crashes: 0, loses: 0, always: asked}
])
