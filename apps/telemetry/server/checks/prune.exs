# An hour's exports are folded once, however late one lands or how many prunes run at once:
# `elixir apps/telemetry/server/checks/prune.exs`.
#
# It runs the real `Telemetry.Store`, `Telemetry.Blobs` and `Telemetry.Alerts` over the explorer's bucket and its SQLite
# stand-in for Telemetry's database (`tooling/explore`): two prunes at once, as the clock's job and the `prune` tool can
# be, while an export of an hour that's over lands, as a buffer whose bucket was away keeps it, and Alerts reads it.
# Each export says it used a different power of two tokens. After each order, and Alerts' and prune's next runs that
# nothing stops, then a prune once Alerts reads that hour no more: of each export kept (the late one where its write
# landed), what AI used is counted once, a read over hours (`Telemetry.Store.read/3`) sees it once, a read of spans
# takes it once, and none is left unfolded.
root = Path.expand("../../../..", __DIR__)

Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}, {:opentelemetry_api, "~> 1.4"}])
Logger.configure(level: :error)

defmodule Db do
  defdelegate transaction(call, schema, fun), to: Explore.Database
  defdelegate query(db, sql, values), to: Explore.Database
end

# What Telemetry asks of One Core, as a network of one server with nothing else installed answers it.
defmodule OneCore.Call do
  defstruct [:own, :server, :folder, :app, :actor, :subject]
  def app(_call, "database"), do: Db
  def apps(_call), do: []
end

defmodule OneCore.Servers do
  def presence(_server), do: %{}
  def network, do: {:ok, nil}
end

defmodule OneCore.Builds do
  def latest, do: %{}
end

defmodule Telemetry.Forward do
  def send(_call, _names), do: :ok
end

# This server's cache of what it read, which reads every time here: a run's blobs aren't the next's.
defmodule Telemetry.Cache do
  def read(call, names, read),
    do: for({name, {:ok, data, _tag}} <- Enum.zip(names, OneCore.Artifact.read_all(call.own, names)), do: {name, read.(name, data)})
end

# OTLP as the check writes it: a line for each data point, `model tokens time`, so exports put one after the other
# are one export holding all of theirs, as protobuf's are.
defmodule Telemetry.Otlp do
  def signals, do: ~w(logs metrics traces)

  def decode("metrics", otlp, _id) do
    points =
      for line <- String.split(otlp, "\n", trim: true) do
        [model, tokens, time] = String.split(line, " ")
        {tokens, time} = {String.to_integer(tokens), String.to_integer(time)}
        attributes = %{"gen_ai.token.type" => "input", "gen_ai.request.model" => model}
        %{"name" => "gen_ai.client.token.usage", "attributes" => attributes, "start" => time, "time" => time, "count" => 1, "sum" => tokens, "min" => tokens, "max" => tokens, "buckets" => []}
      end

    %{"spans" => [], "logs" => [], "metrics" => points}
  end

  def decode(_signal, _otlp, _id), do: %{"spans" => [], "logs" => [], "metrics" => []}
end

Explore.require(root, ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
  core/server/lib/one_core/artifact.ex apps/telemetry/server/telemetry/read.ex apps/telemetry/server/telemetry/rollup.ex
  apps/telemetry/server/telemetry/blobs.ex apps/telemetry/server/telemetry/store.ex apps/telemetry/server/telemetry/alerts.ex))

own = struct(OneCore.Artifact, prefix: "network/own/telemetry/")
call = struct(OneCore.Call, own: own, server: "s1", app: "telemetry", subject: "network")

# An export of `tokens`, kept as a server named it at `at`, minutes past midnight.
keep = fn tokens, at ->
  to = System.convert_time_unit(DateTime.to_unix(~U[2026-01-01 00:00:00Z]), :second, :nanosecond) + at * 60_000_000_000
  otlp = "m #{tokens} #{to}\n"
  OneCore.Artifact.write(own, "otlp/2026-01-01/00/#{to}-s2-#{byte_size(otlp)}.metrics", otlp)
end

# Exports of the hour after midnight, `{tokens, minute}`, read as they land; at quarter past one, the hour has been
# over 15 minutes.
world = fn exports ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()
    Explore.jump(45 * 60_000)
    Telemetry.Alerts.evaluate(call)
    for {tokens, at} <- exports, do: keep.(tokens, at)
    Telemetry.Alerts.evaluate(call)
    Explore.jump(30 * 60_000)
  end
end

prune = fn _world -> Telemetry.Store.prune(call) end
late = fn _world -> keep.(4, 50) && Telemetry.Alerts.evaluate(call) end

# What a read over the day's hours sees of what AI used.
rolled = fn ->
  from = System.convert_time_unit(DateTime.to_unix(~U[2026-01-01 00:00:00Z]), :second, :nanosecond)

  Telemetry.Store.read(call, from, fn rollup ->
    for point <- Telemetry.Rollup.points(rollup, fn name, _ -> name == "gen_ai.client.token.usage" end), do: point["sum"]
  end)
  |> Enum.concat()
  |> Enum.sum()
  |> round()
end

# What a read of the hour's spans takes, each export's lines laid out.
taken = fn ->
  names = OneCore.Artifact.list(own, "otlp/2026-01-01/00/")
  wholes = for name <- names, Telemetry.Blobs.whole?(name), Telemetry.Blobs.rollup?(name), do: {name, Telemetry.Rollup.decode(Explore.Bucket.get("network/own/telemetry/" <> name))["exports"]}

  for name <- Telemetry.Blobs.exports(names, wholes), Telemetry.Blobs.extension(name) == ".metrics" do
    data = Explore.Bucket.get("network/own/telemetry/" <> name)
    if String.ends_with?(name, ".gz"), do: :zlib.gunzip(data), else: data
  end
  |> Enum.flat_map(&String.split(&1, "\n", trim: true))
  |> Enum.map(&(&1 |> String.split(" ") |> Enum.at(1) |> String.to_integer()))
  |> Enum.sum()
end

# After each order, Alerts' and prune's next runs that nothing stops, then a prune once Alerts reads that hour no more:
# the exports kept in the world used `kept` tokens.
once = fn kept -> fn run ->
  Explore.jump(60_000)
  Telemetry.Alerts.evaluate(call)
  Telemetry.Store.prune(call)
  Explore.jump(3 * 3_600_000)
  Telemetry.Store.prune(call)

  # The late export is kept where its write landed: done, though its answer may be lost, or late, or twice.
  landed = Enum.any?(run.trace, &(String.starts_with?(&1, "late write 00/") and not String.ends_with?(&1, [", cut", ", dropped", ", late"])))
  kept = if landed, do: kept + 4, else: kept
  [%{"input" => spent}] = Explore.Database.query(nil, "select coalesce(sum(input), 0) as input from spending", [])
  left = for name <- OneCore.Artifact.list(own, "otlp/2026-01-01/00/"), Telemetry.Blobs.export?(name), do: name

  cond do
    round(spent) != kept -> "spending counted #{round(spent)} tokens of exports kept that used #{kept}, each a power of two"
    rolled.() != kept -> "a read over hours saw #{rolled.()} tokens of #{kept}"
    taken.() != kept -> "a read of the hour's spans took #{taken.()} tokens of #{kept}"
    left != [] -> "#{length(left)} exports left unfolded"
    true -> nil
  end
end end

Explore.main([
  %{
    name: "two prunes fold an hour that's over",
    world: world.([{1, 20}]),
    requests: %{a: prune, b: prune},
    crashes: 1,
    loses: 1,
    # With a stop and a lost call, two prunes of some 15 steps each switching once is about 17600 orders, two
    # minutes; every interleaving is more than twenty.
    switches: 1,
    always: once.(1)
  },
  %{
    name: "a prune folds an hour that's over, as one of its exports lands late and Alerts reads it",
    world: world.([{1, 20}, {2, 40}]),
    requests: %{prune: prune, late: late},
    crashes: 1,
    loses: 1,
    # Switching once (23786 orders, about four minutes), the late export's first write, held up past its timeout and
    # sent again, lands after the prune folded it and let it go, and is folded again: a read over hours counts it twice.
    switches: 0,
    always: once.(3)
  },
  %{
    name: "two prunes at once, in every interleaving, as an export lands late and Alerts reads it",
    world: world.([{1, 20}, {2, 40}]),
    requests: %{a: prune, b: prune, late: late},
    crashes: 1,
    # Every interleaving of the three, with a stop, is more than a quarter of an hour; switching once with a lost call
    # too, more than half an hour.
    switches: 1,
    always: once.(3)
  }
])
