defmodule GreptimeDB.Hold do
  @moduledoc """
  Which server runs GreptimeDB, as `hold.json` in GreptimeDB's bucket says: the network's active server, as the edge
  names it with an epoch (`OneCore.Servers.active/0`), once the one before it has stopped its GreptimeDB. GreptimeDB
  has no fencing of what it writes to its bucket, so two never run at once: the one that runs it holds the hold,
  `%{"by" => its key, "epoch" => the edge's, "until" => ms since 1970}`, and renews it each minute while the edge still
  names it; one that isn't named any more stops its GreptimeDB first and only then lets it go (`released/2`). Its
  container reads the hold too, as it starts and every 20 s, and runs only while it's its server's and hasn't run out,
  killing GreptimeDB within 30 s of that (`image/entrypoint.sh`), so one started late, or by a server that can't renew,
  stops by itself. A server named after it takes it once it's let go, or `@skew` past its `until`.

  Plain functions of what the hold says and the time, which `checks/hold.exs` runs through every interleaving.
  """

  @doc "How long a hold lasts once taken or renewed, in ms: three minutes, renewed each minute."
  def lease, do: 3 * 60_000

  # How far past a hold's `until` another takes it, in ms: the 30 s its container takes to stop after it, and what
  # clocks may differ by.
  @skew 60_000

  @doc """
  Whether `me`, which the edge names the network's active server in `epoch`, runs GreptimeDB at `now`, and the blob that
  says so: `{true, held}` where it held it already, or it's let go or ran out and no newer epoch's; else `{false, was}`.
  """
  def take(%{"by" => by, "until" => until} = was, me, _epoch, now) when by != me and until + @skew > now,
    do: {false, was}

  def take(%{"epoch" => newer} = was, _me, epoch, _now) when newer > epoch, do: {false, was}
  def take(_was, me, epoch, now), do: {true, %{"by" => me, "epoch" => epoch, "until" => now + lease()}}

  @doc "Whether `me` may run GreptimeDB on, at `now`, by the hold it last took, renewed or read, `held`."
  def holds?(%{"by" => me, "until" => until}, me, now), do: now < until
  def holds?(_held, _me, _now), do: false

  @doc "The blob once `me` stopped its GreptimeDB: run out now, where it's still `me`'s; else as it is."
  def released(%{"by" => me} = was, me), do: Map.put(was, "until", 0)
  def released(was, _me), do: was
end
