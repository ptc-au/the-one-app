defmodule OneCore.Apps.View do
  @moduledoc """
  What's read of `OneCore.Apps` without asking it, as many calls at once each read it (PTC, 3 Dec: a burst of 9 or more
  calls queued on it, a median of 671 ms against 135 ms alone): what's `installed` for whom, the version `running` of
  each app, and the generations `latest` and `described`. `:persistent_term` keeps it, as what rarely changes, read
  without being copied. Only `OneCore.Apps` puts it.

  A call holds the versions it runs on (`OneCore.Apps.LoadedVersion.hold/2`), which refuses one that was let go. So a
  new view is put before what it no longer runs is let go (`put/2`), and a hold refused was read from a view that's
  been replaced: the new one is read (`held/3`). Checked by `core/server/checks/view.exs`.
  """

  @key {OneCore.Apps, :view}

  @doc "The view, or `nil` before `OneCore.Apps` has started the apps."
  def get, do: :persistent_term.get(@key, nil)

  @doc "Forgets the view, as `OneCore.Apps` starts again: what's read waits for it."
  def forget, do: :persistent_term.erase(@key)

  @doc """
  Puts `view` where it's read, where it changed, and then lets go of what it no longer runs (`let_go`). Gives the view
  as it's kept, whose terms its keeper can share rather than hold a copy of.
  """
  def put(view, let_go) do
    if get() != view, do: :persistent_term.put(@key, view)
    let_go.()
    get()
  end

  @doc """
  Holds what `pick` finds in the view `read` gives: `pick` gives `{:ok, versions, found}`, and once `hold` holds the
  `versions`, this gives `{:ok, found}`; anything else `pick` gives is given as it is. A hold refused, as a version was
  let go after the view was read, reads the view again: it's been replaced (`put/2`).
  """
  def held(read, pick, hold) do
    with {:ok, versions, found} <- pick.(read.()) do
      case hold.(versions) do
        :ok -> {:ok, found}
        {:error, _let_go} -> held(read, pick, hold)
      end
    end
  end
end
