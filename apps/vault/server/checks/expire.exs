# What can expire in a Vault, and its timer, in every interleaving: `elixir apps/vault/server/checks/expire.exs`.
#
# A handle is made (`Vault.Handles.create/4`, with what a browser sent, which goes once its time is over), a version is
# kept (`Vault.Versions.keep/6`), and the Vault's timer's call lets go of what's due (`Handles.expire/2`,
# `Versions.expire/2`, `Requests.expire/2`, as the `expire` tool runs them), each the real code over `world.exs`, with a
# server stopping at any step. After each interleaving, the invariant: whatever is left to expire has the database's
# timer for `expire` set no later than it goes (`database-timer`, `assumptions.exs`), so nothing a browser sent is kept
# past its time for want of a timer.
Code.require_file("world.exs", __DIR__)

call = World.call()
world = World.start(fn -> World.signed_in(call) end)

handle = fn _world -> Vault.Handles.create(call, World.db(call), {:site, "example.com", "sent"}, "agent") end

version = fn _world ->
  Vault.Versions.keep(call, World.db(call), World.item(call), %{"name" => "note", "value" => "first", "secret" => false}, "replaced", "person")
end

expire = fn _world ->
  db = World.db(call)
  Vault.Handles.expire(call, db)
  Vault.Versions.expire(call, db)
  Vault.Requests.expire(call, db)
end

always = fn _run ->
  d = {Database, nil}
  next = Enum.reject([Vault.Requests.next(d), Vault.Handles.next(d), Vault.Versions.next(d)], &is_nil/1) |> Enum.min(fn -> nil end)
  timers = World.rows("select 1 from sqlite_master where name = 'database_timers'", []) != []
  timer = if timers, do: Enum.find_value(World.rows("select at from database_timers where job = 'expire {}'", []), & &1["at"])

  if next != nil and (timer == nil or timer > next),
    do: "something goes at #{next}, and the Vault's timer is at #{inspect(timer)}"
end

Explore.main([
  %{
    name: "a handle made and a version kept, as the timer's call runs",
    world: world,
    requests: %{a: handle, b: version, c: expire},
    crashes: 1,
    preemptions: 2,
    always: always
  }
])
