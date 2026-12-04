# A database's lease, checked eight ways: `elixir apps/database/server/checks/lease.exs`.
#
# 1. Two servers that each think they may write the log's next entry, the one holding the lease committing a
#    transaction or handing it on as it stops, and one that couldn't reach it taking the lease over, for every reason
#    and state `Rules.taken/6` is given (`givens`), in every interleaving of the calls the bucket
#    could take, with the internet losing one and a server stopping partway. It runs `Database.Log` and
#    `Database.Lease.Rules` on One Core's own `Artifact` and `Bucket`, over the model checker's bucket
#    (`tooling/explore`).
# 2. What a copy answers: the holder writes as another server takes the lease and writes, which answers a caller, who
#    then asks the first, saying what it has seen (`_meta.session`), in every interleaving, with a server stopping
#    partway. The first answers by `Rules.answers/2` and `Rules.caught_up/1`, so never older than its caller has seen,
#    and only what the log had. The same without the marker must be killed, or this check can't tell. A step's place in
#    the interleaving stands for any time: whatever the servers' clocks do, it's one of these interleavings.
# 3. That no clock is read where it's decided (`Database.Lease.Rules`, which is pure: `Explore.require/2`): a clock
#    decides only how often a server looks at the log and how long it waits for another, so none, at any rate, jump or
#    sleep, makes it answer wrong.
# 4. Two servers opening a database whose lease was handed on, as one stopping hands it on, each holding it from what
#    it read once its write of the log's next entry is `:ok`, without reading the log again: never both.
# 5. A server starting alone on its network, with the lease its stopped build handed on, going from starting to running,
#    as what asks its apps' databases by itself (`OneCore.Jobs`, the `started` hook) asks once, in the order
#    `OneCore.Application` starts them: no call is refused, and the lease is held by the time they're done (liveness, the
#    run's end being the bound). Started beside the server, as before 4 Dec, or before it says it's running, must be
#    killed.
# 6. A server that kept its copy as it handed the lease on (`Database.Lease`'s `close/2`) opening the database again
#    as another server takes the lease, writes and hands it on: it reads the log after the entry its copy is at
#    (`Rules.from/2`) into the copy, with the real `Database.Log`, and what it holds is the database as the log has it
#    at the entry it holds from. A copy used without the entries after it, a version not compared, must be killed.
# 7. A server holding the lease stopping with a call in flight as its next build takes over by the same key, while a
#    peer is ready: the call is answered, the peer takes the lease only where neither build answers it, and the next
#    build holds it from the log at once. Handing it on as it says it's stopping, and ending with the call still
#    running, as before 4 Dec, must each be killed.
# 8. The log's entries before the older of the two newest snapshots removed (`Database.Log`'s `compact/2`), twice, as a
#    server cut off since it held the lease writes the next entry it knew of, one opening the database reads the log
#    slowly and takes the lease, and a restore brings back an old snapshot and entries: nothing answered as logged is
#    lost, nobody holds the lease from a log that moved on, and the database is whole, with a server stopping partway,
#    the one removing entries among them. The log without its floor must be killed.
# Where the lease goes, of the servers that may hold it, is `OneCore.Placement`'s, checked with calls in
# `core/server/checks/placement.exs`: part 1 here is what makes taking it at once from a holder that isn't ready safe,
# however wrongly it was judged, as the log's entry number is the fencing token that refuses a stale owner's writes.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Explore.require(
  root,
  ~w(core/server/lib/one_core/placement.ex core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex
     apps/database/server/database/log.ex apps/database/server/database/lease/rules.ex)
)

alias Database.{Log, Lease.Rules}

# What `Rules.taken/6` is given from outside the log is the environment's choice, and the scenarios give it each
# combination: why the server it follows didn't run a call (`Database.transaction/3`, `Database.Lease`'s `taken/4`),
# whether this server takes (`takes/1`: it may not be up, the relay may say it isn't ready, or it may be stopping,
# when it must take nothing, whatever the call), and whether its copy just failed.
whys = [:unanswered, :alone, :relayed, :cannot_run, :unready, :unrun]
takes = [true, :not_up, :not_active, :stopping]
givens = for why <- whys, takes <- takes, failed <- [false, true], do: {why, takes, failed}

# `elixir apps/database/server/checks/lease.exs trace-validation [hours] [command]` is trace validation: it runs what
# live servers said each rule was given and decided instead (`database lease <rule>`, `Database.Lease`'s `said/4`), read
# from its telemetry in GreptimeDB with that network's command (`one` if left out, `ptc` for PTC's), through the same `Rules`, and says,
# with each trace's id: each rule that decided otherwise here; each log entry two servers read as naming different
# servers, which the bucket's conditional writes rule out (`conditional-writes` in
# `core/server/checks/assumptions.exs`), as only they keep two servers from both holding the lease; and each value the
# scenarios here never give a rule, where they model the environment too narrowly.
trace_validation = fn hours, command ->
  sql = ~s|SELECT trace_id, "resource_attributes.host.name", "resource_attributes.service.version", span_events FROM opentelemetry_traces WHERE span_name = 'database lease' AND timestamp > now() - INTERVAL '#{hours} hours' ORDER BY timestamp|
  {out, 0} = System.cmd(command, ["greptimedb", "sql", "--sql", sql])
  # Each span from the network's telemetry in GreptimeDB (the skill `greptimedb`), as `trace`, `server` (its machine's
  # name), `attributes` and `events`, each at its time in milliseconds since 1970.
  at = fn time -> time |> String.slice(0, 26) |> NaiveDateTime.from_iso8601!() |> DateTime.from_naive!("Etc/UTC") |> DateTime.to_unix(:millisecond) end

  spans =
    for [trace, server, version, events] <- hd(JSON.decode!(out)["results"])["rows"],
        do: %{"trace" => trace, "server" => server, "attributes" => %{"service.version" => version}, "events" => Enum.map(events, &Map.put(&1, "at", at.(&1["time"])))}
  plain = fn
    %{server: _} = entry -> Map.delete(entry, :number)
    {number, %{server: _} = entry} -> {number, Map.delete(entry, :number)}
    other -> other
  end
  unreached = fn decided -> with({:unreached, _why} <- decided, do: {:unreached, "unreached"}) end

  said =
    # Where the lease goes is `OneCore.Placement`'s (`database lease place`), and before it `leaves_to`'s: neither is a rule here.
    for span <- spans, %{"name" => "database lease " <> rule, "attributes" => a} = event <- span["events"], rule not in ["place", "leaves_to"] do
      # Not `:safe`: what a rule is given names atoms of `Database` and `Database.Lease` (`:alone`, `:not_up`), which this
      # check doesn't load, and it's what the network's own servers said.
      given = a["one.lease.given"] |> Base.decode64!() |> :erlang.binary_to_term()
      %{rule: String.to_existing_atom(rule), given: given, decided: a["one.lease.decided"], database: a["one.database"], app: a["one.app"], server: span["server"], build: span["attributes"]["service.version"], trace: span["trace"], at: event["at"]}
    end

  # What the scenarios give each rule.
  checked = %{why: whys, takes: takes}

  found =
    # A rule said by a build from before it changed what it's given isn't this rule.
    said
    |> Enum.filter(&function_exported?(Rules, &1.rule, length(&1.given)))
    |> Enum.flat_map(fn %{rule: rule, given: given, decided: decided} = e ->
      args = Enum.map(given, fn list when is_list(list) -> Enum.map(list, plain) ; one -> plain.(one) end)
      did = inspect(unreached.(apply(Rules, rule, args)))
      at = "#{DateTime.from_unix!(e.at, :millisecond)} #{e.server} #{e.app} trace #{e.trace}"
      if(did != decided, do: ["#{at}: #{rule} decided #{decided} live, #{did} here: #{inspect(given)}"], else: [])
    end)

  # Each value no scenario gives a rule, how often it was given, by which builds, and when last.
  wide =
    said
    |> Enum.flat_map(fn
      %{rule: :taken, given: [_entries, _holder, why, _server, takes | _]} = e ->
        for {name, value} <- [why: why, takes: takes], value not in checked[name], do: {"taken was given #{name} #{inspect(value)}", e}

      _ ->
        []
    end)
    |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
    |> Enum.map(fn {value, said} ->
      "#{value} #{length(said)} times, by #{said |> Enum.map(& &1.build) |> Enum.uniq() |> Enum.join(", ")}, last at #{DateTime.from_unix!(Enum.max_by(said, & &1.at).at, :millisecond)}"
    end)

  # Whom each database's log entry names, by every server that read it.
  named =
    said
    |> Enum.flat_map(fn %{rule: rule, given: given} = e ->
      entries =
        case {rule, given} do
          {:found, [last | _]} -> [last]
          {:taken, [entries | _]} -> entries
          {:caught_up, [entry]} -> [entry]
          {:renewed, [{_number, entry} | _]} -> [entry]
          _ -> []
        end

      for %{server: server, number: number} <- entries, do: {{e.database, number}, {server, e}}
    end)
    |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
    |> Enum.filter(fn {_entry, read} -> read |> Enum.map(&elem(&1, 0)) |> Enum.uniq() |> length() > 1 end)
    |> Enum.map(fn {{database, number}, read} ->
      "database #{database}'s entry #{number} was read as naming #{read |> Enum.map(fn {server, e} -> "#{inspect(server)} (by #{e.server}, trace #{e.trace})" end) |> Enum.uniq() |> Enum.join(" and ")}: conditional-writes"
    end)

  counts = said |> Enum.frequencies_by(& &1.rule) |> Enum.map_join(", ", fn {rule, n} -> "#{rule} #{n}" end)
  IO.puts("#{length(said)} decisions of #{said |> Enum.map(& &1.database) |> Enum.uniq() |> length()} databases, by #{said |> Enum.map(& &1.server) |> Enum.uniq() |> length()} servers, in the last #{hours} hour(s): #{counts}")
  IO.puts("#{if found == [], do: "ok    ", else: "BROKEN"} each rule decides here as it did live: #{length(found)} not")
  for line <- Enum.take(found, 30), do: IO.puts("  " <> line)
  IO.puts("#{if named == [], do: "ok    ", else: "BROKEN"} every entry read names one server: #{length(named)} not")
  for line <- Enum.take(named, 30), do: IO.puts("  " <> line)
  IO.puts("#{if wide == [], do: "ok    ", else: "BROKEN"} the scenarios give each rule every value it was given live: #{length(wide)} not")
  for line <- wide, do: IO.puts("  " <> line)
  System.halt(if found == [] and named == [] and wide == [], do: 0, else: 1)
end

case System.argv() do
  ["trace-validation" | rest] -> trace_validation.(Enum.at(rest, 0, "1"), Enum.at(rest, 1, "one"))
  _ -> :check
end

artifact = struct(OneCore.Artifact, prefix: "users/alice/made/notes/db/")
entry = fn number -> with(data when is_binary(data) <- Explore.Bucket.get(artifact.prefix <> "log/" <> String.pad_leading("#{number}", 16, "0")), do: :erlang.binary_to_term(data)) end
commit = %{server: "h1", size: 1, pages: [{1, "a page"}]}

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: "h1"}))
end

# The holder logs entry 2: a transaction's write, answered only if that's `:ok`, or, as it stops, that it handed the
# lease on (`Database.Lease.terminate/3`).
holder = fn wrote -> fn _world -> Log.write(artifact, 2, wrote) end end

# A server that couldn't reach the holder reads what it logged after entry 1, takes the lease by writing the log's next
# entry where `taken` says so, and reads that entry again: it holds the lease where the log names it. Only entry 2 is
# read (`Log.since/2` reads it first, then 32 more at once, which are none here), so the model checker has one step for
# each.
taker = fn {why, takes, failed} -> fn _world ->
  entries = List.wrap(Log.entry(artifact, 2))
  number = 2 + length(entries)

  case Rules.taken(entries, "h1", why, "h2", takes, failed) do
    :take ->
      Log.write(artifact, number, %{server: "h2"})
      with :hold <- Rules.found(Log.entry(artifact, number), "h2", true), do: {:hold, number}

    other ->
      other
  end
end end

# Each scenario, `scenario`, explored with each of `givens`: how many interleavings in all, and each invariant violated,
# with what `taken` was given.
every = fn givens, scenario ->
  Enum.reduce(givens, {0, %{}}, fn given, {interleavings, broken} ->
    {more, found} = Explore.explore(scenario.(given))
    {interleavings + more, Explore.merge(broken, Map.new(found, fn {violation, run} -> {"#{violation} (given #{inspect(given)})", run} end))}
  end)
end

results =
  every.(for(wrote <- [commit, %{server: nil}], given <- givens, do: {wrote, given}), fn {wrote, given} -> %{
    name: "the holder logs a write or hands the lease on as another server takes the lease",
    world: world,
    requests: %{h1: holder.(wrote), h2: taker.(given)},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        wrote == commit and run.results[:h1] == {:ok, :ok} and match?({:ok, {:hold, _}}, run.results[:h2]) -> "both servers hold the lease"
        run.results[:h1] == {:ok, :ok} and entry.(2) != wrote -> "h1's entry 2 was answered as logged and isn't: #{inspect(entry.(2))}"
        match?({:ok, {:hold, _}}, run.results[:h2]) and entry.(elem(elem(run.results[:h2], 1), 1)) != %{server: "h2"} -> "h2 holds the lease the log doesn't give it"
        elem(given, 1) == :stopping and match?({:ok, {:hold, _}}, run.results[:h2]) -> "h2 is stopping and took the lease"
        elem(given, 1) == :not_active and match?({:ok, {:hold, _}}, run.results[:h2]) -> "h2 isn't the network's active server and took the lease"
        # As the network's Cloudflare fallback, just woken, took every lease from its home server (personal, 4 Dec).
        elem(given, 0) == :relayed and match?({:ok, {:hold, 2}}, run.results[:h2]) -> "h2 took the lease h1 held, which answers the relay"
        true -> nil
      end
    end
  } end)

# Part 2. h1 holds the lease with the log at entry 2, and commits a write as entry 3. h2, which couldn't reach it, takes
# the lease at entry 3 if that's free and logs a write as entry 4, answering the caller that it's done (`seen`, as
# `_meta.session` carries it back). The caller then asks h1, saying the newest entry it has seen, if `marked`; h1
# answers from its copy at once or after a look at its next entry, by `Rules`. `h1` is the entry h1's copy is at.
reads = fn marked ->
  world = fn ->
    world.()
    Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("2", 16, "0"), :erlang.term_to_binary(%{server: "h1", size: 1, pages: [{1, "h1's"}]}))
    if :ets.whereis(:reads) != :undefined, do: :ets.delete(:reads)
    :ets.new(:reads, [:named_table, :public])
    :ets.insert(:reads, [{:h1, 2}, {:seen, nil}])
  end

  copy = fn -> :ets.lookup_element(:reads, :h1, 2) end

  h1 = fn _world ->
    case Log.write(artifact, 3, %{server: "h1", size: 1, pages: [{1, "h1's write"}]}) do
      :ok -> :ets.insert(:reads, {:h1, 3}) && :ok
      other -> other
    end
  end

  h2 = fn {why, takes, failed} -> fn _world ->
    with :take <- Rules.taken(List.wrap(Log.entry(artifact, 3)), "h1", why, "h2", takes, failed),
         :ok <- Log.write(artifact, 3, %{server: "h2"}),
         :hold <- Rules.found(Log.entry(artifact, 3), "h2", true),
         :ok <- Log.write(artifact, 4, %{server: "h2", size: 1, pages: [{1, "h2's write"}]}) do
      Explore.step("h2 answers the caller")
      :ets.insert(:reads, {:seen, 4}) && :answered
    end
  end end

  caller = fn _world ->
    Explore.step("the caller asks h1")
    seen = :ets.lookup_element(:reads, :seen, 2)
    number = copy.()

    answer =
      case Rules.answers(number, if(marked, do: seen)) do
        :now -> :current
        :look -> Rules.caught_up(Log.entry(artifact, number + 1))
      end

    case answer do
      :current -> {:answered, number, seen}
      other -> other
    end
  end

  every.(givens, fn given -> %{
    name: "a caller asks h1 after h2 took the lease and wrote",
    world: world,
    requests: %{h1: h1, h2: h2.(given), caller: caller},
    crashes: 1,
    loses: 1,
    always: fn run ->
      case run.results do
        %{caller: {:ok, {:answered, number, seen}}} when is_integer(seen) and number < seen ->
          "the caller had seen entry #{seen} and was answered from entry #{number}: its own write was missing"

        %{caller: {:ok, {:answered, number, _seen}}} ->
          if entry.(number)[:server] != "h1", do: "h1 answered from entry #{number}, which the log doesn't have as h1's"

        %{h1: {:ok, :ok}, h2: {:ok, :answered}} ->
          "both h1 and h2 were told they logged entry 3"

        _ ->
          nil
      end
    end
  } end)
end

# Part 3. The log's holder handed it on at entry 1, as a server stopping does, and two servers open the database at
# once, each as `Database.Lease`'s `look` does: it reads the log, takes the lease where it's free by writing entry 2,
# and holds it where that write is `:ok`, from what it read and the entry it wrote, without reading the log again.
# Where the write isn't, it reads entry 2 and does what the log says.
opening =
  Explore.explore(%{
    name: "two servers open a database whose lease was handed on",
    world: fn ->
      world.()
      Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: nil}))
    end,
    requests:
      Map.new(~w(h1 h2)a, fn server ->
        {server,
         fn _world ->
           name = Atom.to_string(server)

           case Rules.found(List.last([Log.entry(artifact, 1) | List.wrap(Log.entry(artifact, 2))]), name, true) do
             :take ->
               case Log.write(artifact, 2, %{server: name}) do
                 :ok -> :hold
                 _taken -> Rules.found(Log.entry(artifact, 2), name, true)
               end

             other ->
               other
           end
         end}
      end),
    crashes: 1,
    loses: 1,
    always: fn run ->
      holding = for {server, {:ok, :hold}} <- run.results, do: Atom.to_string(server)

      cond do
        length(holding) > 1 -> "both servers hold the lease"
        holding != [] and entry.(2) != %{server: hd(holding)} -> "#{hd(holding)} holds the lease the log doesn't give it: #{inspect(entry.(2))}"
        true -> nil
      end
    end
  })


# Part 5. Entry 1 hands the lease on, as h1 stopping does, and h2 is the only server, starting. Its status is what
# `OneCore.Release` says (`starting`, then `running`), read where the lease process asks `takes/1` and where
# `Database.taken_over/3` asks `OneCore.Server.up?/0`. A call goes as `taken_over` has it for a lease the log gives
# nobody: the lease, asked to take it over (`:alone`), reads the log after entry 1 and asks `Rules.taken`; where that's
# `:not_up`, no other server is ready to run it, so h2 takes it (`:unrun`) only if it's up by then, and the call is
# refused otherwise. Where it takes, it writes entry 2 and holds the lease where the log names it.
status = fn caller -> Explore.step("#{caller} reads h2's status", {:read, "status"}) && :ets.lookup_element(:status, :h2, 2) end

call = fn caller ->
  takes = if status.(caller) == "running", do: true, else: :not_up
  entries = List.wrap(Log.entry(artifact, 2))

  took =
    case Rules.taken(entries, nil, :alone, "h2", takes, false) do
      :not_up -> if status.(caller) == "running", do: Rules.taken(entries, nil, :unrun, "h2", takes, false), else: :refused
      other -> other
    end

  case took do
    :take ->
      Log.write(artifact, 2, %{server: "h2"})
      Rules.found(Log.entry(artifact, 2), "h2", true)

    other ->
      other
  end
end

running = fn -> Explore.step("h2 is running", {:write, "status"}) && :ets.insert(:status, {:h2, "running"}) end
# One after the other, as the database's lease process takes them (`Database.Lease`).
callers = fn -> Enum.map([:jobs, :started], call) end

# How `OneCore.Application` orders them: `up` says it's running, waits until it's up, then starts them. The mutants are
# the order before 4 Dec, the clock started beside the server and the hook told before it said it was running, and
# starting them in `up` before it's running.
orders = %{
  up: %{h2: fn _world -> running.() && callers.() end},
  beside: %{h2: fn _world -> running.() && :running end, jobs: fn _world -> call.(:jobs) end, started: fn _world -> call.(:started) end},
  before_running: %{h2: fn _world -> (called = callers.()) && running.() && called end}
}

starting = fn order ->
  Explore.explore(%{
    name: "a server starting alone, as what asks its apps by itself asks",
    world: fn ->
      world.()
      Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: nil}))
      if :ets.whereis(:status) != :undefined, do: :ets.delete(:status)
      :ets.new(:status, [:named_table, :public])
      :ets.insert(:status, {:h2, "starting"})
    end,
    requests: orders[order],
    crashes: 0,
    loses: 0,
    always: fn run ->
      answers = Enum.flat_map(run.results, fn {_name, {:ok, answer}} -> List.wrap(answer) ; _ -> [] end)

      cond do
        :refused in answers -> "a call was refused: h2 wasn't up, and no other server was ready"
        entry.(2) != %{server: "h2"} -> "h2 is up and nobody holds the lease its apps need: #{inspect(entry.(2))}"
        true -> nil
      end
    end
  })
end

# Part 7. h1 holds the lease (entry 1) and stops as its next build takes over, which answers by the same key, `h1`, as
# `one serve run` takes an update; a call it took is still running, and h2, a peer that's ready (as the network's
# Cloudflare fallback is, awake), is asked for the database. Each decides where the lease goes as `Database.Lease` does,
# with the real `OneCore.Placement`: h1, as it says it's stopping, hands it on where `place/3` doesn't keep it there
# (`yields?/1`), and as its process ends, where it isn't `returning?/1`; h2, following h1, takes it at once where
# `place/3` doesn't keep it on h1 (`handed_on?/2`), and otherwise asks h1, taking it only where h1 doesn't answer, as
# it doesn't while it stops and until its next build has taken over: the lease moves only for a call in that gap. The
# next build starts once the one before has stopped, reads the log and holds what names `h1`. `rule` is how h1 decides
# and how h2 reads it: `:now`; `:before`, h1 handing the lease on as it says it's stopping and only a stopped holder
# kept (until 4 Dec), which must be found moving the lease and refusing the call; and `:no_drain`, nothing waiting for
# the call before h1's process ends (until 4 Dec), which must be found cutting it.
taking_over = fn rule, peered ->
  # What the relay says of h1, and what h1 says of itself, as each step leaves it.
  says = fn ->
    case :ets.lookup_element(:takeover, :h1, 2) do
      :running -> %{"server_ready" => true, "server_update_status" => "verifying"}
      :stopping -> %{"server_ready_reason" => "draining", "server_daemon_status" => "stopping", "server_update_status" => "verifying"}
      :stopped -> %{"server_ready_reason" => "stopped", "server_update_status" => "verifying"}
    end
  end

  returning? = fn presence -> if rule != :before, do: OneCore.Placement.returning?(presence), else: presence["server_ready_reason"] == "stopped" end
  # Where the lease goes, as `server` sees it held by `holder` (`Database.Lease`'s `placed/2`): of h1 and h2, h2 is
  # ready, and h1 only while it's running.
  placed = fn holder ->
    presence = says.()
    ready = Enum.filter(["h1", "h2"], &(&1 == "h1" and presence["server_ready"] == true or &1 == "h2" and peered))
    returning = if returning?.(presence), do: ["h1"], else: []
    OneCore.Placement.place(["h1", "h2"], OneCore.Placement.kept(ready, returning, holder), holder)
  end

  # h1 holds where the log's last entry names it, and h1 holds it here (it hasn't handed it on).
  last = fn -> Enum.reduce_while(2..9, entry.(1), fn n, was -> if e = entry.(n), do: {:cont, e}, else: {:halt, was} end) end
  next = fn -> Enum.find(2..9, &(entry.(&1) == nil)) end
  hand_on = fn -> Log.write(artifact, next.(), %{server: nil}) && :ets.insert(:takeover, {:handed, true}) end
  holds? = fn -> not :ets.lookup_element(:takeover, :handed, 2) and last.() == %{server: "h1"} end

  job = fn ->
    Explore.step("h1's job runs its transaction")

    cond do
      :ets.lookup_element(:takeover, :h1, 2) == :stopped -> :cut
      holds?.() -> :answered
      # Another took the lease, or may: the call is passed to it, where it's ready (`Database`'s `taken_over/3`).
      last.() == %{server: "h2"} or peered -> :passed
      true -> :refused
    end
  end

  old = fn ->
    Explore.step("h1 says it's stopping") && :ets.insert(:takeover, {:h1, :stopping})
    placing = placed.("h1")
    if rule == :before or (placing != [] and "h1" not in placing), do: hand_on.()
    # The call it took, its scheduled job's, answered from its copy where it still holds the lease, and refused
    # otherwise, as a stopping server takes nothing: run before its process ends, as `prep_stop/1` waits for it.
    answered = if rule != :no_drain, do: job.()
    Explore.step("h1's process ends")
    if holds?.() and (rule == :before or not returning?.(says.())), do: hand_on.()
    :ets.insert(:takeover, {:h1, :stopped})
    Explore.step("h1's next build takes over")
    found = Rules.found(last.(), "h1", false)
    :ets.insert(:takeover, {:next, found == :hold})
    {answered, found}
  end

  peer = fn ->
    case Explore.step("h2 reads the log") && Rules.found(last.(), "h2", true) do
      {:follow, "h1"} ->
        cond do
          "h1" not in placed.("h1") -> {:took, :at_once, Log.write(artifact, next.(), %{server: "h2"})}
          # Only the next build answers it: h1 refuses what it's asked once it says it's stopping (`OneCore.Server.close/1`).
          Explore.step("h2 asks h1") && (:ets.lookup_element(:takeover, :h1, 2) == :running and holds?.() or :ets.lookup_element(:takeover, :next, 2)) -> :asked
          true -> {:took, :unanswered, Log.write(artifact, next.(), %{server: "h2"})}
        end

      :take ->
        {:took, :free, Log.write(artifact, next.(), %{server: "h2"})}

      other ->
        other
    end
  end

  Explore.explore(%{
    name: "a holder stops with a call in flight as its next build takes over#{if peered, do: ", and a peer is ready"}",
    world: fn ->
      world.()
      if :ets.whereis(:takeover) != :undefined, do: :ets.delete(:takeover)
      :ets.new(:takeover, [:named_table, :public])
      :ets.insert(:takeover, [{:h1, :running}, {:handed, false}, {:next, false}])
    end,
    requests:
      Map.merge(
        %{h1: fn _world -> old.() end},
        Map.merge(if(peered, do: %{h2: fn _world -> peer.() end}, else: %{}), if(rule == :no_drain, do: %{job: fn _world -> job.() end}, else: %{}))
      ),
    crashes: 0,
    loses: 0,
    always: fn run ->
      took = with({:ok, {:took, how, _}} <- run.results[:h2], do: how, else: (_ -> nil))

      cond do
        took in [:at_once, :free] -> "h2 took the lease from h1 (#{took}) while h1 or its next build answered for it"
        match?({:ok, {:refused, _}}, run.results[:h1]) or run.results[:job] == {:ok, :refused} -> "the call h1 took was refused as it stopped"
        run.results[:job] == {:ok, :cut} -> "the call h1 took was cut as its process ended"
        took == nil and not match?({:ok, {_, :hold}}, run.results[:h1]) -> "h1's next build doesn't hold the lease, and nobody took it: #{inspect(run.results[:h1])}"
        true -> nil
      end
    end
  })
end

# Part 6. h1 held the lease to entry 2, a write of page 1, and handed it on at entry 3, keeping its copy at entry 2 in a
# file. h2 takes the lease at the log's next entry, logs a write of page 1 and hands it on, while h1 opens the database
# again from its copy, as it does once it has started again, taking the lease where the log says so. `blind` is h1
# using its copy without the log after it.
page = fn number -> with(%{pages: [{1, page}]} <- entry.(number), do: page, else: (_ -> nil)) end
kept_file = Path.join(System.tmp_dir!(), "lease-check-kept-#{System.pid()}.sqlite")

reopening = fn blind ->
  Explore.explore(%{
    name: "a server opens a database from the copy it kept, as another writes",
    world: fn ->
      world.()
      Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("2", 16, "0"), :erlang.term_to_binary(%{server: "h1", size: 1, pages: [{1, "h1's"}]}))
      Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("3", 16, "0"), :erlang.term_to_binary(%{server: nil}))
      File.write!(kept_file, "h1's")
    end,
    requests: %{
      h2: fn _world ->
        with :take <- Rules.found(List.last([Log.entry(artifact, 3) | List.wrap(Log.entry(artifact, 4))]), "h2", true),
             :ok <- Log.write(artifact, 4, %{server: "h2"}),
             :ok <- Log.write(artifact, 5, %{server: "h2", size: 1, pages: [{1, "h2's"}]}),
             do: Log.write(artifact, 6, %{server: nil})
      end,
      h1: fn _world ->
        from = Rules.from(2, Log.snapshot(artifact))
        entries = Log.since(artifact, from)
        number = from + length(entries)

        with :take <- Rules.found(List.last(entries) || Log.entry(artifact, from), "h1", true),
             :ok <- Log.write(artifact, number + 1, %{server: "h1"}) do
          :ok = Log.apply_entries(if(blind, do: [], else: entries), kept_file)
          {:hold, number + 1, File.read!(kept_file)}
        end
      end
    },
    crashes: 1,
    loses: 1,
    always: fn run ->
      with {:ok, {:hold, number, copy}} <- run.results[:h1],
           logged = 1..number |> Enum.map(page) |> Enum.reject(&is_nil/1) |> List.last(),
           true <- copy != logged do
        "h1 holds the lease from entry #{number} with its copy as #{inspect(copy)}, and the log has #{inspect(logged)}"
      else
        _ -> nil
      end
    end
  })
end

# Part 8. The log moves on past servers that are behind, and its old entries are removed (`Database.Log`'s `compact/2`).
# h2 held the lease from entry 3, wrote pages "b", "c" and "d" as entries 4 to 6, and handed it on at 7. In `:writer`,
# snapshots 2 and 4 are kept, and h2's process that keeps snapshot 6 runs now, removing snapshot 2 and the entries
# before 4, as h1, which held the lease to entry 2 and was cut off since, logs a write as entry 3, and a restore brings
# back what a backup made before held (snapshot 2, entries 1 to 3), writing each only where it's gone, as
# `Backups.Run.restore/2` does. In `:reader`, only snapshot 2 is kept, and h2's processes keep 4 and then 6, as h3 opens
# the database as `Database.Lease`'s `look` does, slowly: reads the newest snapshot's number, the log after it, takes
# the lease where it's free and reads the log into the copy it kept at entry 2, or the snapshot into a new one. They're
# two scenarios as together they're more interleavings than a check runs. A server may stop partway, the one removing
# entries among them. `blind` is the log without its floor: a write answered wherever it lands, and a read that ends
# where an entry is missing.
compacting = fn blind, part ->
  log = fn number -> artifact.prefix <> "log/" <> String.pad_leading("#{number}", 16, "0") end
  snapshot = fn number -> artifact.prefix <> "snapshot/" <> String.pad_leading("#{number}", 16, "0") end
  files = Map.new(~w(keep4 keep6 h3)a, &{&1, Path.join(System.tmp_dir!(), "lease-check-#{&1}-#{System.pid()}")})
  write = fn number, entry ->
    if blind, do: OneCore.Artifact.write(artifact, "log/" <> String.pad_leading("#{number}", 16, "0"), :erlang.term_to_binary(entry)), else: Log.write(artifact, number, entry)
  end
  since = fn from ->
    if blind, do: Stream.iterate(from + 1, &(&1 + 1)) |> Stream.map(&Log.entry(artifact, &1)) |> Enum.take_while(& &1), else: Log.since(artifact, from)
  end
  backup = [{log.(1), %{server: "h1"}}, {log.(2), %{server: "h1", size: 1, pages: [{1, "a"}]}}, {log.(3), %{server: "h2"}}]

  # The database as a server opening it now reads it: the newest snapshot, then the log after it.
  database = fn ->
    newest = Explore.Bucket.list_all(artifact.prefix <> "snapshot/") |> List.last()
    from = newest |> Path.basename() |> String.to_integer()
    after_it = Stream.iterate(from + 1, &(&1 + 1)) |> Stream.map(entry) |> Enum.take_while(& &1)
    pages = for %{pages: [{1, page}]} <- after_it, do: page
    {List.last([Explore.Bucket.get(newest) | pages]), from + length(after_it)}
  end

  open = fn open ->
    from = Rules.from(2, Log.snapshot(artifact))

    case since.(from) do
      :gone ->
        open.(open)

      entries ->
        number = from + length(entries)
        # Its copy kept at entry 2 where it's that, or the snapshot.
        read = fn -> if from == 2, do: File.write!(files.h3, "a") && Log.apply_entries(entries, files.h3), else: Log.restore(artifact, from, entries, files.h3) end
        copy = fn number -> with(:ok <- read.(), do: {:hold, number, File.read!(files.h3)}, else: (:gone -> open.(open))) end

        case Rules.found(List.last(entries) || Log.entry(artifact, from), "h3", true) do
          :take -> if write.(number + 1, %{server: "h3"}) == :ok, do: copy.(number + 1), else: open.(open)
          :hold -> copy.(number)
          other -> other
        end
    end
  end

  Explore.explore(%{
    name: "the log's old entries are removed as a server that's behind #{if part == :writer, do: "writes it", else: "reads it"}",
    world: fn ->
      world.()
      for {key, entry} <- backup, do: Explore.Bucket.put(key, :erlang.term_to_binary(entry))
      for {number, entry} <- [{4, %{server: "h2", size: 1, pages: [{1, "b"}]}}, {5, %{server: "h2", size: 1, pages: [{1, "c"}]}}, {6, %{server: "h2", size: 1, pages: [{1, "d"}]}}, {7, %{server: nil}}],
          do: Explore.Bucket.put(log.(number), :erlang.term_to_binary(entry))
      Explore.Bucket.put(snapshot.(2), "a")
      if part == :writer, do: Explore.Bucket.put(snapshot.(4), "b")
      File.write!(files.keep4, "b")
      File.write!(files.keep6, "d")
    end,
    requests:
      %{
        writer: %{
          keeper: fn _world -> Log.keep(artifact, 6, files.keep6) end,
          h1: fn _world -> write.(3, %{server: "h1", size: 1, pages: [{1, "h1's"}]}) end,
          restore: fn _world -> for({key, entry} <- [{snapshot.(2), "a"} | Enum.map(backup, fn {key, entry} -> {key, :erlang.term_to_binary(entry)} end)], do: OneCore.Bucket.write(key, entry)) && :restored end
        },
        reader: %{
          keeper: fn _world -> Log.keep(artifact, 4, files.keep4) && Log.keep(artifact, 6, files.keep6) end,
          h3: fn _world -> open.(open) end
        }
      }[part],
    crashes: 1,
    loses: 1,
    always: fn run ->
      {data, last} = database.()

      cond do
        run.results[:h1] == {:ok, :ok} -> "h1 was told its write is logged as entry 3, and nobody reads it"
        data != "d" -> "the database is #{inspect(data)} as a server opens it, not \"d\""
        match?({:ok, {:hold, _, _}}, run.results[:h3]) and run.results[:h3] != {:ok, {:hold, last, "d"}} -> "h3 holds the lease as #{inspect(run.results[:h3])}, and the log is at #{last} with the database as \"d\""
        true -> nil
      end
    end
  })
end

{interleavings, broken} = results
IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} the holder logs a write or hands the lease on as another server takes the lease: #{interleavings} interleavings")
for {violation, run} <- broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

{read_interleavings, read_broken} = reads.(true)
IO.puts("#{if read_broken == %{}, do: "ok    ", else: "BROKEN"} a caller asks h1 after h2 took the lease and wrote, saying what it has seen: #{read_interleavings} interleavings")
for {violation, run} <- read_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

# Without the marker a caller can see its own write missing: the check must find that, or it couldn't find it above.
{blind_interleavings, blind_broken} = reads.(false)
found = Map.keys(blind_broken) |> Enum.any?(&(&1 =~ "own write was missing"))
IO.puts("#{if found, do: "ok    ", else: "WEAK  "} without the marker the check finds a caller's own write missing (#{blind_interleavings} interleavings)#{if found, do: ": " <> hd(Map.keys(blind_broken))}")

{open_interleavings, open_broken} = opening
IO.puts("#{if open_broken == %{}, do: "ok    ", else: "BROKEN"} two servers open a database whose lease was handed on: #{open_interleavings} interleavings")
for {violation, run} <- open_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

{start_interleavings, start_broken} = starting.(:up)
IO.puts("#{if start_broken == %{}, do: "ok    ", else: "BROKEN"} a server starting alone has what asks its apps by itself ask once it's up: #{start_interleavings} interleavings")
for {violation, run} <- start_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

# Each order before `up` must be found refusing, or the check couldn't tell.
killed =
  for order <- [:beside, :before_running] do
    {mutant_interleavings, mutant_broken} = starting.(order)
    killed = Enum.any?(Map.keys(mutant_broken), &(&1 =~ "refused"))
    IO.puts("#{if killed, do: "ok    ", else: "WEAK  "} started #{order}, the check finds a call refused (#{mutant_interleavings} interleavings)#{if killed, do: ": " <> Enum.join(Map.keys(mutant_broken), "; ")}")
    killed
  end

{kept_interleavings, kept_broken} = reopening.(false)
IO.puts("#{if kept_broken == %{}, do: "ok    ", else: "BROKEN"} a server opens a database from the copy it kept, as another writes: #{kept_interleavings} interleavings")
for {violation, run} <- kept_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

# Its copy used without the log after it must be found stale, or the check couldn't tell.
{blind_kept_interleavings, blind_kept_broken} = reopening.(true)
stale = Map.keys(blind_kept_broken) |> Enum.any?(&(&1 =~ "its copy as"))
IO.puts("#{if stale, do: "ok    ", else: "WEAK  "} a kept copy used without the log after it is found stale (#{blind_kept_interleavings} interleavings)#{if stale, do: ": " <> hd(Map.keys(blind_kept_broken))}")
File.rm(kept_file)

over =
  for peered <- [false, true] do
    {over_interleavings, over_broken} = taking_over.(:now, peered)
    IO.puts("#{if over_broken == %{}, do: "ok    ", else: "BROKEN"} a holder stops with a call in flight as its next build takes over#{if peered, do: ", and a peer is ready"}: #{over_interleavings} interleavings")
    for {violation, run} <- over_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
    over_broken == %{}
  end

# The rules before must each be found out, or the check couldn't tell: handing the lease on as it says it's stopping
# moves it where a peer is ready, and refuses the call where none is; not waiting for the call cuts it.
mutants =
  for {rule, peered, found} <- [{:before, true, "h2 took"}, {:before, false, "refused"}, {:no_drain, false, "cut"}] do
    {_interleavings, broken} = taking_over.(rule, peered)
    killed = Enum.any?(Map.keys(broken), &(&1 =~ found))
    IO.puts("#{if killed, do: "ok    ", else: "WEAK  "} #{rule}#{if peered, do: " with a peer ready"}, the check finds #{found}: #{Enum.join(Map.keys(broken), "; ")}")
    killed
  end

compacted =
  for part <- [:writer, :reader] do
    {compact_interleavings, compact_broken} = compacting.(false, part)
    IO.puts("#{if compact_broken == %{}, do: "ok    ", else: "BROKEN"} the log's old entries are removed as a server that's behind #{if part == :writer, do: "writes", else: "reads"} it: #{compact_interleavings} interleavings")
    for {violation, run} <- compact_broken, do: IO.puts("  #{violation}\n  counterexample:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
    compact_broken == %{}
  end

# Without the floor, a write that landed where the log moved on must be found answered, and a server found holding a
# log that moved on, or the check couldn't tell.
floorless =
  for {part, found} <- [writer: "nobody reads it", reader: "h3 holds"] do
    {_interleavings, broken} = compacting.(true, part)
    killed = Enum.any?(Map.keys(broken), &(&1 =~ found))
    IO.puts("#{if killed, do: "ok    ", else: "WEAK  "} without the floor, the check finds #{found}: #{Enum.join(Map.keys(broken), "; ")}")
    killed
  end

System.halt(if not Enum.all?(compacted) or not Enum.all?(floorless) or not Enum.all?(over) or not Enum.all?(mutants) or kept_broken != %{} or not stale or broken != %{} or read_broken != %{} or open_broken != %{} or start_broken != %{} or not found or not Enum.all?(killed), do: 1, else: 0)
