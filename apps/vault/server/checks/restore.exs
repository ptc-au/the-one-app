# A version brought back while its person changes the field, in every interleaving: `elixir apps/vault/server/checks/restore.exs`.
#
# Its person restores an earlier version of an item's field (`Vault.Versions.restore!/4`, the real one, over
# `world.exs`), and a server may stop at any step, or the bucket lose an answer; meanwhile they set the field anew, as
# the Vault's `set` does (the field kept as a version, then changed). Then the restore is asked again, as a call that
# was told it's taking longer, or passed on again, is. After each interleaving, the invariant: a restore that changed the item before the new
# value was set doesn't change it again, so the field holds what was set last.
Code.require_file("world.exs", __DIR__)

call = World.call()

world =
  World.start(fn ->
    World.signed_in(call)
    item = World.item(call)
    # The version to restore: what the field held before it was changed to what it holds now.
    Vault.Versions.keep(call, World.db(call), item, %{"name" => "note", "value" => "first", "secret" => false}, "replaced", "person")
    Vault.Store.change!(World.db(call), item, &Vault.Items.put_field(&1, "note", "second", false))
    :ets.insert(Explore.Database, {:version, hd(World.rows("select id from versions", []))["id"]})
  end)

version = fn -> :ets.lookup_element(Explore.Database, :version, 2) end

restore = fn _world ->
  try do
    Vault.Versions.restore!(call, World.db(call), version.(), "person")
  rescue
    error -> {:told, Exception.message(error)}
  end
end

set = fn _world ->
  db = World.db(call)
  item = World.item(call)
  now = Vault.Items.field(item, "note")
  Vault.Versions.keep(call, db, item, now, "replaced", "person")
  Vault.Store.change!(db, item, &Vault.Items.put_field(&1, "note", "third", false))
  :set
end

note = fn -> Vault.Items.fields(World.item(call))["note"] end

always = fn run ->
  # Whether the restore changed the item before the new value was set: the set kept "first" as what it replaced.
  restored_first = World.rows("select 1 from versions where value = 'first' and id != ?", [version.()]) != []
  held = note.()

  # The restore asked again, once the run is over.
  try do
    Vault.Versions.restore!(call, World.db(call), version.(), "person")
  rescue
    _gone -> :ok
  end

  if restored_first and run.results[:b] == {:ok, :set} and held == "third" and note.() != "third",
    do: "the restore changed the item before \"third\" was set, and asked again, it put back #{inspect(note.())}"
end

Explore.main([
  %{
    name: "a restore asked again after the field was set anew",
    world: world,
    requests: %{a: restore, b: set},
    crashes: 1,
    loses: 1,
    always: always
  }
])
