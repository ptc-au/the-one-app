defmodule OneCore.Hooks do
  @moduledoc """
  The moments an app can hook into, and the one way each is run. An app names the hooks it hooks into
  (`hooks/0`), and its `hook/3` is called at each, as that app, for whoever the moment is about. That's
  `asked` below: who asked for what brought the moment on, and who it runs for.

  The hooks are One Core's (`OneCore.App.Manifest`), and the ones apps offer (`offers/0`), each named with the app's name:
  `soft-delete.moved`. An app's hook is run here as One Core's are, and only that app runs it
  (`OneCore.Call.run_hook/3`).

  A hook is one of four kinds, as with Kubernetes' admission webhooks, which are mutating or validating, and its
  observers, and as with a list each app adds its own part to: an app observes it, mutates it, validates it or
  collects it. How a kind is run is what keeps apps from getting in each other's way:

  - No hook is handed what happens next to run or to leave out. It answers, and One Core carries on: nothing is
    blocked by an app that forgot to pass it on.
  - Nothing depends on the order apps are asked in. Apps that observe are each told apart from the others,
    every app that mutates is handed the same thing, every app that validates has to agree, and what each
    app that collects answers is kept apart from the others'.
  - What an app mutated is said, with its name, to the apps that validate and observe the same moment.

  An app hooks into the moments of whoever it was deployed for. So a moment that runs for someone is hooked into
  by the apps that run for them and by the ones that run for the network, and by nobody else's: what one user deploys
  has no say in another's.

  An app that can't answer, because it raised, its server couldn't be reached or it took longer than ten seconds
  (`within/3`), has said neither yes nor no: what it was asked about fails as what stopped it failed (UNAVAILABLE where
  its servers weren't answering, which whoever asked may ask again), and is never taken as a refusal, so nothing is let
  through for want of an answer and nothing is said not to be there. So an app that breaks blocks what it mutates or
  validates, for whoever it was deployed for and nobody else, until it's removed or deployed again, and
  it has no say in either: a call of a tool of One Core's that says `exempts_app` (`OneCore.Tools`) isn't the app
  it removes or deploys over's to mutate or validate.
  One that can't answer what it collects is left out, and only its own part is missing.

  A hook may be asked more than once for one moment, as a tool may run more than once: a call passed on to
  another server is validated on both.

  That something may be reached, and whose a device is, is kept by the server that asked, so that it asks once: for
  10 seconds (`@ttl`), or for a device 5 minutes (`@device_ttl`), or until a tool that doesn't only read is called of
  an app that validates it, which that server invalidates at once and tells the others to, or until the edge says a
  device changed (it was let in, replaced or taken out, or a browser's sign-in ended). A refusal is never kept, nor
  that a device is nobody's. So giving access is seen at once, and taking it away reaches every server it's told to
  at once and every other within those 10 seconds, or for a device 5 minutes: one that's stuck or out of reach as
  it's told still answers from what it kept for no longer than that, so nothing waits on telling it.

  Who may do what is an app's to decide. Where no app validates `reach` for a moment, nothing is reached and
  no tool is called but by the network's first owner (`OneCore.User.first_owner/0`), who is how a network whose
  validating app was removed is put right. A network being built, the server's `:development` setting, lets
  everything through instead.

  A history of who changed what, relation tuples included, is an app's to keep, through app hooks.
  """
  require Logger
  alias OneCore.{Cache, Apps}
  alias OneCore.Apps.Calls
  alias OpenTelemetry.Span
  alias OpenTelemetryAPIExperimental.Counter
  require Counter
  require OpenTelemetry.Tracer, as: Tracer

  # How long an app has to answer a hook, in milliseconds. A check is answered in well under a millisecond, and
  # the slowest answer is one whose app's server has just gone: finding that out and taking over from it
  # takes about three seconds, and more where the bucket is far away. This is that
  # with room to spare, and still short of a person giving up on what they asked.
  @timeout 10_000

  @doc """
  Runs `fun`, an app's `hook/3` at `hook` for `call`, and gives what it answered, or raises or throws what it did. One
  that hasn't answered within ten seconds is stopped and has refused: it raises, saying so.

  `fun` runs in a process of its own, which can be stopped, and is handed the call as that process's: what it throws,
  as a call another server ran ends (`OneCore.Call.forward_to/4`), ends this one, so it's the call's own process,
  which may pass it on (`OneCore.Call`).
  """
  def within(%OneCore.Call{app: app} = call, hook, fun) do
    {parent, span} = {Tracer.current_span_ctx(), Tracer.start_span("hook #{hook}", %{attributes: %{"one.app" => to_string(app), "one.hook" => to_string(hook)}})}
    Tracer.set_current_span(span)
    {trace, asked} = {OpenTelemetry.Ctx.get_current(), OneCore.Call.State.id()}

    task =
      Task.async(fn ->
        OpenTelemetry.Ctx.attach(trace)
        # The hook does its part of the call it's run for, which is what passes on whoever asked for it.
        OneCore.Call.State.follow(asked)

        try do
          {:returned, fun.(%{call | pid: self()})}
        catch
          kind, reason -> {kind, reason, __STACKTRACE__}
        end
      end)

    try do
      case Task.yield(task, @timeout) || Task.shutdown(task, :brutal_kill) do
        {:ok, {:returned, result}} ->
          result

        {:ok, {kind, reason, stacktrace}} ->
          # A call another server ran ends the hook with a throw (`OneCore.Call.forward_to/4`): it answered, so it's no error.
          if kind != :throw, do: Span.set_status(span, OpenTelemetry.status(:error, failed(kind, reason)))
          :erlang.raise(kind, reason, stacktrace)

        _ ->
          # Said as a number too, by its app, whose not answering is the symptom (an `unanswered` alert).
          Counter.add(:"one.hook.timeouts", 1, %{"one.app" => to_string(app), "one.hook" => to_string(hook)})
          Span.set_status(span, OpenTelemetry.status(:error, "timeout"))

          raise OneCore.Status.Error,
            code: :unavailable,
            reason: "HOOK_TIMEOUT",
            message: "#{app} didn't answer #{hook} within #{div(@timeout, 1000)} seconds"
      end
    after
      Span.end_span(span)
      Tracer.set_current_span(parent)
    end
  end

  # How a hook failed, as its span says it: never what it was given or what it said, which an exception's message may hold.
  defp failed(:error, %{__struct__: module}), do: inspect(module)
  defp failed(kind, _reason), do: to_string(kind)

  # How long a server keeps that something may be reached, or whose a device is, in milliseconds, where nothing told it
  # to invalidate it: how long a grant that's taken away may still be answered from a server that wasn't told.
  @ttl 10_000

  # How long a server keeps whose a device is, in milliseconds, where the edge says when that changes
  # (`notifications/one/invalidate`, `gone` in `apps/sign-in/edge/auth.ts`): asked every 10 s by each server for each
  # device calling, it was ~1,000 requests an hour of PTC's edge on a quiet night (5 Dec).
  @device_ttl 300_000

  # Where what each of `cached/0` answered is cached. These are asked of the same thing again and again: whether
  # someone may reach an artifact, at every read of one, whose a device is, at every call from it, and which groups
  # someone is in, at every call an assistant makes. What the
  # others are asked is a call's own inputs or a moment that happens once, so an answer kept would never be asked
  # again.
  @caches %{"reach" => __MODULE__.Reach, "device" => __MODULE__.Device, "groups" => __MODULE__.Groups}

  @doc "Makes where which apps hook into what is kept. Whatever calls this owns it."
  def keep, do: :ets.new(__MODULE__, [:named_table, read_concurrency: true])

  @doc "The hooks whose answers a server caches."
  def cached, do: Map.keys(@caches)

  @doc """
  Invalidates what `hooks` answered, so that they're asked again: who may reach what may have changed, or whose a
  device is.
  """
  def invalidate(hooks \\ cached()) do
    for hook <- hooks, cache = @caches[hook], do: Cache.invalidate(cache)
    :ok
  end

  @doc """
  The apps that hook into `hook` for a moment that runs for `who`: each as who it was deployed for, and its name
  there. Which hook into what is kept by `OneCore.Apps`, by who they were deployed for, as it looks at them.
  """
  def hooking(hook, who) do
    for at <- Apps.chain(who),
        {hooking, _offered} = hooks_of(at),
        name <- Map.get(hooking, hook, []),
        do: {at, name}
  end

  @doc "The kind of the hook `hook` that an app deployed for `owner` offers, by its full name, or `nil` for none."
  def offered(hook, owner), do: with({kind, _untrusted} <- elem(hooks_of(owner), 1)[hook], do: kind)

  @doc """
  Whether an untrusted app may answer `hook`: a collect that an app deployed for one of `owners` offers saying so
  (`untrusted: true`), where what it answers is only its own part, read as data. None of One Core's hooks is.
  """
  def untrusted?(hook, owners), do: Enum.any?(owners, &match?({:collect, true}, elem(hooks_of(&1), 1)[hook]))

  # The hooks that the apps deployed for an owner hook into, each with those apps' names, and the kinds of the
  # hooks they offer, by their full names. An owner this server hasn't looked at is looked at first.
  defp hooks_of(owner) do
    with [] <- :ets.lookup(__MODULE__, owner),
         _ = Apps.sync(owner),
         [] <- :ets.lookup(__MODULE__, owner) do
      {%{}, %{}}
    else
      [{^owner, hooking, offered}] -> {hooking, offered}
    end
  end

  @doc """
  What an app's `hook/3` answered `hook`, of `kind`, as it's passed between servers: what JSON holds. Raises if it
  isn't an answer of that kind.
  """
  def check_result(kind, hook, result) do
    case {kind, result} do
      {:observe, _} ->
        nil

      {:mutate, %{} = changes} ->
        OneCore.JSON.normalize(changes)

      {:validate, :ok} ->
        "ok"

      {:validate, {:refuse, why}} when is_binary(why) ->
        %{"refuse" => why}

      {:collect, part} ->
        OneCore.JSON.normalize(part)

      {:mutate, _} ->
        raise "It answered #{inspect(result)} to #{hook}, which is answered with what it changes, by name"

      {:validate, _} ->
        raise "It answered #{inspect(result)} to #{hook}, which is answered :ok or {:refuse, why}"
    end
  end

  @doc "What an app that has nothing to say answers a hook of `kind`."
  def nothing(:observe), do: nil
  def nothing(:mutate), do: %{}
  def nothing(:validate), do: :ok
  def nothing(:collect), do: nil

  @doc """
  Tells each app that observes `hook` what it's about, for `asked`, in the background, from this server's memory: so
  one is told it once, or not at all where this server stops first. An app's events are told as `observe/4`, from its
  database (`OneCore.Events`), and a removal from its record's outbox (`OneCore.Apps.Lifecycle`).
  """
  def observe(hook, about, {_actor, subject} = principal) do
    for {at, name} <- hooking(hook, subject), do: __MODULE__.Observer.notify(at, name, hook, about, principal)
    :ok
  end

  @doc """
  Tells the app `name`, deployed for `at`, that observes `hook`, what it's about, for `asked`, and waits for it: `:ok`
  once it answered, or `{:error, why}` where it raised, couldn't be reached or took longer than ten seconds.
  """
  def observe({_at, _name} = installed, hook, about, principal) do
    with {:ok, _answer} <- call_hook(installed, :observe, hook, about, principal), do: :ok
  end

  @doc """
  Asks each app that mutates `hook` what it changes of what it's about, for `asked`. Gives `{:ok, changes, by}`:
  what's changed by name, and the app that changed each. `{:refuse, why}` if two don't agree, and raises where one
  couldn't say.
  """
  def mutate(hook, about, {_actor, subject} = principal) do
    Enum.reduce_while(asked(hook, about, subject), {:ok, %{}, %{}}, fn {_at, app} = installed, {:ok, changes, by} ->
      with {:ok, changed} <- call_hook(installed, :mutate, hook, about, principal),
           nil <- Enum.find(changed, fn {name, to} -> is_map_key(changes, name) and changes[name] != to end) do
        by = Map.merge(Map.new(changed, fn {name, _to} -> {name, app} end), by)
        {:cont, {:ok, Map.merge(changes, changed), by}}
      else
        {:error, why} ->
          unanswered!(why, "#{app} couldn't say what it changes: #{why}")

        {name, _to} ->
          {:halt, {:refuse, "#{by[name]} and #{app} each change #{name} to something else. One has to give way."}}
      end
    end)
  end

  @doc """
  Asks each app that validates `hook` about it, for `asked`. Gives `:ok`, or `{:refuse, why}` from the first to
  refuse, and raises where one couldn't answer. Where no app validates `reach` for them, a reach is the network's first owner's alone.
  """
  def validate(hook, about, {_actor, subject} = principal) do
    case @caches[hook] do
      nil ->
        decide(hook, about, principal)

      # Who validates is whoever's apps they are, so what's cached is what they validated. A refusal never is.
      cache ->
        Cache.fetch(cache, {about, Apps.chain(subject)}, fn ->
          with :ok <- decide(hook, about, principal),
               do: {:commit, :ok, expire: @ttl},
               else: (refused -> {:ignore, refused})
        end)
    end
  end

  defp decide(hook, about, {actor, subject} = principal) do
    # Who may do what is decided only where an app validates who reaches what.
    undecided = hook == "reach" and asked("reach", about, subject) == []

    with :ok <- if(undecided, do: undecided(actor), else: :ok) do
      Enum.find_value(asked(hook, about, subject), :ok, fn {_at, app} = installed ->
        case call_hook(installed, :validate, hook, about, principal) do
          {:ok, "ok"} ->
            nil

          {:ok, %{"refuse" => why}} ->
            Logger.info("#{app} refused #{hook} for #{subject}: #{why}")
            {:refuse, why}

          {:error, why} ->
            unanswered!(why, "#{app} couldn't validate it: #{why}")
        end
      end)
    end
  end

  # An app that couldn't answer said neither yes nor no, so what it was asked fails as what stopped it did:
  # UNAVAILABLE where its servers weren't answering, which whoever asked may ask again.
  defp unanswered!(why, message), do: OneCore.Status.raise!(OneCore.Status.taken(OneCore.Status.passed(why)), message)

  @doc """
  Asks each app that collects `hook` for its part, for `asked`, all at once (`OneCore.Asks.each/3`), each under its own
  time (`within/3`). Gives `{:ok, parts, failed}`: each app's part by its name, leaving out those that answered `nil`,
  and why each app that couldn't answer couldn't, by its name.
  """
  def collect(hook, about, {_actor, subject} = principal) do
    # A second past `within/3`'s, which stops an app's hook that hasn't answered and says so: this one is for what
    # comes before it, as waiting for the app's version.
    {answers, failed} =
      OneCore.Asks.each(hooking(hook, subject), &call_hook(&1, :collect, hook, about, principal), @timeout + 1_000)

    Enum.reduce(answers, {:ok, %{}, Map.new(failed, fn {{_at, app}, why} -> {app, why} end)}, fn
      {_installed, {:ok, nil}}, collected -> collected
      {{_at, app}, {:ok, part}}, {:ok, parts, failed} -> {:ok, Map.put(parts, app, part), failed}
      {{_at, app}, {:error, why}}, {:ok, parts, failed} -> {:ok, parts, Map.put(failed, app, why)}
    end)
  end

  # The apps asked about `hook` for a moment that runs for `subject`: those that hook into it, but the one a call of a
  # tool that says `exempts_app` removes or deploys over (`OneCore.Tools`), which has no say in it.
  defp asked(hook, %{"app" => nil, "tool" => tool, "inputs" => inputs}, subject) do
    if Enum.find(OneCore.Tools.Definitions.tools(), &(&1.name == tool))[:exempts_app],
      do: hooking(hook, subject) -- [{OneCore.User.owner(subject), inputs["name"]}],
      else: hooking(hook, subject)
  end

  defp asked(hook, _about, subject), do: hooking(hook, subject)

  @doc """
  Whether a call of a tool, `about`, may go ahead for `asked` as far as who may do what goes: `:ok`, or `{:refuse, why}`
  where no app validates `reach` for whoever it's for, which leaves it the network's first owner's alone.
  """
  def callable(about, {actor, subject}), do: if(asked("reach", about, subject) == [], do: undecided(actor), else: :ok)

  # What's decided where no app validates who may reach what.
  defp undecided(by) do
    cond do
      Application.get_env(:one_core, :development, false) -> :ok
      by != nil and by == OneCore.User.first_owner() -> :ok
      true -> {:refuse, "Nothing here decides who may do what, so only the network's first owner may do anything"}
    end
  end

  @doc """
  Has the apps that run for the network that can wake the device `device` wake it (the hook `wake`, as
  Notifications does by a push), as a server does before it asks one whose app isn't running
  (`OneCore.Server.ask_device/3`). Whether one did.
  """
  def wake(device) do
    {:ok, woken, _failed} = collect("wake", %{"device" => device}, {nil, "network"})
    Enum.any?(woken, fn {_app, part} -> part["woken"] == true end)
  end

  # How long what the edge last said of a device is used where the edge doesn't answer, in milliseconds, as while it's
  # deployed. It's what a removal told to no server that wasn't reached waits for, on top of `@ttl`, and it's gone as
  # soon as any server is told to ask again (`invalidate/1`): the edge says so as a device is removed.
  @stale 60_000

  # How long one used that way is kept before the edge is asked again, in milliseconds, so what's asked of a device
  # while it doesn't answer waits for it once each time, not at every call.
  @blip 5_000

  # How long the edge has to answer, in milliseconds: it answers in about a hundredth of that, and a call waits
  # for it.
  @answer 2_000

  @doc """
  Whose the device `device` is, as the network's edge says, which is where Sign-In keeps who each device is and is as
  new as a device let in or taken out: a user, or `nil` for nobody's. Kept once it's somebody's, so a call asks nothing.
  `{:error, why}` where the edge couldn't say, which isn't nobody's: only the edge says a device is nobody's, and a
  device a client is told is nobody's is signed out.

  The edge, not an app that says whose a device is: that one runs on the network's own servers, and where none is on,
  as while they're all asleep, a person's own server, which has no copy of Sign-In to ask, couldn't tell whose any
  device was, and so refused every call. Where the edge doesn't answer in time, as while it's deployed, what it last
  said of the device is used for up to a minute after (`@stale`), and a device it said is nobody's, or that was told
  to be asked about again, is never.
  """
  def whose(device) do
    cache = @caches["device"]

    Cache.fetch(cache, device, fn ->
      with true <- device =~ ~r/^[0-9a-f]{64}$/,
           {:ok, answer} <- at_edge(device) do
        with %{"who" => who} <- answer, :ok <- OneCore.User.user(who) do
          Cache.put(cache, {:said, device}, who, @stale)
          {:commit, who, expire: @device_ttl}
        else
          _nobody ->
            Cache.invalidate(cache, {:said, device})
            {:ignore, nil}
        end
      else
        {:unanswered, why} ->
          case Cache.get(cache, {:said, device}) do
            nil -> {:ignore, {:error, why}}
            who -> {:commit, who, expire: @blip}
          end

        {:error, why} ->
          {:ignore, {:error, why}}

        _nobody ->
          {:ignore, nil}
      end
    end)
  end

  defp at_edge(device) do
    case Application.get_env(:one_core, :address) do
      nil -> {:error, "People sign in at a network's address, and this network has none."}
      address -> sign_in(address, JSON.encode!(%{ask: "whose", device: device}))
    end
  end

  defp sign_in(address, body) do
    request = [method: :post, url: address <> "/sign-in/ask", body: body, retry: false, receive_timeout: @answer]

    case OneCore.Edge.ask!(request, "/sign-in/ask") do
      %{status: 200, body: %{"error" => why}} -> {:error, why}
      %{status: 200, body: %{} = answer} -> {:ok, answer}
      %{status: status} when status >= 500 -> {:unanswered, "the network's edge answered #{status}"}
      %{status: status} -> {:error, "the network's edge answered #{status}"}
    end
  rescue
    error in OneCore.Edge.Unreachable -> {:unanswered, Exception.message(error)}
  end

  @doc """
  The groups the user `who` is a member of, as the apps that run for the network that collect `groups` say, kept
  as `whose/1` keeps a device's. An app that couldn't answer adds none, and what's answered without it isn't kept.
  """
  def groups("users/" <> _ = who) do
    Cache.fetch(@caches["groups"], who, fn ->
      # Asked by them, of the network they're a member of.
      {:ok, parts, failed} = collect("groups", %{"who" => who}, {who, "network"})
      groups = for {_app, %{"groups" => groups}} <- parts, "groups/" <> _ = group <- List.wrap(groups), do: group
      groups = Enum.sort(Enum.uniq(groups))
      if failed == %{}, do: {:commit, groups, expire: @ttl}, else: {:ignore, groups}
    end)
  end

  def groups(_who), do: []

  # A hook whose app keeps what it needs where another server writes it is answered there.
  defp call_hook({at, app}, kind, hook, about, principal) do
    case Calls.hook(at, app, kind, hook, about, principal) do
      {:ok, result} -> {:ok, result}
      {:forwarded, %{"answer" => result}} -> {:ok, result}
      {:error, why} -> {:error, why}
    end
  end
end
