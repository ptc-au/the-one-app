# What a server does as the network's update tells it, for every way it can be: `elixir core/server/checks/release.exs`.
# `elixir core/server/checks/release.exs trace-validation [hours] [command]` is trace validation: it runs what live
# servers said they were given and decided instead (`server update decide`, `OneCore.Release`'s `said_decision/2`), read
# from its telemetry in GreptimeDB with that network's command (`one` if left out, `ptc` for PTC's), through the same `decide/5` and the
# same invariants, and says each it decided otherwise here, each that violated an invariant, and each given what `one
# serve` guarantees it never says (`assumed?` below), which the check's cases leave out.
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
# What the modules required here call of those that aren't (`OneCore.Servers`, `OneCore.Bucket` …) is never run here.
Code.compiler_options(ignore_module_conflict: true, no_warn_undefined: :all)
for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/builds.ex core/server/lib/one_core/release.ex core/server/lib/one_core/servers/aside.ex),
    do: Code.require_file(file, root)

alias OneCore.Release

builds = [nil, "0.1.0+100.a", "0.1.0+101.b", "0.1.0+102.c"]
programs = [nil, "0.1.0+49.p", "0.1.0+50.q", "0.1.0+51.r"]
told = [false, nil, "prepare", "go", "go_when_quiet", "deploy_edge"]
statuses = ~w(up_to_date downloading checked verifying)
targets = for program <- [nil, "0.1.0+50.q"], do: {"0.1.0+101.b", program}

# What `one serve` guarantees of what it says, and the updater of what it tells: an instruction it gives, a status `one
# serve` says, a pair being taken once it's checked and as it's verified, and none up to date, and while it downloads,
# none until it has read the latest builds, then the one it takes (`record.rs`); a pair newer than the build it runs,
# or that build with a newer `one` (`latest_pair`), or the build it runs as that build is verified; and a `one` that
# says its build says the one it takes with each pair, where one from before says neither.
assumed? = fn {told, target, status, running, _asked} ->
  {at, program, next, next_program} = {status["server_update_status"], status["program"], status["next_build"], status["next_program"]}

  told in [false, nil, "prepare", "go", "go_when_quiet", "deploy_edge"] and at in ~w(up_to_date downloading checked verifying) and
    (at == "downloading" or (at == "up_to_date") == (next == nil)) and
    (next == nil or OneCore.Builds.count(next) > OneCore.Builds.count(running) or
       (next == running and (at == "verifying" or (program != nil and OneCore.Builds.count(next_program) > OneCore.Builds.count(program))))) and
    (next_program == nil or program == nil or OneCore.Builds.count(next_program) >= OneCore.Builds.count(program)) and
    ((next == nil) == (next_program == nil) or elem(target, 1) == nil) and
    (program == nil) == (elem(target, 1) == nil)
end

cases =
  for told <- told, target <- targets, at <- statuses, running <- tl(builds), program <- programs, next <- builds,
      next_program <- programs, asked <- [nil, target, {"0.1.0+100.a", nil}],
      status = %{"server_update_status" => at, "program" => program, "next_build" => next, "next_program" => next_program},
      assumed?.({told, target, status, running, asked}),
      do: {told, target, status, running, asked}

newer? = fn a, b -> a != nil and b != nil and OneCore.Builds.count(a) > OneCore.Builds.count(b) end

# What it violated of the invariants above, or nil.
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

trace_validation = fn hours, command ->
  sql = ~s|SELECT trace_id, "resource_attributes.host.name", "resource_attributes.service.version", span_events FROM opentelemetry_traces WHERE span_name = 'server update' AND timestamp > now() - INTERVAL '#{hours} hours' ORDER BY timestamp|
  {out, 0} = System.cmd(command, ["greptimedb", "sql", "--sql", sql])
  # Each span from the network's telemetry in GreptimeDB (the skill `greptimedb`), as `trace`, `server` (its machine's
  # name), `attributes` and `events`, each at its time in milliseconds since 1970.
  at = fn time -> time |> String.slice(0, 26) |> NaiveDateTime.from_iso8601!() |> DateTime.from_naive!("Etc/UTC") |> DateTime.to_unix(:millisecond) end

  spans =
    for [trace, server, version, events] <- hd(JSON.decode!(out)["results"])["rows"],
        do: %{"trace" => trace, "server" => server, "attributes" => %{"service.version" => version}, "events" => Enum.map(events, &Map.put(&1, "at", at.(&1["time"])))}
  pair = fn list -> with [build, program] <- list, do: {build, program} end

  given =
    for span <- spans, %{"name" => "server update decide", "attributes" => a} = event <- span["events"] do
      said = Map.new(~w(told target status running asked decided), &{&1, JSON.decode!(a["one.update." <> &1])})
      decided = with(["prepare", from] <- said["decided"], do: {:prepare, from}) |> then(&if(is_binary(&1), do: String.to_atom(&1), else: &1))
      {span["server"], span["trace"], event["at"], {said["told"], pair.(said["target"]), said["status"], said["running"], pair.(said["asked"])}, decided}
    end

  IO.puts("#{length(given)} decisions said by #{given |> Enum.map(&elem(&1, 0)) |> Enum.uniq() |> length()} servers in the last #{hours} hour(s)")

  found =
    for {server, trace, at, c, decided} <- given,
        did = apply(Release, :decide, Tuple.to_list(c)),
        broke =
          (cond do
             not assumed?.(c) -> "given what `one serve` guarantees it never says"
             did != decided -> "decided #{inspect(decided)} live, #{inspect(did)} here"
             broke = why.(c, did) -> broke
             true -> nil
           end),
        broke != nil,
        do: "#{DateTime.from_unix!(at, :millisecond)} #{server} trace #{trace}: #{broke}: #{inspect(c)}"

  IO.puts("#{if found == [], do: "ok    ", else: "BROKEN"} #{length(found)} not as checked")
  for line <- Enum.take(found, 30), do: IO.puts("  " <> line)
  System.halt(if found == [], do: 0, else: 1)
end

case System.argv() do
  ["trace-validation" | rest] -> trace_validation.(Enum.at(rest, 0, "1"), Enum.at(rest, 1, "one"))
  _ -> :check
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
