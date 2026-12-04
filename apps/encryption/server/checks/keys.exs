# A person's key, kept encrypted to each device that holds it, and which servers open what's encrypted for them,
# checked in every interleaving the bucket could take its calls in, with a server that may stop partway:
# `elixir apps/encryption/server/checks/keys.exs`. It runs Encryption's own code on One Core's own `Artifact` and
# `Bucket`, over the model checker's bucket (`core/server/checks/explore/bucket.ex`), which keeps what the bucket guarantees and no more.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])
Logger.configure(level: :error)

# Encryption names the rest of One Core, which isn't loaded: only what these calls run is.
Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
                 core/server/lib/one_core/artifact.ex apps/encryption/server/encryption.ex),
      do: Code.require_file(file, root)
end)

# Made once the files above are loaded, so as a function call rather than a struct literal.
key = struct(OneCore.Artifact, prefix: "users/alice/encryption/key/")
device = String.duplicate("d", 64)
slot = fn -> with(data when is_binary(data) <- Explore.Bucket.get(key.prefix <> "devices/" <> device), do: JSON.decode!(data)["slot"]) end
asking? = fn -> Explore.Bucket.get(key.prefix <> "asking/" <> device) != nil end
hold = fn given -> fn _world -> Encryption.hold(key, device, "Alice's phone", "check", given) end end

world = fn had ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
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

notes_world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put(notes.prefix <> "keys/chosen", JSON.encode!(%{epoch: 1, slots: %{x => Base.encode64("1"), y => Base.encode64("1")}, signature: "1", signer: "alice"}))
end

# A device's choice of servers, as the sign-in page sends it: each server's slot, and its signature of which, at
# `was + 1`, as the page always asks.
choice = fn who, was, servers ->
  %{"epoch" => was + 1, "was" => was, "slots" => Map.new(servers, &{&1, Base.encode64(who)}), "signature" => who, "signer" => "alice"}
end

# Server z is newly on the network's list, as one given the network's keys puts itself there.
z = String.duplicate("c", 64)
named = %{x => "x", y => "y", z => "z"}

choose = fn given -> fn _world -> Encryption.keep(notes, given) end end

# What's there of the notes' keys: the epoch, whose signature, and whose slot each server holds.
as_chosen = fn chosen ->
  %{epoch: chosen["epoch"], signed: chosen["signature"], slots: Map.new(chosen["slots"], fn {server, slot} -> {named[server], Base.decode64!(slot)} end)}
end

kept = fn -> as_chosen.(JSON.decode!(Explore.Bucket.get(notes.prefix <> "keys/chosen"))) end
before = %{epoch: 1, signed: "1", slots: %{"x" => "1", "y" => "1"}}

# What's kept is the whole of one device's choice, or what was there. A device told its choice was kept finds it
# there, or one made after it; one whose server stopped, or that wasn't answered, may have had it kept or not.
one_choice = fn givens ->
  fn run ->
    told = for {who, {:ok, _}} <- run.results, do: as_chosen.(givens[who])
    now = kept.()

    cond do
      now not in [before | Enum.map(Map.values(givens), as_chosen)] -> "the keys are #{inspect(now)}, which is no device's whole choice"
      Enum.any?(told, &(&1 != now and &1.epoch >= now.epoch)) -> "a device was told its choice was kept, but the keys are #{inspect(now)}"
      true -> nil
    end
  end
end

# Each device keeps server x and takes y off.
same_epoch = %{laptop: choice.("laptop", 1, [x]), phone: choice.("phone", 1, [x])}
# The laptop takes y off, and the phone, from the epoch the laptop's choice made, keeps it.
kept_again = %{laptop: choice.("laptop", 1, [x]), phone: choice.("phone", 2, [x, y])}

# A server that holds the notes' keys hands them over (`Encryption.handed/4`), encrypting what its slot holds to
# another that holds none, which here says whose slot it came from and to whom.
hand = fn server, should -> fn _world -> Encryption.handed(notes, server, should, fn mine, to, had -> if(had == nil, do: "#{mine}>#{named[to]}") end) end end

# The same, also encrypting it again to each that holds a slot from before X-Wing, here "1", in its place.
upgrade = fn server, should -> fn _world -> Encryption.handed(notes, server, should, fn mine, to, had -> if(had in [nil, "1"], do: "#{mine}>#{named[to]}") end) end end

# A request that raised, but for the bucket not saying what it did, which is the network's to do.
raised = fn run -> Enum.find_value(run.results, fn {who, {:raised, why}} -> if(not (why =~ ~r/[Tt]he bucket/), do: "#{who} raised: #{why}"); _ -> nil end) end

# Nothing is chosen yet of Alice's new notes: no server holds their keys.
first_world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
end

# Two of her devices that hold her key are asked at once, by two servers waiting for the keys, to hand them over
# (`Encryption.from_device/2`), and each does from what it was told: the laptop to x and y, the phone, which heard of
# z, to x, y and z. Every epoch's keys come from her key, so both hand over the same keys.
first_choices = %{laptop: choice.("laptop", 0, [x, y]), phone: choice.("phone", 0, [x, y, z])}

Explore.main([
  %{
    name: "two devices hand a new artifact's keys over for the first time at once",
    world: first_world,
    requests: Map.new(first_choices, fn {who, given} -> {who, choose.(given)} end),
    crashes: 1,
    loses: 1,
    always: fn run ->
      now = with(json when is_binary(json) <- Explore.Bucket.get(notes.prefix <> "keys/chosen"), do: as_chosen.(JSON.decode!(json)))
      told = for {who, {:ok, _}} <- run.results, do: who

      # The one that comes second is told the other chose first, and the keys are there: what the server asks of the
      # next device, or of none, once it's told that.
      changed? = fn {_who, {:raised, why}} -> why =~ "was changed from another device"; _ -> false end

      cond do
        raised.(run) && not Enum.all?(Enum.filter(run.results, &match?({_, {:raised, _}}, &1)), changed?) -> raised.(run)
        Enum.any?(run.results, changed?) and now == nil -> "a device was told another chose first, and nothing is chosen"
        now not in [nil | Enum.map(Map.values(first_choices), as_chosen)] -> "the keys are #{inspect(now)}, which is no device's whole choice"
        told != [] and now == nil -> "#{Enum.join(told, " and ")} was told the keys were handed over, and none were"
        true -> nil
      end
    end
  },
  %{
    # Server z joined, and x and y, whose slots are from before X-Wing, each encrypt the keys again with X-Wing to
    # every server, z too, at once.
    name: "two servers encrypt the keys again with X-Wing at once",
    world: notes_world,
    requests: %{x: upgrade.(x, [x, y, z]), y: upgrade.(y, [x, y, z])},
    crashes: 1,
    loses: 1,
    always: fn run ->
      now = kept.()
      # Each slot is the first one or a copy of a slot a server held, made for that server.
      made_for? = fn {name, slot} -> slot == "1" or (slot =~ ~r/^1(>[xyz])+$/ and String.ends_with?(slot, ">" <> name)) end

      cond do
        raised.(run) -> raised.(run)
        not (Map.has_key?(now.slots, "x") and Map.has_key?(now.slots, "y")) -> "a server lost its slot: #{inspect(now)}"
        now.epoch != 1 -> "encrypting again changed the epoch: #{inspect(now)}"
        not Enum.all?(now.slots, made_for?) -> "a slot isn't one a holder made for it: #{inspect(now)}"
        Enum.any?(run.results, &match?({_, {:ok, :handed}}, &1)) and now.slots["z"] == nil -> "a server said it handed z the keys, and z holds none"
        true -> nil
      end
    end
  },
  %{
    # Alice chooses which servers open her notes on her laptop and on her phone at once, both from epoch 1.
    name: "two devices choose the servers from one epoch at once",
    world: notes_world,
    requests: Map.new(same_epoch, fn {who, given} -> {who, choose.(given)} end),
    crashes: 1,
    loses: 1,
    always: one_choice.(same_epoch)
  },
  %{
    # Alice's laptop takes server y off and stalls; her phone, from the epoch the laptop's choice made, keeps y.
    name: "a newer choice keeps a server an older one takes off",
    world: notes_world,
    requests: Map.new(kept_again, fn {who, given} -> {who, choose.(given)} end),
    # The laptop's choice may be told to do it again: it's older.
    crashes: 1,
    loses: 1,
    always: one_choice.(kept_again)
  },
  %{
    # Server z joined, and x and y, which both hold the notes' keys, hand them to it at once.
    name: "two servers hand a new server the keys at once",
    world: notes_world,
    requests: %{x: hand.(x, [x, y, z]), y: hand.(y, [x, y, z])},
    crashes: 1,
    loses: 1,
    always: fn run ->
      now = kept.()

      cond do
        raised.(run) -> raised.(run)
        Map.take(now.slots, ["x", "y"]) != %{"x" => "1", "y" => "1"} -> "a server lost its slot: #{inspect(now)}"
        now.epoch != 1 -> "handing over changed the epoch: #{inspect(now)}"
        now.slots["z"] not in [nil, "1>z"] -> "z was handed #{inspect(now.slots["z"])}"
        Enum.any?(run.results, &match?({_, {:ok, :handed}}, &1)) and now.slots["z"] == nil -> "a server said it handed z the keys, and z holds none"
        true -> nil
      end
    end
  },
  %{
    # Server y was taken off the network's list and z joined: x hands z the keys and takes y's, while Alice's laptop,
    # which hadn't heard, keeps x and y at the next epoch.
    name: "a server taken off loses its keys while a device chooses again",
    world: notes_world,
    requests: %{x: hand.(x, [x, z]), laptop: choose.(choice.("laptop", 1, [x, y]))},
    crashes: 1,
    loses: 1,
    always: fn run ->
      now = kept.()

      handed = [
        %{epoch: 1, signed: nil, slots: %{"x" => "1", "z" => "1>z"}},
        %{epoch: 2, signed: nil, slots: %{"x" => "laptop", "z" => "laptop>z"}}
      ]

      cond do
        now not in [before, as_chosen.(choice.("laptop", 1, [x, y])) | handed] -> "the keys are #{inspect(now)}, which nobody chose or handed"
        run.results[:x] == {:ok, :handed} and now.epoch == 1 and Map.has_key?(now.slots, "y") -> "x said it handed the keys over, and y still holds them"
        true -> nil
      end
    end
  },
  %{
    # Alice's phone is handed her key again (a new passkey unlocked it), and the server stops partway.
    name: "a device's slot handed over again, as the server stops partway",
    world: world.("old"),
    requests: %{hand: hold.("new")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        slot.() == nil -> "the device lost the slot it had"
        run.results[:hand] == {:ok, device} and (slot.() != "new" or asking?.()) -> "a hand-over that ended didn't leave the new slot"
        # Alone, with one call lost, the hand-over can find out all it did.
        run.results[:hand] not in [{:ok, device}, :cut] -> "a hand-over with nothing else at once ended #{inspect(run.results[:hand])}"
        true -> nil
      end
    end
  },
  %{
    # Two of Alice's devices that hold her key both hand it to her new phone at once.
    name: "two devices hand one device its slot at once",
    world: world.(nil),
    requests: %{laptop: hold.("from the laptop"), tablet: hold.("from the tablet")},
    crashes: 1,
    loses: 1,
    # Every interleaving, with a stop and a lost call, is more than an hour's.
    always: fn run ->
      cond do
        raised.(run) -> raised.(run)
        slot.() not in ["from the laptop", "from the tablet"] -> "the device was left with #{inspect(slot.())}"
        # One that stopped, or wasn't answered, after it handed the key over may not have taken the ask away.
        asking?.() and Enum.all?(run.results, &match?({_, {:ok, _}}, &1)) -> "the device still asks for a key it holds"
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
    loses: 1,
    always: fn run ->
      cond do
        slot.() == nil and not asking?.() -> "the device holds no key and no longer asks for one"
        run.results[:hand] not in [{:ok, device}, :cut] -> "a hand-over with nothing else at once ended #{inspect(run.results[:hand])}"
        true -> nil
      end
    end
  }
])
