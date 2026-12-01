# A sign-in's browser coming back twice with one code, in every interleaving: `elixir apps/vault/server/checks/callback.exs`.
#
# The service sends its person's browser back to the Vault's callback (`Vault.SignIns.callback/2`, the real one, over
# `world.exs`), signing an item in again, and it comes back twice with the same code, as a reload, a back button or a call passed on again to
# another server does, with a server stopping at any step and the internet losing a request to the service's token
# address, or its answer. The service gives tokens for a code once (RFC 6749 4.1.2, `assumptions.exs`). After each interleaving:
# the code was sent once, or again only after an answer that never came; and a sign-in that ended says how it did:
# never `failed` where its item was signed in with the code's tokens, nor `ok` where it wasn't; and its page, asked
# once the sign-in has waited too long, says `ok` wherever its item was signed in, though a server stopped between
# keeping its tokens and writing how it ended.
Code.require_file("world.exs", __DIR__)

call = World.call()
browser = String.duplicate("b", 32)
state = Base.url_encode64("users/alice", padding: false) <> ".s1"

service = %{
  "name" => "Google",
  "authorize" => "https://accounts.example/auth",
  "token" => "https://oauth2.example/token",
  "scopes" => [],
  "hosts" => ["api.example"],
  "client" => "Google client",
  "params" => %{}
}

world =
  World.start(fn ->
    # Signed in before, as signing in again finds it: an item made here would take a random id, which each replay
    # draws anew.
    World.signed_in(call)
    Service.start("r0", ["code1"])
    hashed = Base.encode16(:crypto.hash(:sha256, browser), case: :lower)
    insert = "insert into sign_ins (state, verifier, service, app, item, at, began, apps, browser) values (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    values = [state, "verifier", JSON.encode!(service), "apps/google", "Google a", System.os_time(:second), ~s({"cli":true}), "[]", hashed]
    Vault.Store.transaction(call, World.db(call), &Vault.Store.query(&1, insert, values))
  end)

back = fn _world ->
  try do
    Vault.SignIns.callback(%{call | actor: nil}, %{"state" => state, "code" => "code1", "browser" => browser})
  rescue
    error -> {:told, Exception.message(error)}
  end
end

always = fn _run ->
  [row] = World.rows("select ended, ending from sign_ins where state = ?", [state])
  item = World.item(call)
  signed = item != nil and Vault.Items.fields(item)["access_token"] == "a1"
  sent = Service.redeemed("code1")
  # Its page, asked once it would have waited too long for a browser still finishing it.
  Explore.jump(601_000)
  page = Vault.SignIns.status(call, World.db(call), state)

  cond do
    length(sent) - length(Service.unanswered("code1")) > 1 -> "the code was sent #{length(sent)} times, by #{inspect(sent)}"
    row["ended"] == "failed" and signed -> "the sign-in ended failed (#{row["ending"]}), and its item was signed in"
    row["ended"] == "ok" and not signed -> "the sign-in ended ok, and its item holds #{inspect(item && Vault.Items.fields(item))}"
    signed and page.status != "ok" -> "its item was signed in, and its page says #{page.status}: #{page[:problem]}"
    true -> nil
  end
end

Explore.main([
  %{
    name: "a browser comes back twice with one code",
    world: world,
    requests: %{a: back, b: back},
    crashes: 1,
    loses: 1,
    preemptions: 2,
    always: always
  }
])
