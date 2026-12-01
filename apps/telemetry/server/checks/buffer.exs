# Each export a server's buffer is handed is kept exactly once: `elixir apps/telemetry/server/checks/buffer.exs`.
#
# It runs the real `Telemetry.Buffer`, its file on disk and `Telemetry.Held`, keeping through the real `OneCore.Bucket`
# over the model checker's bucket (`tooling/explore`), which may lose a write or its answer, hold it up or land it twice,
# while the server may stop at any step. After each interleaving, the server starts again from its file and keeps
# what it holds, as it does once it's back, and every export it was handed is in exactly one blob: one handed to it
# after it stopped never arrived (`erlang-signal-order`, `assumptions.exs`).
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:opentelemetry_api, "~> 1.4"}])
Logger.configure(level: :error)

defmodule OneCore.Call do
  defstruct [:own, :server, :folder]
end

defmodule Telemetry.Otlp do
  def signals, do: ~w(logs metrics traces)
end

Explore.require(root, ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
  core/server/lib/one_core/artifact.ex apps/telemetry/server/telemetry/rollup.ex apps/telemetry/server/telemetry/store.ex
  apps/telemetry/server/telemetry/held.ex apps/telemetry/server/telemetry/buffer.ex))

own = struct(OneCore.Artifact, prefix: "network/own/telemetry/")
file = Path.join(System.tmp_dir!(), "buffer-check-#{System.pid()}/buffered.otlp")
exports = for n <- 1..3, do: "<export #{n}>"

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  File.rm_rf!(Path.dirname(file))
  if :ets.whereis(:handed) != :undefined, do: :ets.delete(:handed)
  :ets.new(:handed, [:named_table, :public, :bag])
end

started = fn ->
  {:ok, buffer} = Telemetry.Buffer.init({"s1", file})
  buffer
end

added = fn buffer, otlp ->
  {:noreply, buffer} = Telemetry.Buffer.handle_cast({:add, own, "traces", otlp}, buffer)
  :ets.insert(:handed, {otlp})
  buffer
end

# Its keep, every 30 s.
kept = fn buffer ->
  Explore.jump(30_000)
  {:noreply, buffer} = Telemetry.Buffer.handle_info(:keep, buffer)
  buffer
end

# Two exports kept together, then a third, as the SDK exports one each minute and the buffer keeps every 30 s.
server = fn _world ->
  [first, second, third] = exports
  started.() |> added.(first) |> added.(second) |> kept.() |> added.(third) |> kept.()
end

Explore.main([
  %{
    name: "a server keeps what it's handed as the bucket loses a write or its answer and the server stops",
    world: world,
    requests: %{server: server},
    crashes: 1,
    loses: 1,
    always: fn _run ->
      # The server starts again from its file, and keeps what it holds, as its next minute does.
      started.() |> Map.put(:own, own) |> kept.()
      blobs = for key <- Explore.Bucket.list_all("network/own/telemetry/otlp/"), do: Explore.Bucket.get(key)
      kept =
        for otlp <- exports,
            handed = if(:ets.member(:handed, otlp), do: 1, else: 0),
            times = length(:binary.matches(IO.iodata_to_binary(blobs), otlp)),
            times != handed,
            do: "#{otlp}, handed to it #{handed} times, #{times} times"
      if kept != [], do: "kept #{Enum.join(kept, ", ")}, in #{length(blobs)} blobs"
    end
  }
])
