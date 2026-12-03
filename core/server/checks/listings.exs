# The copy a server keeps of every app's listing (`OneCore.Apps.Listings`), checked in every interleaving with a deploy
# that replaces a listing twice meanwhile, and two reads of the server's at once that each keep what they read, in
# either order: `elixir core/server/checks/listings.exs`. What a read of the server gives is never older than what was
# deployed before it began, however the copy it kept was left.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/apps/listings.ex),
      do: Code.require_file(file, root)
end)

listing = "network/deployed/network/notes"
version = fn n -> JSON.encode!(%{generation: n, code: "c#{n}"}) end

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put(listing, version.(1))
  if :ets.whereis(:server) != :undefined, do: :ets.delete(:server)
  :ets.new(:server, [:named_table, :public])
  :ets.insert(:server, [{:cache, %{}}, {:deployed, 1}])
end

# A deploy replaces the listing only if it's what it read, as `OneCore.Apps.Store.keep/8` does, and says so once it has.
deploy = fn n ->
  with {:ok, _was, tag} <- OneCore.Bucket.read(listing),
       :ok <- OneCore.Bucket.replace(listing, version.(n), tag),
       do: :ets.insert(:server, {:deployed, n})
end

# A read of the server's: what was deployed before it began, and the number it read. The copy is the server's own file,
# which each read loads and saves.
read = fn ->
  [{:deployed, before}] = :ets.lookup(:server, :deployed)
  Explore.step("load the copy", {:read, "copy"})
  [{:cache, cached}] = :ets.lookup(:server, :cache)
  {versions, cache} = OneCore.Apps.Listings.latest(cached)
  Explore.step("save the copy", {:write, "copy"})
  :ets.insert(:server, {:cache, cache})
  {before, versions["network/apps/notes"]["generation"]}
end

stale = fn run ->
  Enum.find_value(run.results, fn
    {who, {:ok, reads}} ->
      Enum.find_value(List.wrap(reads), fn
        {before, read} when not is_integer(read) or read < before -> "#{who} read generation #{inspect(read)}, where #{before} was deployed before it began"
        _ -> nil
      end)

    _ ->
      nil
  end)
end

Explore.main([
  %{
    name: "a deploy replaces a listing twice while a server starts twice and syncs once, each keeping its copy",
    world: world,
    requests: %{
      deploy: fn _ -> deploy.(2) && deploy.(3) end,
      start: fn _ -> [read.(), read.()] end,
      sync: fn _ -> read.() end
    },
    always: stale
  }
])
