defmodule OneCore.Placement do
  @moduledoc pure: true
  @moduledoc """
  Where something goes, as a scheduler's placement decides: a call (`OneCore.Apps.takers/1`) and a database's lease
  (`Database.Lease`), by the one function `place/3`, checked in every interleaving (`core/server/checks/placement.exs`,
  `apps/database/server/checks/lease.exs`).

  Only the network's own servers take either (`OneCore.Apps.servers/1`): a network runs one, and its Cloudflare
  fallback while that one's off. There's no ranking. A server that's offline, overloaded (as the relay judges it,
  `core/edge/relay/detector.ts`), draining or starting isn't ready, and takes no new work; any ready one with what it
  needs may. People's and groups' own servers took calls and leases before, and calls hopped between up to four
  servers, a laptop among them (PTC, 2 Dec).

  Nothing here is relied on to be right: what a server knows of who's ready may be stale, and two may disagree. A call
  runs once wherever it lands (`OneCore.Apps.Calls`), and a lease is held by whoever wrote the log's entry last, as
  only one write of each entry is taken (`Database.Log`): the entry's number is the lease's fencing token.
  """

  @doc """
  The servers that take what `servers` have what it needs for (an app's code and the data it keeps, a key), of which
  those in `ready` are ready, where it is now at `at` (the server holding its lease, or this one, a call reached;
  `nil` for nowhere): `[at]` while it's one of them and ready, so it doesn't move, and otherwise every one of them
  that's ready, in the order given. None where none is.
  """
  def place(servers, ready, at) do
    takers = Enum.filter(servers, &(&1 in ready))
    if at in takers, do: [at], else: takers
  end

  @doc """
  The servers to place among (`place/3`): those `ready`, and `at` too where it's `returning` (`returning?/1`), as the
  relay says of a server whose connection to it dropped, though it's running and answers others directly, and of one
  whose next build is taking over from it. Where it is now isn't moved from for that: it's asked, and moved from once
  it doesn't answer, as `Database.Lease` takes a lease from a holder that doesn't. Every lease moved at once before: the
  relay Worker hit Cloudflare's CPU limit and dropped ptc-network-server's connection, which then handed every lease it
  held to a laptop (PTC, 2 Dec); and a server restarting for an update handed every lease to the network's Cloudflare
  fallback, awake just then, and its next build took them back, each move seconds of "isn't answering right now"
  (personal network, 4 Dec, 01:59 and 04:26).
  """
  def kept(ready, returning, at), do: if(at in returning and at not in ready, do: ready ++ [at], else: ready)

  @doc """
  Of `ready`, the servers placed among where the edge names `active` the network's active server
  (`OneCore.Servers.active/0`, `core/edge/relay/holder.ts`): that one alone while it's one of them, so what runs and
  what's held is on one server, and moves only as the edge moves it; otherwise all of them, as where the edge hasn't
  named one, or what this server knows of it is stale.
  """
  def active(ready, active), do: if(active in ready, do: [active], else: ready)

  @doc """
  Whether a server whose presence is `presence` (`OneCore.Servers.presence/1`, or what this one says of itself,
  `OneCore.Release.status/0`) isn't ready but is coming back by the same key, so what it holds stays with it
  (`kept/3`): the relay says only that it's stopped, or it's being taken over by its next build (`server_update_status`
  `verifying`), which `one serve run` starts beside it, or after it, as it stops, and which answers by its key.
  """
  def returning?(presence), do: presence["server_ready_reason"] == "stopped" or presence["server_update_status"] == "verifying"
end
