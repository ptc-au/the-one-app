# Which containers' images a sweep removes (`OneCore.Container.Image.prune/0`), in every interleaving with a deploy that
# builds a new image and names it in its app's listing only after: `elixir core/server/checks/images.exs`.
#
# The deploy keeps its image (`containers/<id>.tar`), then what built it (`containers/built/<hash>`), then the app's
# listing that names it, each one step, while a sweep reads what's in use, lists the bucket's images, reads what was
# unused at the sweep before and removes what the real `sweep/1` says: each a touch of `containers/`, as the sweep lists
# it whole. A day later, with the deploy ended (it ends within minutes: its build and upload each stop within 15),
# another sweep does the same. An image the app's build before used, and no longer, is in the bucket from the start,
# unused at the sweep before. After each interleaving:
# - what the app's listing names is in the bucket;
# - an image no build names, unused at two sweeps, is gone, with what built it.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])
Code.with_diagnostics([log: false], fn -> Code.require_file("core/server/lib/one_core/container/image.ex", root) end)

defmodule World do
  def start(unused) do
    if :ets.whereis(:bucket) != :undefined, do: :ets.delete(:bucket)
    :ets.new(:bucket, [:named_table, :public])
    :ets.insert(:bucket, [{"containers/old.tar"}, {"containers/old.json"}, {"containers/built/h-old"}])
    :ets.insert(:world, [{:built, %{"h-old" => "old"}}, {:listing, nil}, {:unused, unused}])
  end

  def get(key), do: :ets.lookup_element(:world, key, 2)
  def put(key, value), do: :ets.insert(:world, {key, value})
  def has?(key), do: :ets.member(:bucket, key)

  def deploy do
    Explore.step("the deploy keeps its image", {:write, "containers/"})
    :ets.insert(:bucket, [{"containers/new.tar"}, {"containers/new.json"}])
    Explore.step("the deploy keeps what built it", {:write, "containers/"})
    :ets.insert(:bucket, {"containers/built/h-new"})
    put(:built, Map.put(get(:built), "h-new", "new"))
    Explore.step("the deploy writes the listing", {:write, "listing"})
    put(:listing, "new")
  end

  # A sweep, as `prune/0` does it, each read and write one step where it's run beside the deploy (`steps`); `grace`
  # false is the sweep with no day's grace.
  def sweep(grace, steps \\ true) do
    step = fn label, touches -> if steps, do: Explore.step(label, touches) end
    step.("a sweep reads what's in use", {:read, "listing"})
    in_use = MapSet.new(List.wrap(get(:listing)))
    step.("a sweep lists the images", {:read, "containers/"})
    images = MapSet.new(for {"containers/" <> name} <- :ets.tab2list(:bucket), String.ends_with?(name, ".tar"), do: String.trim_trailing(name, ".tar"))
    built = Map.filter(get(:built), fn {hash, _id} -> has?("containers/built/#{hash}") end)
    step.("a sweep reads what was unused before", {:read, "containers/unused"})
    unused = if grace, do: get(:unused), else: images
    swept = OneCore.Container.Image.sweep(%{images: images, built: built, in_use: in_use, unused: unused})

    for key <- swept.remove do
      step.("a sweep removes #{key}", {:write, "containers/"})
      :ets.delete(:bucket, key)
    end

    step.("a sweep keeps what's unused", {:write, "containers/unused"})
    put(:unused, swept.unused)
  end
end

:ets.new(:world, [:named_table, :public])

named = fn _run ->
  listing = World.get(:listing)
  if listing && not World.has?("containers/#{listing}.tar"), do: "the listing names #{listing}, which isn't in the bucket"
end

swept = fn _run ->
  if World.get(:listing) == "new" and Enum.any?(~w(containers/old.tar containers/old.json containers/built/h-old), &World.has?/1),
    do: "the image no build names, unused at two sweeps, is still in the bucket"
end

# After each interleaving, a day on, with the deploy ended: another sweep, then what's left is checked.
scenario = fn name, grace ->
  %{
    name: name,
    world: fn -> World.start(MapSet.new(["old"])) end,
    requests: %{deploy: fn _ -> World.deploy() end, sweep: fn _ -> World.sweep(grace) end},
    always: fn run -> named.(run) || (World.sweep(grace, false) && (named.(run) || swept.(run))) end
  }
end

failed =
  for {name, grace, must_be_killed} <- [
        {"a sweep as a deploy builds an image, and another a day on", true, false},
        {"mutant: a sweep with no day's grace", false, true}
      ] do
    {interleavings, violated} = Explore.explore(scenario.(name, grace))

    case {Map.keys(violated), must_be_killed} do
      {[], false} -> IO.puts("ok     #{name}: #{interleavings} interleavings") && false
      {[why | _], true} -> IO.puts("ok     #{name}: killed as it must: #{why}") && false
      {[], true} -> IO.puts("BROKEN #{name}: it must be killed, and wasn't in #{interleavings} interleavings") || true
      {_, false} -> IO.puts("BROKEN #{name}:") || Enum.each(violated, fn {why, run} -> IO.puts("  #{why}\n    #{Enum.join(run.trace, "\n    ")}") end) || true
    end
  end

System.halt(if Enum.any?(failed), do: 1, else: 0)
