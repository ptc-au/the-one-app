# A person's key, kept encrypted to each device that holds it, and which servers open what's encrypted for them,
# checked in every order the bucket could take its calls in, with a server that may stop partway:
# `elixir apps/encryption/server/checks/keys.exs`. It runs Encryption's own code on One Core's own `Artifact` and
# `Bucket`, over the explorer's bucket (`tooling/explore/explore.ex`), which keeps the bucket's promises and no more.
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


# What's encrypted in Alice's notes is opened by servers x and y, chosen at epoch 1 (`Encryption.choose/2`). A server
# is named by its key.
notes = struct(OneCore.Artifact, prefix: "users/alice/made/notes/")
[x, y] = for c <- ~w(a b), do: String.duplicate(c, 64)
:ets.new(:tuples, [:named_table, :public])

notes_world = fn ->
  Explore.Bucket.start()
  for server <- [x, y], do: Explore.Bucket.put(notes.prefix <> "keys/" <> server, "1")
  Explore.Bucket.put(notes.prefix <> "keys/epoch", "1")
  Explore.Bucket.put(notes.prefix <> "keys/signed", JSON.encode!(%{signature: "1", signer: "alice"}))
  :ets.delete_all_objects(:tuples)
  for server <- [x, y], do: :ets.insert(:tuples, {server})
end

# A device's choice of servers, as the sign-in page sends it: each server's slot, and its signature of which, at
# `was + 1`, as the page always asks.
choice = fn who, was, servers ->
  %{"epoch" => was + 1, "was" => was, "slots" => Map.new(servers, &{&1, Base.encode64(who)}), "signature" => who, "signer" => "alice"}
end

named = %{x => "x", y => "y"}

# The permissions app keeps relation tuples: each share or unshare is one call to it.
share = fn tool, server ->
  Explore.step("#{tool} #{named[server]}", {:write, "tuples/" <> server})
  if tool == "share", do: :ets.insert(:tuples, {server}), else: :ets.delete(:tuples, server)
end

choose = fn given -> fn _world -> Encryption.keep(notes, given, share) end end

# What's there of the notes' keys: the epoch, whose signature, whose slot each server holds, and the servers with a
# tuple.
kept = fn ->
  slots = for "keys/" <> server <- Enum.map(Explore.Bucket.list_all(notes.prefix), &String.replace_prefix(&1, notes.prefix, "")), server not in ~w(epoch signed), into: %{}, do: {named[server], Explore.Bucket.get(notes.prefix <> "keys/" <> server)}
  %{epoch: Explore.Bucket.get(notes.prefix <> "keys/epoch"), signed: JSON.decode!(Explore.Bucket.get(notes.prefix <> "keys/signed"))["signature"], slots: slots, tuples: :ets.tab2list(:tuples) |> Enum.map(&named[elem(&1, 0)]) |> Enum.sort()}
end

as_chosen = fn given ->
  %{epoch: Integer.to_string(given["epoch"]), signed: given["signature"], slots: Map.new(given["slots"], fn {server, slot} -> {named[server], Base.decode64!(slot)} end), tuples: given["slots"] |> Map.keys() |> Enum.map(&named[&1]) |> Enum.sort()}
end

before = %{epoch: "1", signed: "1", slots: %{"x" => "1", "y" => "1"}, tuples: ["x", "y"]}

# What's kept is the whole of one choice a device was told is kept, or what was there, if none was; or, `unless_told`,
# only where no device was told to do it again.
one_choice = fn givens, unless_told ->
  fn run ->
    told = for {who, {:ok, _}} <- run.results, do: as_chosen.(givens[who])
    again = Enum.any?(run.results, &match?({_, {:raised, _}}, &1))
    now = kept.()

    cond do
      unless_told and again -> nil
      now in told or (told == [] and now == before) -> nil
      true -> "#{if told == [], do: "nothing was kept", else: "a device was told its choice was kept"}, but the keys are #{inspect(now)}"
    end
  end
end

# Each device keeps server x and takes y off: the fewest blobs whose writes can mix.
same_epoch = %{laptop: choice.("laptop", 1, [x]), phone: choice.("phone", 1, [x])}
one_after = %{laptop: choice.("laptop", 1, [x]), phone: choice.("phone", 2, [x])}

raised = fn run -> Enum.find_value(run.results, fn {who, {:raised, why}} -> "#{who} raised: #{why}"; _ -> nil end) end

Explore.main([
  %{
    # Alice chooses which servers open her notes on her laptop and on her phone at once, both from epoch 1.
    name: "two devices choose the servers from one epoch at once",
    world: notes_world,
    requests: Map.new(same_epoch, fn {who, given} -> {who, choose.(given)} end),
    always: one_choice.(same_epoch, false)
  },
  %{
    # Alice's phone chooses from the epoch her laptop's choice just made, while the laptop's is still being written.
    name: "a device chooses the servers while another's choice is written",
    world: notes_world,
    requests: Map.new(one_after, fn {who, given} -> {who, choose.(given)} end),
    # The laptop's choice may be told to do it again: it's older.
    always: one_choice.(one_after, true)
  },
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
