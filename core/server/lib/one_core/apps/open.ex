defmodule OneCore.Apps.Open do
  @moduledoc """
  An app opened by a person, as a phone's app is: its data is made, as its requirements' are, and what it needs that
  they haven't allowed yet is asked for, then and there, as iOS and Android ask for a runtime permission the first
  time an app needs it.

  A permission is what an app it requires answers to One Core's `permission` hook (`OneCore.App.Manifest`), as a
  Google account is google-account's: granted, where it answers nothing; otherwise to be asked, unless they said
  Don't Allow to it for this app (denied), as the web's Permissions API has a permission `granted`, `denied` or
  `prompt`. What's asked is read again each time the app is opened, never kept: so what a server starting didn't know
  yet, or a deploy since added to what it requires, is asked at the next open.

  Its data is `<whose>/own/<app>/`, as its calls have it (`OneCore.Apps.Calls.whose/3`), where `opened` is written once
  as it's first opened, which is what a scheduled job runs for (`OneCore.Apps.scheduled/0`). A denial is a blob of its
  own there, `denied/<permission>`, so two devices that each deny one don't write over each other.

  `decide/1` and `deny/1` do no I/O: they're given what was read and give what to ask and write, which
  `core/server/checks/open.exs` runs through a server starting, a deploy and two devices opening at once.
  """
  alias OneCore.{Apps, Bucket, Hooks}
  alias OneCore.Apps.{Calls, Requires}

  @doc """
  What an open does, from what was read: `opened`, whether the app's data was made already, `denied`, the permissions
  denied for it, and `permissions`, each permission its requirements say isn't granted, as `%{name: ...}`. Gives
  `asks`, the permissions to ask for, and `writes`, the blobs to write under its data, each by its name there.
  """
  def decide(%{opened: opened, denied: denied, permissions: permissions}) do
    %{
      asks: Enum.reject(permissions, &(&1.name in denied)),
      writes: if(opened, do: [], else: ["opened"])
    }
  end

  @doc "The blobs that say Don't Allow to the permissions `names`, under the app's data: one each."
  def deny(names), do: Enum.map(Enum.uniq(names), &"denied/#{&1}")

  @doc """
  Opens the app `name` for whoever `principal` asks for, its subject, which `installed` is who it's installed for there
  and `version` its version: makes
  its data and its requirements', writes the permissions `denied` given, and gives what to ask (`asks`) and the
  requirements that don't run for them (`missing`), as the tool `open` answers.
  """
  def open(installed, name, version, {_actor, subject} = principal, denied) do
    running = Apps.running(subject)
    requires = closure(running, version.requires)
    prefix = data(installed, version, subject, name)

    # Its requirements' data is made with it, so their scheduled jobs run for them too.
    made =
      for {required, _why} <- requires, version = running[required], version != nil do
        at = with({at, _} <- Apps.installed(subject, version.artifact), do: at, else: (_ -> installed))
        data(at, version, subject, required)
      end

    # What's in the bucket is read, and what's denied and its requirements' data written, all at once, while the apps
    # it requires are asked what they need: one after another, each a request to the bucket, an open took 0.6 s, and
    # 1.7 s for an app that requires six (4 Dec), which a first open waits for.
    bucket =
      at_once(
        [fn -> Bucket.size(prefix <> "opened") != :absent end, fn -> Enum.map(Bucket.list(prefix <> "denied/"), &Path.basename/1) end] ++
          Enum.map(deny(denied), &fn -> Bucket.write(prefix <> &1, "") end) ++
          Enum.map(made, &fn -> if Bucket.size(&1 <> "opened") == :absent, do: Bucket.write(&1 <> "opened", opened()) end)
      )

    permissions = permissions(name, requires, principal, running)
    [made_before, listed | _written] = Task.await(bucket, :infinity)

    %{asks: asks, writes: writes} = decide(%{opened: made_before, denied: Enum.uniq(listed ++ denied), permissions: permissions})
    Enum.each(writes, &Bucket.write(prefix <> &1, opened()))

    if writes != [], do: OneCore.Cache.invalidate(OneCore.Apps, {:keeping, Calls.whose(installed, version, subject)})

    missing =
      for requirement <- Requires.missing(subject, version.artifact, version.requires),
          do: Map.take(requirement, [:name, :title, :by, :why])

    %{title: version.title, asks: asks, missing: missing}
  end

  # Runs each of `funs` at once, in this call's trace, in a task whose answer is what each gave, in their order.
  defp at_once(funs) do
    trace = OpenTelemetry.Ctx.get_current()

    Task.async(fn ->
      funs
      |> Task.async_stream(
        fn fun ->
          OpenTelemetry.Ctx.attach(trace)
          fun.()
        end,
        max_concurrency: 16,
        timeout: :infinity
      )
      |> Enum.map(fn {:ok, answer} -> answer end)
    end)
  end

  defp data(installed, version, subject, name), do: "#{Calls.whose(installed, version, subject)}/own/#{name}/"

  defp opened, do: JSON.encode!(%{at: System.os_time(:millisecond)})

  # Every app `requires` names, and those each requires in turn, by name, each with why the opened app needs it, as
  # an iPhone app's own purpose string says it: the whys of the app's own requirements it's reached through (Claims
  # reaches Google through Gmail and Google Drive, so "to send your claim from your own Gmail, and to keep a copy of
  # each receipt in your Google Drive", not Gmail's "to reach your mail"). Nothing for the platform (`core`).
  defp closure(running, requires) do
    reached =
      for {name, why} <- Enum.sort(requires), name != "core", required <- reach(running, name, MapSet.new()), reduce: %{} do
        found -> Map.update(found, required, [why], &Enum.uniq(&1 ++ [why]))
      end

    # One it requires itself is needed for what it says there.
    Map.new(reached, fn {name, whys} -> {name, requires[name] || joined(whys)} end)
  end

  # `name` and every app it requires in turn, each once.
  defp reach(running, name, seen) do
    if name == "core" or name in seen do
      seen
    else
      requires = if version = running[name], do: Map.keys(version.requires), else: []
      Enum.reduce(requires, MapSet.put(seen, name), &reach(running, &1, &2))
    end
  end

  defp joined([why]), do: why
  defp joined(whys), do: Enum.join(Enum.drop(whys, -1), ", ") <> " and " <> List.last(whys)

  # Each requirement that answers `permission` with something to ask, as its tool, its title and why it's needed.
  defp permissions(name, requires, principal, running) do
    {:ok, parts, _failed} = Hooks.collect("permission", %{"app" => name, "requires" => Map.keys(requires)}, principal)

    for {by, %{"tool" => tool} = part} <- Enum.sort(parts), is_map_key(requires, by) do
      %{
        name: by,
        title: (running[by] && running[by].title) || by,
        why: requires[by],
        tool: "#{by}_#{tool}",
        inputs: part["inputs"] || %{}
      }
    end
  end
end
