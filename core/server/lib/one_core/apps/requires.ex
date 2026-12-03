defmodule OneCore.Apps.Requires do
  @moduledoc """
  What an app `requires` (`requires/0`, `OneCore.App`): the other apps it needs, by name, each with why, which
  are its requirements; and the other way, the apps it's `required_by`. A requirement is there for an owner where it
  runs for them (`OneCore.Apps.Visible`): their own, one they can see, or the network's.
  """
  alias OneCore.Apps
  alias OneCore.Apps.Store

  @network "network"

  @doc """
  What the app `artifact` requires, as its version described itself: each requirement's name and why,
  `%{"google-account" => "to reach your mail"}`. None where no server has described it yet.
  """
  def requires(artifact) do
    with {:ok, version} <- described(artifact), do: version.requires, else: (_ -> %{})
  end

  @doc """
  The requirements of the app `artifact`, as `requires` says them, that aren't there for `owner`, and theirs in
  turn, deepest first, so each comes before what requires it. Each is

      %{name: "google-account", title: "Google", by: "gmail", why: "to reach your mail",
        app: "network/apps/google-account"}

  `by` is the app that requires it, and `why` its reason. `app` is where it's deployed: their own app of that name,
  that of whoever's app requires it, or the network's; `nil` where it's none of these.
  """
  def missing(owner, artifact, requires), do: found(owner, artifact, requires, [Path.basename(artifact)], [])

  defp found(owner, artifact, requires, seen, found) do
    there = Apps.running(owner)
    by = Path.basename(artifact)

    Enum.reduce(Enum.sort(requires), found, fn {name, why}, found ->
      if is_map_key(there, name) or name in seen or Enum.any?(found, &(&1.name == name)) do
        found
      else
        requirement = Map.merge(source(owner, name, Store.whose(artifact)), %{by: by, why: why})

        found =
          if requirement.app,
            do: found(owner, requirement.app, requires(requirement.app), [name | seen], found),
            else: found

        found ++ [requirement]
      end
    end)
  end

  @doc """
  Where the app `name` is deployed in this network, when it's required by an app of `whose`, for `owner`: their own
  app of that name, `whose`'s, or the network's; `app: nil` where none of these has it.
  """
  def source(owner, name, whose \\ nil) do
    artifact =
      Enum.find_value(Enum.reject(Enum.uniq([owner, whose, @network]), &is_nil/1), fn from ->
        if Store.latest("#{from}/apps/#{name}"), do: "#{from}/apps/#{name}"
      end)

    title = with {:ok, version} <- described(artifact), do: version.title, else: (_ -> nil)
    %{name: name, title: title || name, app: artifact}
  end

  defp described(nil), do: :error

  defp described(artifact) do
    with {_generation, code, _tag} <- Store.latest(artifact), do: Store.described(artifact, code), else: (_ -> :error)
  end

  @doc """
  The apps that run for `owner` that `name` is required by, directly or through another, by their names, nearest
  first: what can't work for them without it. `owner` may be given as what runs for them (`OneCore.Apps.versions/1`),
  read already.
  """
  def required_by(owner, name) when is_binary(owner), do: required_by(Apps.versions([owner]), name)
  def required_by(versions, name), do: required_by(versions, [name], [name], [])

  defp required_by(versions, names, seen, found) do
    case for({other, version} <- versions, other not in seen, Enum.any?(names, &is_map_key(version.requires, &1)), do: other) do
      [] -> found
      more -> required_by(versions, more, seen ++ more, found ++ more)
    end
  end
end
