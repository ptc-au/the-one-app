# An app's builds deployed, rolled back and pruned (`OneCore.Apps.Store.listed/7`, `prune/1`) while a server starts on
# the live one, in every interleaving: `elixir core/server/checks/deploys.exs`. Two deploys at once never both win or
# both lose silently: each that says it's live is live, or the one before it after a later one, and of two that read
# the same listing, one is refused. The live build's files and the one before's are never removed, and a server that
# read the listing finds the files it named, unless two deploys landed since, which it finds as the next listing it's
# told of. It relies on a write conditional on a blob's ETag (`conditional-writes` in `assumptions.exs`), an ETag being
# the MD5 of the blob's bytes (`etag-md5`), and no delete taking a condition (`no-delete-condition`).
#
# `MUTANT=<name>` runs it on a changed `store.ex`, and each must say BROKEN, or this check can't tell:
# - `no-bump`: a prune writes the listing again without moving its generation on, so a deploy's write over the tag it
#   read before the prune still lands (as R2's ETag, an MD5, is the same for the same bytes) and names what was removed;
# - `unconditional`: a deploy writes its listing whatever it says now, so two deploys at once both say they're live.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

mutants = %{
  "no-bump" => {~s{|> Map.update!("generation", &(&1 + 1))}, ""},
  "unconditional" => {"Bucket.replace(listing(artifact), listing, tag)", "Bucket.update(listing(artifact), fn _ -> listing end)"}
}

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/apps/listings.ex),
      do: Code.require_file(file, root)

  # Only what the store's deploy, prune and reads use of the modules around it.
  Code.compile_string("""
  defmodule OneCore.Apps.Version do
    def code(files), do: Base.encode16(:crypto.hash(:sha256, :erlang.term_to_binary(files, [:deterministic])), case: :lower)
  end
  """)

  store = File.read!(Path.join(root, "core/server/lib/one_core/apps/store.ex"))

  store =
    case System.get_env("MUTANT") do
      nil ->
        store

      name ->
        {from, to} = Map.fetch!(mutants, name)
        if not String.contains?(store, from), do: raise("#{name}'s code isn't in store.ex any more: #{from}")
        String.replace(store, from, to)
    end

  Code.compile_string(store)
end)

alias OneCore.Apps.Store
app = "network/apps/notes"
listing = "network/deployed/network/notes"
# Each build's one file is named for its commit, so each step says whose it is.
file = fn commit -> "server/#{commit}.ex" end
files = fn commit -> %{file.(commit) => commit} end

# The live build is c1's, at generation 2, after c0's; and a build of c0 at generation 1 a deploy left that no listing names.
world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()

  for code <- ~w(c0.1 c1.2) do
    Explore.Bucket.put(Store.build(app, code) <> file.(Store.commit(code)), Store.commit(code))
    Explore.Bucket.put(Store.source_key(app, code), "zip")
  end

  Explore.Bucket.put(listing, JSON.encode!(%{generation: 2, code: "c1.2", before: "c0.1"}))
end

# A deploy of `commit`, as `OneCore.Apps.Deploy.deploy/5` and `Store.keep/8` make one: the listing read, the build
# named from it, then written and listed over what was read. Gives its build, and whether it says it's live.
deploy = fn commit ->
  was = Store.latest(app)
  code = Store.code(%{"commit" => commit}, files.(commit), was)
  next = JSON.encode!(%{generation: Store.generation(code), code: code, before: was && elem(was, 1)})
  {code, Store.listed(app, code, files.(commit), files.(commit), next, was) == :ok}
end

# A server starting: it reads the listing, then the files of the build it names.
start = fn ->
  {_generation, code, _tag} = Store.latest(app)
  {code, match?({:ok, _}, Store.file(app, code, file.(Store.commit(code))))}
end

listed = fn -> JSON.decode!(Explore.Bucket.get(listing)) end
present? = fn code -> Explore.Bucket.get(Store.build(app, code) <> file.(Store.commit(code))) == Store.commit(code) end

# Each build the listing names is all there, and what each deploy said is so.
kept = fn run ->
  %{"code" => code, "before" => before} = listed.()
  said = for {who, {:ok, {built, true}}} <- run.results, who in [:a, :b, :rollback], do: built

  cond do
    not present?.(code) -> "the live build #{code}'s files were removed"
    not present?.(before) -> "the build before, #{before}'s files were removed"
    Enum.any?(said, &(&1 not in [code, before])) -> "a deploy said it was live and isn't: #{inspect(said)}, listed #{code} after #{before}"
    true -> nil
  end
end

# A build's name is never listed again once it's neither live nor the one before, so one still listed was all along.
started = fn run ->
  %{"code" => live, "before" => before} = listed.()

  Enum.find_value(run.results, fn
    {:start, {:ok, {code, false}}} when code in [live, before] -> "a server read #{code} and found its files gone"
    _ -> nil
  end)
end

Explore.main([
  %{
    name: "two deploys at once and a prune while a server starts",
    world: world,
    requests: %{
      a: fn _ -> deploy.("c2") end,
      b: fn _ -> deploy.("c3") end,
      prune: fn _ -> Store.prune(app) end,
      start: fn _ -> start.() end
    },
    always: fn run -> kept.(run) || started.(run) end
  },
  %{
    name: "a roll back to the commit a prune is removing a build of, then a prune",
    world: world,
    requests: %{
      rollback: fn _ -> deploy.("c0") end,
      prune: fn _ -> [Store.prune(app), Store.prune(app)] end,
      start: fn _ -> start.() end
    },
    always: fn run -> kept.(run) || started.(run) end
  }
])
