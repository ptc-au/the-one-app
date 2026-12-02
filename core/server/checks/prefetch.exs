# What `one serve run` asks of the bucket for the server it starts, and tells it as it starts
# (`OneCore.Bucket.Prefetch`), checked in every interleaving with the server's own reads and writes of the same blob,
# another server's write, and the start ending: `elixir core/server/checks/prefetch.exs`. A read is never answered
# from before what this server wrote before it began, every answer is what the bucket held after the server was
# started, and nobody waits on an answer for ever.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:req, "~> 0.5"}])

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/bucket/prefetch.ex),
      do: Code.require_file(file, root)
end)

alias OneCore.Bucket.Prefetch

blob = "servers/k/members"
ask = JSON.encode!(%{read: blob})
version = fn -> with({:ok, data, _tag} <- OneCore.Bucket.read(blob), do: String.to_integer(data)) end

# The server was started with the blob at 1, and its last start asked for it.
world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Bucket.put(blob, "1")
  if :ets.whereis(:prefetch) != :undefined, do: :ets.delete(:prefetch)
  :ets.new(:prefetch, [:named_table, :public])
  :ets.insert(:prefetch, [{:state, Prefetch.new([ask])}, {:replies, %{}}])
end

# Each call of the process is one step, as it takes one message at a time.
call = fn label, f ->
  Explore.step(label, {:write, "prefetch"})
  [{:state, state}] = :ets.lookup(:prefetch, :state)
  {result, state, replies} = f.(state)
  [{:replies, was}] = :ets.lookup(:prefetch, :replies)
  :ets.insert(:prefetch, [{:state, state}, {:replies, Map.merge(was, Map.new(replies))}])
  result
end

# A waiter looks for its reply, a few times, and then gives up for the run: the invariant then looks whether it was
# ever replied.
await = fn who ->
  Enum.find_value(1..3, :never, fn _ ->
    Explore.step("#{who} waits", {:read, "prefetch"})
    [{:replies, replies}] = :ets.lookup(:prefetch, :replies)
    replies[who]
  end)
end

# A read as `OneCore.Bucket.S3` makes it: what was told, or else its own.
read = fn who ->
  answer =
    call.("#{who} asks", fn state ->
      case Prefetch.asked(state, ask, who) do
        {:answer, response, state} -> {{:answer, response}, state, []}
        {other, state} -> {other, state, []}
      end
    end)

  answer = if answer == :wait, do: await.(who), else: answer

  case answer do
    {:answer, response} -> {:told, response}
    :ask -> {:read, version.()}
    :never -> :never
  end
end

# `one serve run` reads the blob after the server started, and tells it.
program = fn _ ->
  {:ok, data, _tag} = OneCore.Bucket.read(blob)
  call.("told", fn state -> with({replies, state} <- Prefetch.told(state, ask, String.to_integer(data)), do: {:ok, state, replies}) end)
end

# This server writes 2, and reads it again.
writer = fn _ ->
  call.("wrote", fn state -> {:ok, Prefetch.wrote(state, blob), []} end)
  {:ok, _data, tag} = OneCore.Bucket.read(blob)
  wrote = OneCore.Bucket.replace(blob, "2", tag) == :ok
  {wrote, read.(:writer)}
end

done = fn _ -> call.("done", fn state -> with({_asked, replies, state} <- Prefetch.done(state), do: {:ok, state, replies}) end) end

stale = fn run ->
  [{:replies, replies}] = :ets.lookup(:prefetch, :replies)

  Enum.find_value(run.results, fn
    {:writer, {:ok, {true, {_how, n}}}} when n < 2 -> "the server read #{n} after it wrote 2"
    {who, {:ok, :never}} when not is_map_key(replies, who) -> "#{who} waited for an answer nobody gave"
    {who, {:ok, {_wrote, :never}}} when not is_map_key(replies, who) -> "#{who} waited for an answer nobody gave"
    _ -> nil
  end)
end

Explore.main([
  %{
    name: "the program tells the blob while the server reads it, writes it and reads it again, and the start ends",
    world: world,
    requests: %{program: program, reader: fn _ -> read.(:reader) end, writer: writer, done: done},
    always: stale
  },
  %{
    name: "another server writes the blob while the program tells it and this server writes and reads it",
    world: world,
    requests: %{
      program: program,
      writer: writer,
      other: fn _ -> with({:ok, _data, tag} <- OneCore.Bucket.read(blob), do: OneCore.Bucket.replace(blob, "3", tag)) end
    },
    always: stale
  }
])
