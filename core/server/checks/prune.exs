# An app's versions pruned (`OneCore.Apps.Store.prune/1`) while two deploys commit new ones and a server starts on
# the live one, in every interleaving: `elixir core/server/checks/prune.exs`. The live version's files and the one
# before's are never removed, and a server that read the listing finds the files it named, unless two deploys
# landed since, which a server finds as the next listing it's told of.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Code.with_diagnostics([log: false], fn ->
  for file <-
        ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/apps/listings.ex core/server/lib/one_core/apps/store.ex),
      do: Code.require_file(file, root)
end)

app = "network/apps/notes"
listing = "network/deployed/network/notes"
version = fn n -> JSON.encode!(%{number: n, code: "c#{n}"}) end

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put("#{app}/code/c1/server/c1.ex", "1")
  Explore.Bucket.put(listing, version.(1))
end

# A deploy as `OneCore.Apps.Store.keep/8` commits one: its files and the history entry first, then the listing,
# replaced only if it's what it read.
deploy = fn n ->
  with {:ok, was, tag} <- OneCore.Bucket.read(listing) do
    %{"number" => before, "code" => code} = JSON.decode!(was)
    OneCore.Bucket.write("#{app}/code/c#{n}/server/c#{n}.ex", "#{n}")
    OneCore.Bucket.write("#{app}/versions/" <> String.pad_leading("#{before}", 8, "0"), JSON.encode!(%{code: code, replaced: 0}))
    OneCore.Bucket.replace(listing, version.(n), tag)
  end
end

# A server starting: it reads the listing, then the files it names.
start = fn ->
  {:ok, listed, _tag} = OneCore.Bucket.read(listing)
  %{"number" => number, "code" => code} = JSON.decode!(listed)
  {number, match?({:ok, _, _}, OneCore.Bucket.read("#{app}/code/#{code}/server/#{code}.ex"))}
end

kept = fn ->
  %{"number" => number, "code" => code} = JSON.decode!(Explore.Bucket.get(listing))
  Explore.Bucket.get("#{app}/code/#{code}/server/#{code}.ex") != nil and
    (number == 1 or Explore.Bucket.list_all("#{app}/code/") |> length() >= 2)
end

Explore.main([
  %{
    name: "two deploys and a prune while a server starts on the live version",
    world: world,
    requests: %{
      deploy: fn _ -> [deploy.(2), deploy.(3)] end,
      prune: fn _ -> OneCore.Apps.Store.prune(app) end,
      start: fn _ -> start.() end
    },
    always: fn run ->
      cond do
        not kept.() ->
          "the live version's files, or the one before's, were removed"

        true ->
          Enum.find_value(run.results, fn
            {:start, {:ok, {number, false}}} -> if number >= 2, do: "a server read version #{number} and found its files gone"
            _ -> nil
          end)
      end
    end
  }
])
