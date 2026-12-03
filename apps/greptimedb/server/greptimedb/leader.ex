defmodule GreptimeDB.Leader do
  @moduledoc pure: true
  @moduledoc """
  Which server runs GreptimeDB, the leader, as leader election over one blob of the app's artifact (`metadata`): who the
  leader is (`leader`, its server's key) and GreptimeDB's metadata as that leader last saved it (`snapshot`, as
  GreptimeDB's own `greptime cli meta snapshot save` makes it, in base64), and until when a leader elected in another's
  place waits before it starts (`until`, `waits/3`). It's only ever changed by a conditional
  write (`OneCore.Artifact.get_and_update/3`), so of two servers that change it at once, one write lands and the other
  is given what landed to decide again: the blob is the fencing, as GreptimeDB has none of its own.

  The server holding the app's database lease is elected each minute (its scheduled job `elect`), and a leader saves
  the snapshot each minute while the blob still names it, saying when (`saved`), which is its lease: it isn't replaced
  while it saved within `@lease`, so a leader whose server restarts takes GreptimeDB up again as it starts, rather than
  the lease holder, which moves at each release, taking it over and waiting out `@handover` (2-3 Dec: GreptimeDB was
  ready 70% of the day, down 2 to 4 min at each restart, dig F). A leader that finds another named has lost, and stops
  GreptimeDB without saving or flushing anything more. These are what each decides, as plain functions of what it read,
  so they're checked alone (`apps/greptimedb/server/checks/leader.exs`).
  """

  # How long a server elected in another's place waits before it starts GreptimeDB, in ms: that one may still be
  # running it, writing to the same bucket, until it next looks whether it's still the leader, within a minute
  # (`GreptimeDB.Server`), and finds it lost.
  @handover 75_000

  # How long a leader that saved is the leader still, in ms, however it restarts meanwhile: three of its saves, one a
  # minute, so one that missed a save or two, as a slow bucket makes it, isn't replaced. Its `saved` is its own wall
  # clock, read against the elected server's, as NTP keeps them within milliseconds.
  @lease 180_000

  # GreptimeDB outlives its server's runtime, so the next one takes it up as it runs, rather than waiting 1 to 2 min for
  # it to open its tables from the bucket again at every restart (`GreptimeDB.Server`). So that one no runtime watches
  # any more (its server gone, or no longer the leader) stops before another starts, it stops itself once its runtime
  # hasn't touched its heartbeat for `@heartbeat_timeout`, which it looks at every `@heartbeat_checked`, and a runtime
  # touches it every `@heartbeat_interval`, in ms: it's stopped within 50 s of its runtime's end, within the wait of a
  # server elected in its leader's place (`@handover`), whenever that's elected, lease or none, leaving 25 s for it to
  # shut down; and a runtime taking over has 30 s to take it up.
  @heartbeat_interval 15_000
  @heartbeat_timeout 45_000
  @heartbeat_checked 5_000

  @doc "How often a runtime touches the heartbeat of the GreptimeDB it runs, in ms."
  def heartbeat_interval, do: @heartbeat_interval

  @doc "How long GreptimeDB runs on after its runtime last touched its heartbeat, in ms, before it stops itself."
  def heartbeat_timeout, do: @heartbeat_timeout

  @doc "How often GreptimeDB's heartbeat is looked at, in ms."
  def heartbeat_checked, do: @heartbeat_checked

  @doc """
  The server `me` elected at `now` (ms since the epoch), for `OneCore.Artifact.get_and_update/3`: the blob naming `me`
  the leader, with the snapshot that was there, both what it writes and what it gives. Elected in another's place, the
  blob says until when it waits (`until`, `waits/3`), so a server that starts again meanwhile waits out the rest. Not
  over another leader that hasn't saved a snapshot yet, as one that has just taken up GreptimeDB from its own disk
  (`resume/2`), where it gives that leader's blob, changing nothing: a server elected then would start with none, and
  the tables it made would take the bucket's data of theirs for their own, by the same numbers. That one saves within a
  minute, and this is asked again in one.
  """
  def elect(%{"leader" => leader, "snapshot" => nil} = was, me, _now) when leader != me, do: {was, was}
  def elect(%{"leader" => me} = was, me, _now), do: {was, was}
  def elect(%{"saved" => saved} = was, _me, now) when is_integer(saved) and now - saved < @lease, do: {was, was}

  def elect(was, me, now) do
    blob = %{
      "leader" => me,
      "snapshot" => was && was["snapshot"],
      "until" => if(was && was["leader"], do: now + @handover)
    }

    {blob, blob}
  end

  @doc """
  `snapshot` saved by `me` at `now`, for `OneCore.Artifact.get_and_update/3`: `"kept"` with the blob naming `me`,
  that snapshot and when (`saved`, its lease, `elect/3`), where it still names `me`, and otherwise `"lost"`, changing
  nothing.
  """
  def save(%{"leader" => me} = was, me, snapshot, now),
    do: {"kept", Map.merge(was, %{"snapshot" => snapshot, "saved" => now})}

  def save(was, _me, _snapshot, _now), do: {"lost", was}

  @doc """
  How long the leader `me`, in the blob `now` names, waits at `time` before it starts GreptimeDB, in ms: until the
  `until` its election wrote (`elect/3`), where another server was the leader before it, as that one may still run
  GreptimeDB; 0 where it doesn't wait.
  """
  def waits(%{"leader" => me, "until" => until}, me, time) when is_integer(until), do: max(until - time, 0)
  def waits(_now, _me, _time), do: 0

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
  def resume(nil, me), do: {true, %{"leader" => me, "snapshot" => nil}}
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
