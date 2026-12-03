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
  the snapshot each minute while the blob still names it, saying when (`saved`), which is its lease, as its election and
  each minute's look whether it's still the leader renew it (`resume/3`): it isn't replaced while it renewed it within
  `@lease`, so a leader whose server restarts takes GreptimeDB up again as it starts, rather than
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
  # it to open its tables from the bucket again at every restart (`GreptimeDB.Server`). It runs on only while its
  # leader holds the lease: a shell beside it stops it (SIGTERM) once its heartbeat is older than `@heartbeat_timeout`,
  # which it looks at every `@heartbeat_checked`, and kills it (SIGKILL, which nothing can catch) `@kill_after` later
  # where it's still shutting down, as no doc bounds how long that takes (one took 30 s, 3 Dec). A runtime touches the
  # heartbeat every `@heartbeat_interval`, but only while its lease, from the last write naming it the leader that
  # landed (`kept`), is younger than `@beats`, in ms. So GreptimeDB is gone before a server elected in its place starts
  # its own, whether its runtime ended or only stopped reaching the blob (`@lease` and then `@handover` after that
  # write), the old one fenced by a signal rather than by how long it takes to stop; and a runtime taking over within
  # 30 s of the one before ending finds it still running (`apps/greptimedb/server/checks/heartbeat.exs`).
  @heartbeat_interval 15_000
  @heartbeat_timeout 45_000
  @heartbeat_checked 5_000
  @kill_after 40_000
  @beats @lease - @heartbeat_timeout - @heartbeat_checked - 2_000

  @doc "How often a runtime touches the heartbeat of the GreptimeDB it runs, in ms."
  def heartbeat_interval, do: @heartbeat_interval

  @doc "How long GreptimeDB runs on after its runtime last touched its heartbeat, in ms, before it stops itself."
  def heartbeat_timeout, do: @heartbeat_timeout

  @doc "How often GreptimeDB's heartbeat is looked at, in ms."
  def heartbeat_checked, do: @heartbeat_checked

  @doc "How long after it's told to stop GreptimeDB is killed, where it still runs, in ms."
  def kill_after, do: @kill_after

  @doc """
  Whether a runtime whose lease began at `kept` (ms since the epoch, the `saved` of the last write naming it the leader
  that landed) touches GreptimeDB's heartbeat at `now`: only while no other server can be elected in time to start
  before GreptimeDB has been stopped, and killed where it hadn't.
  """
  def beats?(kept, now), do: is_integer(kept) and now - kept < @beats

  @doc """
  What a leader starts each minute, of what it has running (`running`, `:renew` and `:save`) and whether GreptimeDB is
  ready: a renewal of its lease (`resume/3`), and where GreptimeDB is ready a save of its metadata (`save/4`), each
  where none of its kind runs, and each on its own, so a slow save, as a slow bucket makes one, never holds up the
  renewal that its heartbeat waits on (`beats?/2`, `apps/greptimedb/server/checks/heartbeat.exs`).
  """
  def minute(running, ready) do
    for {kind, start?} <- [renew: true, save: ready], start? and kind not in running, do: kind
  end

  @doc """
  The server `me` elected at `now` (ms since the epoch), for `OneCore.Artifact.get_and_update/3`: the blob naming `me`
  the leader, with the snapshot that was there, both what it writes and what it gives. Elected in another's place, the
  blob says until when it waits (`until`, `waits/3`), so a server that starts again meanwhile waits out the rest. Not
  over another leader that hasn't saved a snapshot yet, as one that has just taken up GreptimeDB from its own disk
  (`resume/3`), where it gives that leader's blob, changing nothing: a server elected then would start with none, and
  the tables it made would take the bucket's data of theirs for their own, by the same numbers. That one saves within a
  minute, and this is asked again in one.
  """
  def elect(%{"leader" => leader, "snapshot" => nil} = was, me, _now) when leader != me,
    do: {was, was}

  def elect(%{"leader" => me} = was, me, _now), do: {was, was}

  def elect(%{"saved" => saved} = was, _me, now) when is_integer(saved) and now - saved < @lease,
    do: {was, was}

  def elect(was, me, now) do
    blob = %{
      "leader" => me,
      "snapshot" => was && was["snapshot"],
      "until" => if(was && was["leader"], do: now + @handover),
      "saved" => now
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
  def waits(%{"leader" => me, "until" => until}, me, time) when is_integer(until),
    do: max(until - time, 0)

  def waits(_now, _me, _time), do: 0

  @doc """
  Whether a server starts from the snapshot in `was` rather than from its own disk: wherever there is one. What's on
  its disk may be older than what another leader wrote since, even where the blob names it, as it does a server that
  was elected and started again before it took GreptimeDB up (2 Dec: one took up two days' old metadata so); and a
  server whose disk is new each time it starts (the Cloudflare fallback's) has none. Its own disk is only for the
  server that ran GreptimeDB before there was a snapshot (`resume/3`).
  """
  def restore?(was), do: was != nil and was["snapshot"] != nil

  @doc """
  The server `me` at `now` (ms since the epoch) still the leader, for `OneCore.Artifact.get_and_update/3`: `true`, with
  the blob naming it and its lease renewed (`saved`, `beats?/2`), where it's still the leader, or where there's no blob
  yet, as before leaders were elected, when the metadata was on the one server that ran it; and otherwise `false`,
  changing nothing. A leader asks it each minute, and as it takes GreptimeDB up again (as after a restart) without
  being elected.
  """
  def resume(nil, me, now), do: {true, %{"leader" => me, "snapshot" => nil, "saved" => now}}
  def resume(%{"leader" => me} = was, me, now), do: {true, Map.put(was, "saved", now)}
  def resume(was, _me, _now), do: {false, was}

  @doc """
  The blob where `me`, starting again at `now`, is still its leader (`resume/3` as `OneCore.Artifact.get_and_update/3`
  takes it, giving what landed), and otherwise `false`: what a server starting again starts from.
  """
  def resumed(was, me, now) do
    case resume(was, me, now) do
      {true, now} -> {now, now}
      {false, was} -> {false, was}
    end
  end
end
