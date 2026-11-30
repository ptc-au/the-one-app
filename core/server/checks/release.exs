# What a server does as the network's update tells it, for every way it can be: `elixir core/server/checks/release.exs`.
#
# `OneCore.Release.decide/5` is run, unchanged, for every instruction, update status, pair it checked, build it runs,
# and pair it said `prepare` for already, with a few builds of the server and of its `one`. It must keep what the
# network's update relies on of each server (the servers in `core/edge/checks/update.ts` keep these and no more):
# - it goes, now or in a quiet moment, only as it's told to, and only on the pair it was told to take, checked;
# - it says `prepare` only as it's told to, only where it isn't on that pair and hasn't checked it, or one as new or
#   newer in its build and its `one`, never while it's downloading or verifying, and once until it begins;
# - told to prepare a pair it isn't on, with nothing under way, it says `prepare`, so it says it began at once.
#
# And `OneCore.Servers.Aside.aside?/3`, for every way it can be behind or not, aside already or not, and its update
# status: one whose update is under way answers until it takes it in its turn, as the update relies on servers that
# answer meanwhile; one behind with none under way steps aside; one that isn't behind doesn't.
root = Path.expand("../../..", __DIR__)
Code.compiler_options(ignore_module_conflict: true)
for file <- ~w(core/server/lib/one_core/builds.ex core/server/lib/one_core/release.ex core/server/lib/one_core/servers/aside.ex),
    do: Code.require_file(file, root)

alias OneCore.Release

builds = [nil, "0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"]
programs = [nil, "0.1.0+49.p", "0.1.0+50.q", "0.1.0+51.r"]
told = [false, nil, "prepare", "go", "go_when_quiet", "deploy_edge"]
statuses = ~w(up_to_date downloading checked verifying)
targets = for program <- [nil, "0.1.0+50.q"], do: {"0.1.0+101.b", program}

cases =
  for told <- told, target <- targets, at <- statuses, running <- tl(builds), program <- programs, next <- builds,
      next_program <- programs, asked <- [nil, target, {"0.1.0+100.a", nil}],
      # As `one serve` says it: a pair being taken under way, newer than the build it runs, none up to date.
      (at == "up_to_date") == (next == nil),
      next == nil or OneCore.Builds.count(next) > OneCore.Builds.count(running),
      next_program == nil or program == nil or OneCore.Builds.count(next_program) >= OneCore.Builds.count(program),
      # A `one` that says its build says the one it takes with each pair, and one from before that says neither.
      (next == nil) == (next_program == nil) or elem(target, 1) == nil,
      (program == nil) == (elem(target, 1) == nil) do
    status = %{"server_update_status" => at, "program" => program, "next_build" => next, "next_program" => next_program}
    {told, target, status, running, asked}
  end

newer? = fn a, b -> a != nil and b != nil and OneCore.Builds.count(a) > OneCore.Builds.count(b) end

# What it broke of what's promised, or nil.
why = fn {told, {build, program} = target, status, running, asked}, did ->
  at = status["server_update_status"]
  checked = at == "checked" and Release.on?(target, %{"build" => status["next_build"], "program" => status["next_program"]})
  on = Release.on?(target, Map.put(status, "build", running))
  # A pair it checked that's as new as the target's or newer in both, its build and its `one`.
  checked_newer = at == "checked" and not newer?.(build, status["next_build"]) and not newer?.(program, status["next_program"])
  prepares = match?({:prepare, _}, did)

  cond do
    did in [:go, :go_when_quiet] and Atom.to_string(did) != told -> "goes, not told to"
    did in [:go, :go_when_quiet] and not checked -> "goes on a pair it hasn't checked"
    prepares and told != "prepare" -> "prepares, not told to"
    prepares and asked == target -> "says prepare again before it began"
    prepares and at in ~w(downloading verifying) -> "prepares while one is under way"
    prepares and (on or checked or checked_newer) -> "prepares a pair it's on or checked"
    told == "prepare" and at == "up_to_date" and not on and asked != target and not prepares -> "told to prepare a pair it isn't on, says nothing"
    true -> nil
  end
end

broken =
  for c <- cases, did = apply(Release, :decide, Tuple.to_list(c)), broke = why.(c, did), broke != nil, do: {broke, c, did}

IO.puts("#{length(cases)} ways a server can be told and be")

asides =
  for behind <- [true, false], was <- [true, false], at <- statuses,
      aside = OneCore.Servers.Aside.aside?(behind, was, at),
      broke =
        (cond do
           not behind and aside -> "steps aside while it isn't behind"
           behind and not was and at != "up_to_date" and aside -> "steps aside while its update is under way (#{at}), which it takes in its turn"
           behind and at == "up_to_date" and not aside -> "stays on an older build with no update under way, answering"
           behind and was and not aside -> "comes back while it's still behind"
           true -> nil
         end),
      broke != nil,
      do: {broke, {behind, was, at}, aside}

case Enum.uniq_by(broken ++ asides, &elem(&1, 0)) do
  [] ->
    IO.puts("ok     every one keeps what the network's update relies on")

  found ->
    for {why, c, did} <- found, do: IO.puts("BROKEN #{why}: #{inspect(c)} -> #{inspect(did)}")
    System.halt(1)
end
