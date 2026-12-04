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
    {:ok, blob, _tag} = OneCore.Bucket.read(url)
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

world = fn plain, copies ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.jump(1_700_000_000_000)
    if plain, do: Explore.Bucket.put(Chrome.Kept.plain_name(session), plain)

    for {name, data} <- copies,
        do: Explore.Bucket.put("chrome/browsers/#{session}/#{name}", Base.encode64(copy_key.("chrome/browsers/#{session}/#{name}")) <> "|" <> data)
  end
end

# What opening the browser would start from, as `Chrome.Kept.read/3` reads it, by what's there with no step: the plain profile, else the newest copy.
kept = fn ->
  plain = Explore.Bucket.get(Chrome.Kept.plain_name(session))
  copies = Explore.Bucket.list_all("chrome/browsers/#{session}/")

  cond do
    plain -> plain
    copies != [] -> copies |> List.last() |> Explore.Bucket.get() |> String.split("|", parts: 2) |> List.last()
    true -> nil
  end
end

# Each copy is sealed under its own key: the browser's key and its name make it.
own_keys = fn ->
  Enum.all?(Explore.Bucket.list_all("chrome/browsers/#{session}/"), fn name ->
    [sealing, _] = name |> Explore.Bucket.get() |> String.split("|", parts: 2)
    Base.decode64!(sealing) == copy_key.(name)
  end)
end

# A browser starts from what's kept, runs and changes its profile, and stops, keeping it.
browser = fn after_read ->
  fn _world ->
    Chrome.Kept.with_file(fn file ->
      got = Chrome.Kept.read(session, key, file)
      read = if got, do: File.read!(file)
      # It runs a while.
      Explore.jump(60_000)
      File.write!(file, after_read)
      Chrome.Kept.put(session, key, file)
      Explore.jump(1_000)
      read
    end)
  end
end

# A browser that was running already stops, keeping its profile as it's now.
stops = fn profile ->
  fn _world ->
    Chrome.Kept.with_file(fn file ->
      File.write!(file, profile)
      Chrome.Kept.put(session, key, file)
    end)
  end
end

# Time passes, a step that goes before or after any other, even one that only reads the plain profile, as the name of a copy is made from the time the step before it ended.
time = fn _world ->
  Explore.step("time passes", {:write, Chrome.Kept.plain_name(session)})
  Explore.jump(1_000)
end

job = fn _world -> Chrome.Kept.seal_plain(session, key) end

raised = fn run -> Enum.find_value(run.results, fn {who, {:raised, why}} -> if(not (why =~ ~r/[Tt]he bucket/), do: "#{who} raised: #{why}"); _ -> nil end) end

# What every run keeps: its profile is a profile that was kept or is, each copy is under its own key, and where it
# said it kept one, that one is the newest.
always = fn expect_new ->
  fn run ->
    cond do
      raised.(run) -> raised.(run)
      not own_keys.() -> "a copy isn't sealed under its own key"
      kept.() not in ["old", "new"] -> "what's kept is #{inspect(kept.())}, which no one kept"
      Enum.any?(run.results, &match?({^expect_new, {:ok, _}}, &1)) and kept.() != "new" -> "#{expect_new} kept its profile, and what's kept is #{inspect(kept.())}"
      true -> nil
    end
  end
end

Explore.main([
  %{
    name: "a browser opens a plain kept profile as the job seals it",
    world: world.("old", []),
    requests: %{job: job, browser: browser.("new")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      read = case run.results[:browser] do {:ok, read} -> read; _ -> "old" end
      cond do
        read != "old" -> "the browser started from #{inspect(read)}, not the profile that was kept"
        true -> always.(:browser).(run)
      end
    end
  },
  %{
    name: "a browser that was running stops, keeping its profile, as the job seals the plain one it started from",
    world: world.("old", []),
    requests: %{job: job, browser: stops.("new"), time: time},
    crashes: 1,
    loses: 1,
    always: always.(:browser)
  },
  %{
    name: "two jobs seal a plain kept profile at once",
    world: world.("old", []),
    requests: %{one: job, two: job},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        raised.(run) -> raised.(run)
        not own_keys.() -> "a copy isn't sealed under its own key"
        kept.() != "old" -> "what's kept is #{inspect(kept.())}, not the profile that was kept"
        true -> nil
      end
    end
  },
  %{
    name: "the job seals a profile a browser stopped and kept meanwhile",
    world: world.("old", [{"1700000000000-aa", "new"}]),
    requests: %{job: job, browser: stops.("newer")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        raised.(run) -> raised.(run)
        not own_keys.() -> "a copy isn't sealed under its own key"
        Enum.any?(run.results, &match?({:browser, {:ok, _}}, &1)) and kept.() != "newer" -> "the browser kept its profile, and what's kept is #{inspect(kept.())}"
        kept.() not in ["new", "newer"] -> "what's kept is #{inspect(kept.())}, which no one kept"
        true -> nil
      end
    end
  }
])
