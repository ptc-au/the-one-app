defmodule GreptimeDB.Leader do
  @moduledoc pure: true
  @moduledoc """
  Which server runs GreptimeDB, the leader, as leader election over one blob of the app's artifact (`metadata`): who the
  leader is (`leader`, its server's key) and GreptimeDB's metadata as that leader last saved it (`snapshot`, as
  GreptimeDB's own `greptime cli meta snapshot save` makes it, in base64). It's only ever changed by a conditional
  write (`OneCore.Artifact.get_and_update/3`), so of two servers that change it at once, one write lands and the other
  is given what landed to decide again: the blob is the fencing, as GreptimeDB has none of its own.

  The server holding the app's database lease is elected each minute (its scheduled job `elect`), and a leader saves
  the snapshot each minute while the blob still names it. A leader that finds another named has lost, and stops
  GreptimeDB without saving or flushing anything more. These are what each decides, as plain functions of what it read,
  so they're checked alone (`apps/greptimedb/server/checks/leader.exs`).
  """

  @doc """
  The server `me` elected, for `OneCore.Artifact.get_and_update/3`: what was there (`was`, nil for nothing), and the
  blob naming `me` the leader, with the snapshot that was there. Not over another leader that hasn't saved a snapshot
  yet, as one that has just taken up GreptimeDB from its own disk (`resume/2`): a server elected then would start with
  none, and the tables it made would take the bucket's data of theirs for their own, by the same numbers. That one
  saves within a minute, and this is asked again in one.
  """
  def elect(%{"leader" => leader, "snapshot" => nil} = was, me) when leader != me, do: {was, was}
  def elect(was, me), do: {was, %{"leader" => me, "snapshot" => was && was["snapshot"]}}

  @doc "Whether `me` was elected over `was` (`elect/2`)."
  def elected?(was, me), do: not match?(%{"leader" => leader, "snapshot" => nil} when leader != me, was)

  @doc """
  `snapshot` saved by `me`, for `OneCore.Artifact.get_and_update/3`: `"kept"` with the blob naming `me` and that
  snapshot, where it still names `me`, and otherwise `"lost"`, changing nothing.
  """
  def save(%{"leader" => me}, me, snapshot), do: {"kept", %{"leader" => me, "snapshot" => snapshot}}
  def save(was, _me, _snapshot), do: {"lost", was}

  @doc """
  Whether `me`, just elected over `was`, waits before starting GreptimeDB: where another server was the leader, it
  may still be running GreptimeDB, writing to the same bucket, until it next tries to save and finds it lost, within a
  minute (`GreptimeDB.Server`).
  """
  def wait?(was, me), do: was != nil and was["leader"] not in [nil, me]

  @doc """
  Whether a server starts from the snapshot in `was` rather than from its own disk: wherever there is one. What's on
  its disk may be older than what another leader wrote since, even where the blob names it, as it does a server that
  was elected and started again before it took GreptimeDB up (2 Dec: one took up two days' old metadata so); and a
  server whose disk is new each time it starts (the Cloudflare fallback's) has none. Its own disk is only for the
  server that ran GreptimeDB before there was a snapshot (`resume/2`).
  """
  def restore?(was), do: was != nil and was["snapshot"] != nil

  @doc """
  A server starting with GreptimeDB's metadata on its disk (as after a restart) taking it up again without being
  elected, for `OneCore.Artifact.get_and_update/3`: `true`, with the blob naming it, where it's still the leader, or
  where there's no blob yet, as before leaders were elected, when the metadata was on the one server that ran it; and
  otherwise `false`, changing nothing.
  """
  def resume(nil, me), do: {true, elem(elect(nil, me), 1)}
  def resume(%{"leader" => me} = was, me), do: {true, was}
  def resume(was, _me), do: {false, was}

  @doc """
  The blob `was`, where `me` is still its leader (`resume/2` as `OneCore.Artifact.get_and_update/3` takes it, giving
  what was there), and otherwise `false`: what a server starting again starts from.
  """
  def resumed(was, me) do
    case resume(was, me) do
      {true, now} -> {was || now, now}
      {false, was} -> {false, was}
    end
  end
end
