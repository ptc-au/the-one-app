defmodule OneCore.Placement do
  @moduledoc pure: true
  @moduledoc """
  Where something goes, as a scheduler's placement decides: a call (`OneCore.Apps.takers/3`) and a database's lease
  (`Database.Lease`), by the one function `place/3`, checked in every interleaving (`core/server/checks/placement.exs`,
  `apps/database/server/checks/lease.exs`).

  There's no ranking. A server that's offline, overloaded (as the relay judges it, `core/edge/relay/detector.ts`),
  draining or starting isn't ready, and takes no new work; any ready one with what it needs may. Servers ranked each
  other before: one whose machine sleeps below one that doesn't, one that said it was overloaded below one that didn't,
  and the network's below their person's own. A person's data could go only to their own servers, so on PTC everything
  went to `workspace`, which held every call while agents' builds kept its machine at a load of 75 (1 Dec), and two
  servers that ranked each other apart handed a lease back and forth.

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
  The servers to place among (`place/3`): those `ready`, and `at` too where the relay says only that it's `stopped`
  (`OneCore.Apps.stopped/1`), as it says of a server whose connection to it dropped, though it's running and answers
  others directly. Where it is now isn't moved from for that: it's asked, and moved from once it doesn't answer, as
  `Database.Lease` takes a lease from a holder that doesn't. Every lease moved at once before: the relay Worker hit
  Cloudflare's CPU limit and dropped ptc-network-server's connection, which then handed every lease it held to a
  laptop (PTC, 2 Dec).
  """
  def kept(ready, stopped, at), do: if(at in stopped and at not in ready, do: ready ++ [at], else: ready)

  @doc """
  The servers that may take what's `whose`, a user, a group or the network, narrowest first, as `own` gives each list's
  (`OneCore.Servers.own/1`): their own, then the network's. Those are the servers the bucket lets write what's theirs
  (`core/edge/presigner`). A group's servers aren't its members': a person's data goes only where they or the network
  put it, as a group's server that took a member's lease couldn't write its log.
  """
  def covering(whose, own), do: Enum.uniq(own.(whose) ++ own.("network"))
end
