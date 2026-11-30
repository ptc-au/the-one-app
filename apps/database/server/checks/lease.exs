# A database's lease, checked four ways: `elixir apps/database/server/checks/lease.exs`.
#
# 1. Two servers that each think they may write the log's next entry, the one holding the lease committing a
#    transaction and one that couldn't reach it taking the lease over, in every order the bucket could take their
#    calls, with the internet losing one and a server stopping partway. It runs `Database.Log` and
#    `Database.Lease.Rules` on One Core's own `Artifact` and `Bucket`, over the explorer's bucket
#    (`tooling/explore`).
# 2. What a copy answers: the holder writes as another server takes the lease and writes, which answers a caller, who
#    then asks the first, saying what it has seen (`_meta.session`), in every order, with a server stopping partway. The first answers by `Rules.answers/2` and `Rules.caught_up/1`, so never
#    older than its caller has seen, and only what the log had. The same without the marker must break, or this check
#    can't tell. A step's order stands for any time: whatever the servers' clocks do, it's one of these orders.
# 3. That no clock is read where it's decided (`Database.Lease.Rules`, which is pure: `Explore.require/2`): a clock
#    decides only how often a server looks at the log and how long it waits for another, so none, at any rate, jump or
#    sleep, makes it answer wrong.
# 4. Two servers opening a database whose lease was handed on, as one stopping hands it on, each holding it from what
#    it read once its write of the log's next entry is `:ok`, without reading the log again: never both.
# 5. A laptop, whose machine sleeps, getting a call while the server holding the lease, whose machine doesn't, restarts
#    for an update or stops for good, in every order: it takes the lease only from one that stopped, and otherwise
#    leaves it to that server (`Rules.leaves_to/2`), whose call it waits for, so the lease doesn't go to the laptop
#    and back at every update (PTC's Surface, 30 Nov).
# 6. Two servers, the network's or the person's own, each reading the other's load right, stale or changing: the
#    lease ends on the one that ranks first, and a server that follows one that has handed it on, as it ranks below
#    the other, looks at the log before it passes that one a call.
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Explore.require(
  root,
  ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex
     apps/database/server/database/log.ex apps/database/server/database/lease/rules.ex)
)

alias Database.{Log, Lease.Rules}

# `elixir apps/database/server/checks/lease.exs replay [hours] [command]` runs what live servers said each rule was
# given and decided instead (`database lease <rule>`, `Database.Lease`'s `said/4`), read from Telemetry with that
# network's command (`one` if left out, `ptc` for PTC's), through the same `Rules`, and says, with each trace's id:
# each rule that decided otherwise here; each log entry two servers read as naming different servers, which the
# bucket's conditional writes rule out (`conditional-writes` in `core/server/checks/promises.exs`), as only they keep
# two servers from both holding the lease; and each value the scenarios here never give a rule, where they stand in
# for the world too narrowly.
replay = fn hours, command ->
  {out, 0} = System.cmd(command, ["telemetry", "spans", "--name", "database lease", "--hours", hours])
  spans = JSON.decode!(out)["spans"]
  # A network whose Telemetry is older than its spans' events (0.37.306) says none.
  if Enum.any?(spans, &(not is_map_key(&1, "events"))), do: raise("#{command}'s Telemetry gives no span events yet: it's older than 0.37.306")
  plain = fn
    %{server: _} = entry -> Map.delete(entry, :number)
    {number, %{server: _} = entry} -> {number, Map.delete(entry, :number)}
    other -> other
  end
  unreached = fn decided -> with({:unreached, _why} <- decided, do: {:unreached, "unreached"}) end

  said =
    for span <- spans, %{"name" => "database lease " <> rule, "attributes" => a} = event <- span["events"] do
      given = a["one.lease.given"] |> Base.decode64!() |> :erlang.binary_to_term([:safe])
      %{rule: String.to_existing_atom(rule), given: given, decided: a["one.lease.decided"], database: a["one.database"], app: a["one.app"], server: span["server"], trace: span["trace"], at: event["at"]}
    end

  # What the scenarios give each rule.
  checked = %{why: [:unanswered, :unrun], takes: [true, :not_up, :restarting], status: ["starting", "running", "stopping", "stopped"]}

  found =
    Enum.flat_map(said, fn %{rule: rule, given: given, decided: decided} = e ->
      args = Enum.map(given, fn list when is_list(list) -> Enum.map(list, plain) ; one -> plain.(one) end)
      did = inspect(unreached.(apply(Rules, rule, args)))
      at = "#{DateTime.from_unix!(e.at, :millisecond)} #{e.server} #{e.app} trace #{e.trace}"

      wide =
        case {rule, given} do
          {:taken, [_entries, _holder, why, _server, takes | _]} ->
            for {name, value} <- [why: why, takes: takes], value not in checked[name], do: "#{name} #{inspect(value)}"

          {:leaves_to, [_me, others]} ->
            for %{status: status} <- others, status not in checked.status, do: "a server saying #{inspect(status)}"

          _ ->
            []
        end

      if(did != decided, do: ["#{at}: #{rule} decided #{decided} live, #{did} here: #{inspect(given)}"], else: []) ++
        Enum.map(wide, &"#{at}: #{rule} was given #{&1}, which no scenario gives it")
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
  IO.puts("#{if found == [], do: "ok    ", else: "BROKEN"} each rule decides here as it did live, given what the scenarios give it: #{length(found)} not")
  for line <- Enum.take(found, 30), do: IO.puts("  " <> line)
  IO.puts("#{if named == [], do: "ok    ", else: "BROKEN"} every entry read names one server: #{length(named)} not")
  for line <- Enum.take(named, 30), do: IO.puts("  " <> line)
  System.halt(if found == [] and named == [], do: 0, else: 1)
end

case System.argv() do
  ["replay" | rest] -> replay.(Enum.at(rest, 0, "1"), Enum.at(rest, 1, "one"))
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

# The holder logs a transaction's write as entry 2, and the transaction is answered only if that's `:ok`.
holder = fn _world -> Log.write(artifact, 2, commit) end

# A server that couldn't reach the holder reads what it logged after entry 1, takes the lease if that's nothing, and
# reads the log again: it holds the lease where the log names it. Only entry 2 is read (`Log.since/2` reads it
# first, then 32 more at once, which are none here), so the explorer has one step for each.
taker = fn _world ->
  entries = List.wrap(Log.entry(artifact, 2))

  case Rules.taken(entries, "h1", :unanswered, "h2", true, false, nil) do
    :take ->
      Log.write(artifact, 2, %{server: "h2"})
      Rules.found(Log.entry(artifact, 2), "h2", true)

    other ->
      other
  end
end

results =
  Explore.explore(%{
    name: "the holder logs a write as another server takes the lease",
    world: world,
    requests: %{h1: holder, h2: taker},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        run.results[:h1] == {:ok, :ok} and run.results[:h2] == {:ok, :hold} -> "both servers hold the lease at entry 2"
        run.results[:h1] == {:ok, :ok} and entry.(2) != commit -> "a write was answered that isn't the log's entry 2: #{inspect(entry.(2))}"
        run.results[:h2] == {:ok, :hold} and entry.(2) != %{server: "h2"} -> "h2 holds the lease the log doesn't give it"
        true -> nil
      end
    end
  })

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

  h2 = fn _world ->
    with :take <- Rules.taken(List.wrap(Log.entry(artifact, 3)), "h1", :unanswered, "h2", true, false, nil),
         :ok <- Log.write(artifact, 3, %{server: "h2"}),
         :hold <- Rules.found(Log.entry(artifact, 3), "h2", true),
         :ok <- Log.write(artifact, 4, %{server: "h2", size: 1, pages: [{1, "h2's write"}]}) do
      Explore.step("h2 answers the caller")
      :ets.insert(:reads, {:seen, 4}) && :answered
    end
  end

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

  Explore.explore(%{
    name: "a caller asks h1 after h2 took the lease and wrote",
    world: world,
    requests: %{h1: h1, h2: h2, caller: caller},
    crashes: 1,
    loses: 1,
    # Every order, with a stop and a lost call, is about ten minutes: one switch is about one.
    switches: 1,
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
  })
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


# Part 5. p holds the lease at entry 1, and doesn't sleep; s, a laptop, gets a call. p says it's stopping, hands the
# lease on as entry 2, and either starts again and is back, taking the lease where it's free as it opens the database
# for the calls that wait for it, or `stays` stopped. s reads what p says, then what was logged after entry 1, and
# takes the lease or leaves it to p (`Rules.leaves_to/2`, `Rules.taken/7`), as `Database.Lease` does.
restart = fn stays ->
  # p says it's updating from when it's told to restart for an update until it's back, where it restarts at all.
  says = fn status, ready -> :ets.insert(:presence, {"p", %{ready: ready, status: status, updating: not stays and not ready, sleeps: false, overloaded: false, rank: {false, false, 0}}}) end
  touches = {:write, {:presence, "p"}}

  p = fn _world ->
    Explore.step("p says it's stopping", touches) && says.("stopping", false)
    Log.write(artifact, 2, %{server: nil})

    if stays do
      Explore.step("p has said nothing for a minute", touches) && says.("stopped", false)
      :stopped
    else
      Explore.step("p starts again", touches) && says.("starting", false)
      Explore.step("p is back", touches) && says.("running", true)
      last = List.last([Log.entry(artifact, 2) | List.wrap(Log.entry(artifact, 3))])

      case Rules.found(last, "p", true) do
        :take -> with(:ok <- Log.write(artifact, 3, %{server: "p"}), do: :hold)
        other -> other
      end
    end
  end

  s = fn _world ->
    Explore.step("s gets a call", {:read, {:presence, "p"}})
    [{"p", said}] = :ets.lookup(:presence, "p")
    entries = Enum.reject([Log.entry(artifact, 2), Log.entry(artifact, 3)], &is_nil/1)

    takes =
      case Rules.leaves_to(%{sleeps: true, overloaded: false, rank: {true, false, 0}}, [said]) do
        nil -> true
        :ready -> :not_up
        :restarting -> :restarting
      end

    case Rules.taken(entries, "p", :unanswered, "s", takes, false, nil) do
      :take -> with(:ok <- Log.write(artifact, length(entries) + 2, %{server: "s"}), do: {:took, said})
      # Passed to p, which is ready, or, where p isn't, refused at once, as `Database.transaction/3` does.
      :not_up -> {:passed, said}
      :restarting -> {:waits, said}
      other -> other
    end
  end

  Explore.explore(%{
    name: "a laptop gets a call as p #{if stays, do: "stops", else: "restarts"}",
    world: fn ->
      world.()
      Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: "p"}))
      if :ets.whereis(:presence) != :undefined, do: :ets.delete(:presence)
      :ets.new(:presence, [:named_table, :public])
      :ets.insert(:presence, {"p", %{ready: true, status: "running", updating: false, sleeps: false, overloaded: false, rank: {false, false, 0}}})
    end,
    requests: %{p: p, s: s},
    always: fn run ->
      case run.results do
        %{s: {:ok, {:took, %{updating: true} = said}}} ->
          "s, a laptop, took the lease while p, whose machine doesn't sleep, was #{said.status} to take an update"

        %{s: {:ok, {waits, %{status: "stopped"}}}} when waits in [:waits, :passed] ->
          "s left the lease to p, which had stopped"

        %{s: {:ok, {:waits, said}}} when stays ->
          "s's call waited for p, which was #{said.status} and doesn't come back"

        %{s: {:ok, {:waits, _said}}, p: {:ok, held}} when held != :hold ->
          "s's call waited for p, which came back and didn't take the lease: #{inspect(held)}"

        _ ->
          nil
      end
    end
  })
end


# Part 6. p holds the lease at entry 1, and q may hold it too; neither sleeps. Each is the network's or the person's own
# server (`scopes`, 0 for their own, 2 for the network's), knows whether it's overloaded itself, and reads what the
# other last said, which may be stale: every one of the 16 ways (`view`), and each with one of them changing at any
# step, as what's said flaps. p, hearing what the other said, hands the lease on where it leaves it to q
# (`Rules.leaves_to/2`, `Database.Lease`'s `yields?/1`), then gets a call. q, which read the log while p held it, gets a
# call too: where it `looks` and p would have handed the lease on, by what q reads of p, it looks at the log first
# (`Database.Lease`'s `handed_on?/2`), and otherwise passes the call to p. A server with a call reads the log: holding
# the lease, it runs it; following the other, it passes it there; where it's free, it takes it, unless it leaves it to
# the other, where it passes it there too. One passed a call runs it where it holds the lease or takes it, and
# otherwise says it can't, and the one that passed it takes it anyway (`:unrun`, `Database.transaction/3`). Nothing
# is lost or cut short here: what the log keeps of two servers writing at once is parts 1 to 4's, and this is only who
# decides to take it.
loaded = fn leaves_to, looks ->
  fn {{p_busy, q_busy, p_reads_q, q_reads_p} = from, to}, {p_scope, q_scope} ->
    scope = %{"p" => p_scope, "q" => q_scope}
    facts = fn server, overloaded -> %{ready: true, status: "running", updating: false, sleeps: false, overloaded: overloaded, rank: {false, overloaded, scope[server]}} end

    # What `server` knows of itself and reads of the other, as it is at this step: `{me, other}`.
    view = fn server ->
      Explore.step("#{server} reads the loads", {:read, {:views}})
      [{:view, {p_busy, q_busy, p_reads_q, q_reads_p}}] = :ets.lookup(:views, :view)
      if server == "p", do: {facts.("p", p_busy), facts.("q", p_reads_q)}, else: {facts.("q", q_busy), facts.("p", q_reads_p)}
    end

    leaves = fn server -> with {me, other} <- view.(server), do: leaves_to.(me, [other]) end
    other = %{"p" => "q", "q" => "p"}
    takes = fn server -> if leaves.(server) == nil, do: true, else: :not_up end

    # The log's newest entry and its number, read one entry at a time.
    newest = fn -> Enum.reduce_while(2..6, {1, Log.entry(artifact, 1)}, fn at, {number, last} -> if e = Log.entry(artifact, at), do: {:cont, {at, e}}, else: {:halt, {number, last}} end) end

    run = fn run, server, passed, tries ->
      {number, last} = newest.()

      case Rules.found(last, server, takes.(server) == true) do
        :hold ->
          {:ran, server, number}

        :take ->
          case Log.write(artifact, number + 1, %{server: server}) do
            :ok -> {:ran, server, number + 1}
            _taken when tries > 0 -> run.(run, server, passed, tries - 1)
            _taken -> :unreachable
          end

        {:follow, _holder} when passed ->
          :cannot_run

        {:follow, holder} ->
          case run.(run, other[server], true, tries) do
            :cannot_run ->
              {at, _last} = newest.()
              entries = for n <- (number + 1)..at//1, do: Log.entry(artifact, n)

              # Taken meanwhile, or by this server's own look, it goes by the log again.
              case Rules.taken(entries, holder, :unrun, server, takes.(server), false, nil) do
                :take ->
                  case Log.write(artifact, at + 1, %{server: server}) do
                    :ok -> {:ran, server, at + 1}
                    _taken when tries > 0 -> run.(run, server, passed, tries - 1)
                    taken -> taken
                  end

                moved when moved == :look or (is_tuple(moved) and tries > 0) ->
                  run.(run, server, passed, tries - 1)

                why ->
                  why
              end

            ran ->
              ran
          end
      end
    end

    p = fn _world ->
      handed = if leaves.("p") == :ready, do: Log.write(artifact, 2, %{server: nil})
      if handed == :ok, do: Explore.step("p has handed it on", {:write, {:handed}}) && :ets.insert(:views, {:handed, true})
      {handed, run.(run, "p", false, 2)}
    end

    # q follows p, as it read the log at entry 1: it looks at the log again before it passes p its call where p would
    # have handed the lease on, as q reads p, and otherwise passes it to p, which runs it from its copy where it still
    # holds it, and otherwise answers that it can't, as it knows.
    q = fn _world ->
      {me, p_said} = view.("q")
      looked = looks and leaves_to.(p_said, [me]) == :ready

      passed =
        if not looked do
          Explore.step("q passes its call to p", {:read, {:handed}})
          if :ets.lookup_element(:views, :handed, 2), do: :ets.insert(:views, {:blind, true}) && :cannot_run, else: {:ran, "p", 1}
        end

      with ran when ran in [nil, :cannot_run] <- passed, do: run.(run, "q", false, 2)
    end

    says = fn _world ->
      Explore.step("what's said changes", {:write, {:views}})
      :ets.insert(:views, {:view, to})
    end

    Explore.explore(%{
      name: "p and q, each reading the other's load",
      world: fn ->
        world.()
        Explore.Bucket.put(artifact.prefix <> "log/" <> String.pad_leading("1", 16, "0"), :erlang.term_to_binary(%{server: "p"}))
        if :ets.whereis(:views) != :undefined, do: :ets.delete(:views)
        :ets.new(:views, [:named_table, :public])
        :ets.insert(:views, [{:view, from}, {:handed, false}, {:blind, false}])
      end,
      requests: if(from == to, do: %{p: p, q: q}, else: %{p: p, q: q, says: says}),
      always: fn run ->
        results = [run.results[:q], with({:ok, {_handed, r}} <- run.results[:p], do: {:ok, r})]
        last = elem(newest.(), 1)
        # Rules of where it ends only where what's said is true and doesn't change.
        true_ = from == to and p_reads_q == q_busy and q_reads_p == p_busy
        {p_rank, q_rank} = {{false, p_busy, p_scope}, {false, q_busy, q_scope}}

        cond do
          bad = Enum.find(results, &(not match?({:ok, {:ran, _, _}}, &1))) ->
            "a call wasn't run: #{inspect(bad)}"

          bad = Enum.find(results, fn {:ok, {:ran, server, number}} -> entry.(number) != %{server: server} end) ->
            "#{inspect(bad)} ran where the log's entry doesn't name it: #{inspect(entry.(elem(elem(bad, 1), 2)))}"

          true_ and q_rank < p_rank and last == %{server: "p"} ->
            "p still holds the lease, where q ranks above it and both say so"

          true_ and q_rank >= p_rank and match?({:ok, {:ok, _}}, run.results[:p]) ->
            "p handed the lease on, where q doesn't rank above it and both say so"

          true_ and :ets.lookup_element(:views, :blind, 2) ->
            "q passed its call to p after p had handed the lease on, without looking at the log"

          true ->
            nil
        end
      end
    })
  end
end

every = for p_busy <- [false, true], q_busy <- [false, true], p_reads_q <- [false, true], q_reads_p <- [false, true], do: {p_busy, q_busy, p_reads_q, q_reads_p}
flip = fn view, at -> view |> Tuple.to_list() |> List.update_at(at, &(not &1)) |> List.to_tuple() end
views = for from <- every, to <- [from | for(at <- 0..3, do: flip.(from, at))], do: {from, to}

{orders, broken} = results
IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} the holder logs a write as another server takes the lease: #{orders} orders")
for {rule, run} <- broken, do: IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

{read_orders, read_broken} = reads.(true)
IO.puts("#{if read_broken == %{}, do: "ok    ", else: "BROKEN"} a caller asks h1 after h2 took the lease and wrote, saying what it has seen: #{read_orders} orders")
for {rule, run} <- read_broken, do: IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

# Without the marker a caller can see its own write missing: the check must find that, or it couldn't find it above.
{blind_orders, blind_broken} = reads.(false)
found = Map.keys(blind_broken) |> Enum.any?(&(&1 =~ "own write was missing"))
IO.puts("#{if found, do: "ok    ", else: "WEAK  "} without the marker the check finds a caller's own write missing (#{blind_orders} orders)#{if found, do: ": " <> hd(Map.keys(blind_broken))}")

{open_orders, open_broken} = opening
IO.puts("#{if open_broken == %{}, do: "ok    ", else: "BROKEN"} two servers open a database whose lease was handed on: #{open_orders} orders")
for {rule, run} <- open_broken, do: IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")

restarts =
  for stays <- [false, true] do
    {name, {orders, broken}} = {"a laptop gets a call as the server holding the lease #{if stays, do: "stops for good", else: "restarts"}", restart.(stays)}
    IO.puts("#{if broken == %{}, do: "ok    ", else: "BROKEN"} #{name}: #{orders} orders")
    for {rule, run} <- broken, do: IO.puts("  #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
    broken
  end

# Where p is the network's server and q the person's own, what each says of its load as it is, or q's load changing.
scoped = for from <- every, to <- [from, flip.(from, 1)], do: {from, to}
# What each says of its load, true.
told = for {p_busy, q_busy, p_reads_q, q_reads_p} = view <- every, p_reads_q == q_busy and q_reads_p == p_busy, do: view

loads =
  for {scopes, views} <- [{{0, 0}, views}, {{2, 0}, scoped}], view <- views do
    {orders, broken} = loaded.(&Rules.leaves_to/2, true).(view, scopes)
    for {rule, run} <- broken, do: IO.puts("BROKEN #{inspect(scopes)} #{inspect(view)}: #{rule}\n  order:\n    #{Enum.join(run.trace, "\n    ")}\n  answers: #{inspect(run.results)}\n")
    {orders, broken}
  end

{orders, loads} = {Enum.sum(for {orders, _} <- loads, do: orders), for({_, broken} <- loads, do: broken)}
IO.puts("#{if Enum.all?(loads, &(&1 == %{})), do: "ok    ", else: "BROKEN"} p and q, each reading the other's load (p busy, q busy, p reads q, q reads p), in each of 16 ways, and each with one of them changing, both the network's, or p the network's and q the person's own, q's changing: #{orders} orders")

# Before load counted, only a laptop left the lease to another: an overloaded server kept it, which the check must find.
before = fn me, others -> if me.sleeps, do: Rules.leaves_to(me, others) end
kept = Enum.flat_map(told, &Map.keys(elem(loaded.(before, true).({&1, &1}, {0, 0}), 1)))
found_kept = Enum.any?(kept, &(&1 =~ "still holds"))
IO.puts("#{if found_kept, do: "ok    ", else: "WEAK  "} where only a laptop leaves the lease, the check finds an overloaded server keeping it")

# A server that passed its call to the one it follows without looking at the log waited for one that had handed it on.
blind = Enum.flat_map(told, fn view -> Map.keys(elem(loaded.(&Rules.leaves_to/2, false).({view, view}, {0, 0}), 1)) end)
found_blind = Enum.any?(blind, &(&1 =~ "without looking"))
IO.puts("#{if found_blind, do: "ok    ", else: "WEAK  "} where q never looks first, the check finds it passing its call to p after p handed the lease on")

System.halt(if broken != %{} or read_broken != %{} or open_broken != %{} or not found or not found_kept or not found_blind or Enum.any?(restarts ++ loads, &(&1 != %{})), do: 1, else: 0)
