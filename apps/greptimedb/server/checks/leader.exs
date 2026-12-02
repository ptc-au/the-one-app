# Who runs GreptimeDB, in every interleaving: `elixir apps/greptimedb/server/checks/leader.exs`.
#
# Server a is the leader, and saves GreptimeDB's metadata twice, as it does each minute (`GreptimeDB.Server`): it looks
# whether it's still the leader, flushes, and saves (`GreptimeDB.Leader.resume/2`, `save/3`). Meanwhile server b is
# elected (`elect/2`), as the server holding the database lease is, and starts from the snapshot it read, where it's
# still the leader then. Each change is a conditional write of the one blob, as `OneCore.Artifact.get_and_update/3`
# makes it (`conditional-writes`, `core/server/checks/assumptions.exs`), and either server may stop at any step. After
# each interleaving, the invariants: once b's election landed, nothing a wrote did, so a deposed leader never overwrites
# the metadata; and b started from the snapshot a last saved before it.
#
# Not checked, because no model can: that a stops GreptimeDB before b starts its own. GreptimeDB has no fencing of its
# writes to the bucket, so that rests on time, `@handover` against how often a leader looks (`GreptimeDB.Server`), which
# no doc bounds (`monotonic-clock`, `apps/database/server/checks/assumptions.exs`).
root = Path.expand("../../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:exqlite, "~> 0.43"}])
Code.require_file("apps/greptimedb/server/greptimedb/leader.ex", root)
alias GreptimeDB.Leader

defmodule Blob do
  # The blob, and every write that landed, in order, in a table each run makes afresh.
  def start do
    if :ets.whereis(:blob) != :undefined, do: :ets.delete(:blob)
    :ets.new(:blob, [:named_table, :public])
    :ets.insert(:blob, {:blob, %{"leader" => "a", "snapshot" => "s0"}, 0})
    :ets.insert(:blob, {:writes, []})
  end

  # `OneCore.Artifact.get_and_update/3`: read, change, and write only over what was read, or read again.
  def get_and_update(change) do
    {:ok, {was, tag}} =
      Explore.ask("read", {:read, "metadata"}, fn ->
        [{:blob, was, tag}] = :ets.lookup(:blob, :blob)
        {was, tag}
      end)

    case change.(was) do
      {get, ^was} ->
        get

      {get, now} ->
        {:ok, landed} =
          Explore.ask("write", {:write, "metadata"}, fn ->
            case :ets.lookup(:blob, :blob) do
              [{:blob, _, ^tag}] ->
                [{:writes, writes}] = :ets.lookup(:blob, :writes)
                :ets.insert(:blob, [{:blob, now, tag + 1}, {:writes, writes ++ [now]}])
                true

              _ ->
                false
            end
          end)

        if landed, do: get, else: get_and_update(change)
    end
  end

  def writes, do: :ets.lookup_element(:blob, :writes, 2)
end

# a's minute, twice: still the leader? Then a flush, and its snapshot saved.
leader = fn _world ->
  for snapshot <- ["s1", "s2"] do
    if Blob.get_and_update(&Leader.resume(&1, "a")) do
      Explore.step("flush")
      Blob.get_and_update(&Leader.save(&1, "a", snapshot))
    end
  end
end

# b elected, then started from the snapshot it read, where it's still the leader.
elected = fn _world ->
  was = Blob.get_and_update(&Leader.elect(&1, "b"))
  snapshot = if Leader.restore?(was, "b", false), do: was["snapshot"]
  if Blob.get_and_update(&Leader.resume(&1, "b")), do: {:started, snapshot}
end

always = fn run ->
  writes = Blob.writes()
  {before, after_elected} = Enum.split_while(writes, &(&1["leader"] != "b"))

  cond do
    Enum.any?(after_elected, &(&1["leader"] == "a")) ->
      "a's write landed after b was elected: #{inspect(writes)}"

    match?({:ok, {:started, _}}, run.results[:b]) and
        elem(run.results[:b], 1) != {:started, List.last([%{"snapshot" => "s0"} | before])["snapshot"]} ->
      "b started from #{inspect(elem(run.results[:b], 1))}, not what a last saved: #{inspect(writes)}"

    true ->
      nil
  end
end

Explore.main([
  %{
    name: "a leader saving each minute as another is elected",
    world: fn -> Blob.start() end,
    requests: %{a: leader, b: elected},
    crashes: 1,
    always: always
  }
])
