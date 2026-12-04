defmodule OneCore.Apps.Visible do
  @moduledoc """
  What runs for someone, whether or not it's deployed for them: every app they can see. Whose apps something that runs for them finds is
  theirs, then the network's (`OneCore.Apps.chain/1`), and a person reaches their groups' too, each for the group
  (`OneCore.Apps.copies/1`), so each app is found once, where it's narrowest:

  - for the network, its own apps, from its own repos or from elsewhere (GitHub, another network), as an owner added
    them: everyone sees them;
  - for a person or a group, their own, and each app from someone else's repo here (`Deploy.repo/1`) that they may
    see, as sharing the repo publishes it. A group's own reach its members as the group's.

  Two apps by the same name are told apart by whose: their own is found first, then the others by their names.
  """
  alias OneCore.{Hooks, Server, Servers}
  alias OneCore.Apps.{Deploy, Store}

  @doc """
  The apps that run for `owner`, by name, with each one's artifact, of `deployed` (`Deploy.apps/0`). With `reach`
  false, only their own and the network's: as while this server starts its apps, when the apps that say who may see
  what can't be asked, and what's shared with them is found at their next sync; and on a server that isn't one of the
  network's, which passes every call on to one that is (`OneCore.Apps.runs?/1`), and which only a server acting for
  the network may ask for the network.
  """
  def running(owner, reach \\ Servers.network?(Server.key()), deployed \\ Deploy.apps()) do
    deployed
    |> Enum.filter(&runs_for?(owner, &1.app, &1[:from], reach))
    |> Enum.map(& &1.app)
    # The last of a name is kept: their own, else the first by its name.
    |> Enum.sort_by(&{Store.whose(&1) != owner, &1}, :desc)
    |> Map.new(&{Path.basename(&1), &1})
  end

  @doc """
  The apps of `deployed` that `subject` sees, each once, whatever its name: the apps that run for them, for each group
  they're in and for the network (`running/3` keeps one of a name, which is what runs; an App Store lists them all).
  """
  def seen(subject, reach \\ Servers.network?(Server.key()), deployed \\ Deploy.deployed()) do
    owners = Enum.uniq(OneCore.Apps.chain(subject) ++ if(OneCore.User.link?(subject), do: [], else: Hooks.groups(subject)))
    Enum.filter(deployed, fn %{app: app, from: from} -> Enum.any?(owners, &runs_for?(&1, app, from, reach)) end)
  end

  defp runs_for?(owner, app, from, reach) do
    case Store.whose(app) do
      ^owner -> true
      "network" -> false
      "groups/" <> _ -> false
      _ -> reach and owner != "network" and sees?(owner, from)
    end
  end

  # Someone else's app is seen where its repo is one of this network's that they may see. It's asked by nobody, of the
  # network's apps, as a scheduled job asks: asked of theirs, it would wait for the sync of theirs that asks it, and
  # asked by a group, only a server acting for the group may.
  defp sees?(who, from) do
    case Deploy.repo(from) do
      nil -> false
      repo -> Hooks.validate("reach", %{"who" => who, "relation" => "viewer", "artifact" => repo}, {nil, "network"}) == :ok
    end
  end
end
