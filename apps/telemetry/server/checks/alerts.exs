# What AI used is counted once for each export, however late it's kept: `elixir apps/telemetry/server/checks/alerts.exs`.
#
# It runs the real `Telemetry.Alerts` and `Telemetry.Store` over the model checker's bucket and its SQLite fake for
# Telemetry's database (`tooling/explore`), while a server keeps exports, one of them named by a clock running behind,
# as no doc bounds one server's clock from another's, or kept long after it was named, as a buffer whose bucket was
# away keeps it. Each export says it used a different power of two tokens, so the sum tells which were counted. After
# each interleaving, and a look a minute on that nothing stops, each export was counted exactly once.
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

# An export of `tokens` used by a model, named as a server whose clock reads `ago` ms before the model checker's keeps it,
# and by its tokens, as its server, so an invariant tells which write landed.
keep = fn tokens, ago ->
  to = System.os_time(:nanosecond) - ago * 1_000_000
  at = DateTime.from_unix!(div(to, 1_000_000_000))
  hour = "otlp/#{Date.to_iso8601(at)}/#{String.pad_leading(to_string(at.hour), 2, "0")}"
  otlp = "m #{tokens} #{to}\n"
  OneCore.Artifact.write(own, "#{hour}/#{to}-t#{tokens}-#{byte_size(otlp)}.metrics", otlp)
end

# Half past midnight, so a minute on is the same hour, after what `first` does.
world = fn first ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    Explore.Database.start()

    Explore.once(fn ->
      Explore.jump(30 * 60_000)
      first.()
    end)
  end
end

# Telemetry looks every minute, as its job does.
looks = fn _world ->
  Telemetry.Alerts.evaluate(call)
  Explore.jump(60_000)
  Telemetry.Alerts.evaluate(call)
end

# After each interleaving a look a minute on that nothing stops, as the next minute's is: each export kept counted once, the
# server's where its write landed: done, though its answer may be lost, or late, or twice.
once = fn kept, more ->
  fn run ->
    Explore.jump(60_000)
    Telemetry.Alerts.evaluate(call)
    landed = for step <- run.trace, String.starts_with?(step, "server write "), not String.ends_with?(step, [", cut", ", dropped", ", late"]), uniq: true, do: step |> String.split(",") |> hd()
    kept = kept + Enum.sum(for step <- landed, {name, tokens} <- more, String.contains?(step, name), do: tokens)
    [%{"input" => counted}] = Explore.Database.query(nil, "select coalesce(sum(input), 0) as input from spending", [])
    if round(counted) != kept, do: "spending counted #{round(counted)} tokens of exports kept that used #{kept}, each a power of two"
  end
end

Explore.main([
  %{
    # Its first look reads what's kept from rollups, an export not rolled up yet too, in one transaction, its 15 days'
    # listings at once. With a server stopping too, each set of listings that ran before the stop is an interleaving
    # of its own: more than 30 minutes on four cores, so the first look is in the world here, and a request below.
    name: "Telemetry's next look after its first, as an export is kept",
    world: world.(fn -> keep.(1, 60_000) && Telemetry.Alerts.evaluate(call) end),
    requests: %{alerts: fn _world -> Telemetry.Alerts.evaluate(call) end, server: fn _world -> keep.(2, 0) end},
    crashes: 1,
    loses: 1,
    always: once.(1, [{"-t2-", 2}])
  },
  %{
    name: "Telemetry's first look and its next, as an export is kept and the bucket loses a call",
    world: world.(fn -> keep.(1, 60_000) end),
    requests: %{
      alerts: fn _world ->
        Telemetry.Alerts.evaluate(call)
        Telemetry.Alerts.evaluate(call)
      end,
      server: fn _world -> keep.(2, 0) end
    },
    loses: 1,
    always: once.(1, [{"-t2-", 2}])
  },
  %{
    name: "an export named 6 minutes before it's kept, as by a clock behind or a buffer whose bucket was away",
    world: world.(fn -> Telemetry.Alerts.evaluate(call) end),
    requests: %{alerts: looks, server: fn _world -> keep.(1, 6 * 60_000) && keep.(2, 0) end},
    crashes: 1,
    loses: 1,
    always: once.(0, [{"-t1-", 1}, {"-t2-", 2}])
  }
])
