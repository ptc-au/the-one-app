# What a browser's profile is kept as in the bucket (`Chrome.Kept`), checked in every interleaving the bucket could take
# its calls in, with a server that may stop partway: `elixir apps/chrome/server/checks/kept.exs`. It runs Chrome's own
# code over the model checker's bucket (`core/server/checks/explore/bucket.ex`), which keeps what the bucket guarantees
# and no more, with a stand-in for `OneCore.Sealed`: a blob there is its key and the file's bytes, sent and fetched by a
# link in one bucket step, which is what a presigned link's one PUT or GET is.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])
Logger.configure(level: :error)

defmodule OneCore.Sealed do
  def put(path, key, %{"url" => url}) do
    data = File.read!(path)
    :ok = OneCore.Bucket.write(url, Base.encode64(key) <> "|" <> data)
    byte_size(data)
  end

  def get(%{"url" => url}, key, path) do
    {:ok, blob, _tag} = with(:absent <- OneCore.Bucket.read(url), do: raise("the copy is gone"))
    [sealing, data] = String.split(blob, "|", parts: 2)
    if Base.decode64!(sealing) != key, do: raise("a copy was opened with a key that isn't its own")
    File.write!(path, data)
    byte_size(data)
  end
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex apps/chrome/server/kept.ex),
      do: Code.require_file(file, root)
end)

session = "users_alice_s"
key = :crypto.hash(:sha256, "alice's browser")
copy_key = fn name -> :crypto.mac(:hmac, :sha256, key, name) end

world = fn copies ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.jump(1_700_000_000_000)

    for {name, data} <- copies,
        do: Explore.Bucket.put("chrome/browsers/#{session}/#{name}", Base.encode64(copy_key.("chrome/browsers/#{session}/#{name}")) <> "|" <> data)
  end
end

# What opening the browser would start from, as `Chrome.Kept.read/3` reads it, by what's there with no step: the newest copy.
kept = fn ->
  case Explore.Bucket.list_all("chrome/browsers/#{session}/") do
    [] -> nil
    copies -> copies |> List.last() |> Explore.Bucket.get() |> String.split("|", parts: 2) |> List.last()
  end
end

# Each copy is sealed under its own key: the browser's key and its name make it.
own_keys = fn ->
  Enum.all?(Explore.Bucket.list_all("chrome/browsers/#{session}/"), fn name ->
    [sealing, _] = name |> Explore.Bucket.get() |> String.split("|", parts: 2)
    Base.decode64!(sealing) == copy_key.(name)
  end)
end

# A browser starts from what's kept, runs a while, changes its profile and stops, keeping it.
browser = fn after_read ->
  fn _world ->
    Chrome.Kept.with_file(fn file ->
      got = Chrome.Kept.read(session, key, file)
      read = if got, do: File.read!(file)
      Explore.jump(60_000)
      File.write!(file, after_read)
      Chrome.Kept.put(session, key, file)
      Explore.jump(1_000)
      read
    end)
  end
end

# Another browser's that was running stops, keeping its profile as it's then.
stops = fn profile ->
  fn _world ->
    Chrome.Kept.with_file(fn file ->
      File.write!(file, profile)
      Chrome.Kept.put(session, key, file)
    end)
  end
end

# A request that raised, but for the bucket not saying what it did, which is the network's to do. A copy gone between
# its listing and its reading raises "the copy is gone", which is no one's but ours: another's keep of a newer copy
# removed it, and opening must never fail for that.
raised = fn run -> Enum.find_value(run.results, fn {who, {:raised, why}} -> if(not (why =~ ~r/[Tt]he bucket/), do: "#{who} raised: #{why}"); _ -> nil end) end

Explore.main([
  %{
    # What's kept is never lost to another's stop: the browser starts from a profile that was kept, and what's kept
    # after is one that was, each copy under its own key.
    name: "a browser starts from what's kept as another's stop keeps a newer profile",
    world: world.([{"1700000000000-aa", "old"}]),
    requests: %{browser: browser.("new"), other: stops.("other")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      read = case run.results[:browser] do {:ok, read} -> read; _ -> "old" end

      cond do
        raised.(run) -> raised.(run)
        not own_keys.() -> "a copy isn't sealed under its own key"
        read not in ["old", "other"] -> "the browser started from #{inspect(read)}, which wasn't kept"
        kept.() not in ["old", "new", "other"] -> "what's kept is #{inspect(kept.())}, which no one kept"
        true -> nil
      end
    end
  },
  %{
    name: "two browsers stop at once, each keeping its profile",
    world: world.([{"1700000000000-aa", "old"}]),
    requests: %{one: stops.("one"), two: stops.("two")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        raised.(run) -> raised.(run)
        not own_keys.() -> "a copy isn't sealed under its own key"
        kept.() not in ["old", "one", "two"] -> "what's kept is #{inspect(kept.())}, which no one kept"
        Enum.any?(run.results, &match?({_, {:ok, _}}, &1)) and kept.() == "old" -> "a browser kept its profile, and what's kept is the one before"
        true -> nil
      end
    end
  }
])
