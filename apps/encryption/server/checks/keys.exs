# A person's key, kept encrypted to each device that holds it, checked in every order the bucket could take its calls
# in, with a server that may stop partway: `elixir apps/encryption/server/checks/keys.exs`. It runs Encryption's own
# code on One Core's own `Artifact` and `Bucket`, over the explorer's bucket (`tooling/explore/explore.ex`), which
# keeps the bucket's promises and no more.
Mix.install([{:fuse, "~> 2.5"}])
Logger.configure(level: :error)
root = Path.expand("../../../..", __DIR__)

# Encryption names the rest of One Core, which isn't loaded: only what these calls run is.
Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/bucket.ex core/server/lib/one_core/artifact.ex tooling/explore/explore.ex apps/encryption/server/encryption.ex),
      do: Code.require_file(file, root)
end)

:fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})

# Made once the files above are loaded, so as a function call rather than a struct literal.
key = struct(OneCore.Artifact, prefix: "users/alice/encryption/key/")
device = String.duplicate("d", 64)
slot = fn -> with(data when is_binary(data) <- Explore.Bucket.get(key.prefix <> "devices/" <> device), do: JSON.decode!(data)["slot"]) end
asking? = fn -> Explore.Bucket.get(key.prefix <> "asking/" <> device) != nil end
hold = fn given -> fn _world -> Encryption.hold(key, device, "Alice's phone", "check", given) end end

world = fn had ->
  fn ->
    Explore.Bucket.start()
    Explore.Bucket.put(key.prefix <> "check", "check")
    Explore.Bucket.put(key.prefix <> "asking/" <> device, ~s({"name":"Alice's phone"}))
    if had, do: Explore.Bucket.put(key.prefix <> "devices/" <> device, JSON.encode!(%{name: "Alice's phone", slot: had}))
  end
end

raised = fn run -> Enum.find_value(run.results, fn {who, {:raised, why}} -> "#{who} raised: #{why}"; _ -> nil end) end

Explore.main([
  %{
    # Alice's phone is handed her key again (a new passkey unlocked it), and the server stops partway.
    name: "a device's slot handed over again, as the server stops partway",
    world: world.("old"),
    requests: %{hand: hold.("new")},
    crashes: 1,
    always: fn run ->
      cond do
        slot.() == nil -> "the device lost the slot it had"
        run.results[:hand] == {:ok, device} and (slot.() != "new" or asking?.()) -> "a hand-over that ended didn't leave the new slot"
        true -> raised.(run)
      end
    end
  },
  %{
    # Two of Alice's devices that hold her key both hand it to her new phone at once.
    name: "two devices hand one device its slot at once",
    world: world.(nil),
    requests: %{laptop: hold.("from the laptop"), tablet: hold.("from the tablet")},
    always: fn run ->
      cond do
        raised.(run) -> raised.(run)
        slot.() not in ["from the laptop", "from the tablet"] -> "the device was left with #{inspect(slot.())}"
        asking?.() -> "the device still asks for a key it holds"
        true -> nil
      end
    end
  },
  %{
    # Alice's new phone asked for her key; it's handed over, and the server stops partway.
    name: "a device's first slot, as the server stops partway",
    world: world.(nil),
    requests: %{hand: hold.("first")},
    crashes: 1,
    always: fn _run -> if slot.() == nil and not asking?.(), do: "the device holds no key and no longer asks for one" end
  }
])
