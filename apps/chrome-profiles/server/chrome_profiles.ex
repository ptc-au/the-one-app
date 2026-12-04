defmodule ChromeProfiles do
  @moduledoc """
  Chrome Profiles: browser profiles, like Personal and Work, that a Chrome browser starts from, signed in to what its
  person signed in to.

  A profile is an item in its person's own Vault, `Chrome profile: <name>`, which this app keeps (`keep/4`). Its
  contents are Chrome's whole user data dir as Chrome hands it over, a gzipped tarball without caches, which the
  Vault keeps as 1Password keeps a file (`write_contents/4`): a blob sealed under a key made for that save, which
  only the item holds. The tarball goes from the browser's machine to the bucket, and back to another, by Chrome's
  `send` and the link `chrome.starting` hands it, a chunk at a time, so a profile of any size is saved and never passes
  through a tool's result. Nor through a hook, which has seconds: a browser starts from a link to it that `chrome.starting`
  hands Chrome, and it's saved by `save`, which quits the browser's Chrome (Chrome's `quit`), sends what it packed,
  then closes it, and says each step as it goes. Nothing answers with a profile or its key. The Vault says when it was kept, which is when it was last saved: nothing of what's in the
  profile is read out of it, so nothing lists its history or extensions.

  Which browser is on which profile is a note in its person's own artifact of the app's, `browsers/<session>`, written as
  `open` or `update` opens it: Chrome hands a browser that's starting the note's profile, and refuses to close it
  (`chrome.closing`) until it's saved or discarded, unless the note says not to save it. An update's note says when
  it ends: `save_updates`, called by its person's timer at the end of their next update, or when a save that went
  quiet is next tried again (`Database.timer/5`), saves and closes any past it, once.

  An update's note also holds its `state`, so every app and agent sees the same one. It changes only as `@steps`
  says, and every app watching is told as it does: `starting` (its browser started, which may mean fetching Chrome), `opening` (the profile going in), `ready`, then `saving` or `discarding`, and the note is gone
  once it's closed. `failed`, with `why`, is one that couldn't start. Each call is one step from the state it finds,
  so a step that isn't one (Save while it's starting, Update while it's saving) is refused, and a close a server left
  half done is carried on by the next call or `save_updates`. A save that fails leaves the browser as it
  was, with why, so nothing in it is lost, and it's saved once its person tries again. So does one `save_updates`
  finds with its browser gone, or that hasn't moved in @lost_minutes, as one is whose server stopped midway: it's
  ended as one that couldn't be saved, saying which, so its person can Try Again or Discard. A browser an agent `open`s
  is `ready` from the start and has no end.
  """
  @behaviour OneCore.App
  alias OneCore.{Artifact, Call}

  @item "Chrome profile: "
  @update_minutes 15
  # A save or a close says each stage it reaches, and a profile of hundreds of MB saves in a minute or so, so one at a
  # stage longer than this was lost with the server running it, which says nothing as it goes: `save_updates` ends a
  # save like that as one that couldn't be, carries on a close, and tries again one that couldn't be saved.
  @lost_minutes 10
  @profile %{type: "string", description: "the profile, by its name, like Personal or Work"}
  @browser %{type: "string", description: "a browser you opened on it, by its session; default the one your person is updating it in"}
  # An update's states, by the state it's in and what happens, as the moduledoc says. `update` is `update` on a
  # browser that's ready, `start` on any other, and `expire` is `save_updates`.
  @steps %{
    {nil, "start"} => "starting",
    {"failed", "start"} => "starting",
    {"ready", "start"} => "starting",
    {"ready", "update"} => "ready",
    {"starting", "opening"} => "opening",
    {"starting", "opened"} => "ready",
    {"opening", "opened"} => "ready",
    {"ready", "opened"} => "ready",
    {"starting", "fail"} => "failed",
    {"opening", "fail"} => "failed",
    {"ready", "save"} => "saving",
    {"ready", "discard"} => "discarding",
    {"failed", "discard"} => "discarding",
    {"saving", "fail"} => "ready",
    {"discarding", "fail"} => "ready",
    {"ready", "expire"} => "saving",
    {"starting", "expire"} => "discarding",
    {"opening", "expire"} => "discarding",
    {"failed", "expire"} => "discarding",
    {"saving", "expire"} => "saving",
    {"discarding", "expire"} => "discarding"
  }
  @states @steps |> Map.values() |> Enum.uniq()

  @impl true
  def requires do
    %{
      "core" => ">= 0.32.107",
      "vault" => "to keep your profiles",
      "chrome" => "to open a browser with a profile",
      "database" => "to save an update by itself once its time is up"
    }
  end

  @impl true
  def hooks, do: ["chrome.starting", "chrome.closing", "vault.types"]

  # It has no app: its profiles are items of a type of the Vault's, which lists them and draws one with this app's
  # component (`vault.types`), so it draws itself.
  @impl true
  def icon, do: "client/icon.svg"

  @impl true
  def tools do
    [
      %{
        name: "list",
        read_only: true,
        description:
          "Your profiles: each one's name, when it was last saved (ms since 1970), and, while your person is updating it, its browser's session and when that ends. Never what's in it: not what's signed in, nor its history.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            profiles: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  profile: %{type: "string"},
                  saved: %{type: ["integer", "null"], description: "When it was last saved, in milliseconds since 1970"},
                  updating: %{
                    type: ["object", "null"],
                    description:
                      "While your person is updating it: its browser's session, when that ends, its state, and why, where it went wrong",
                    properties: %{
                      session: %{type: "string"},
                      until: %{type: "integer"},
                      stage: %{type: ["string", "null"], description: "What it's doing while it's saving or closing"},
                      state: %{type: "string", enum: @states},
                      why: %{type: ["string", "null"]},
                      window: %{type: ["string", "null"], description: "The computer whose screen its browser is a window on, where it's one"}
                    },
                    required: ["session", "until", "state", "why"]
                  }
                },
                required: ["profile", "saved", "updating"]
              }
            }
          },
          required: ["profiles"]
        }
      },
      %{
        name: "create",
        description: "Create a profile, signed in to nothing yet.",
        inputs: %{
          type: "object",
          required: ["name"],
          properties: %{name: %{type: "string", minLength: 1, maxLength: 40, description: "like Personal or Work"}}
        },
        outputs: %{type: "object", properties: %{profile: @profile}, required: ["profile"]}
      },
      %{
        name: "rename",
        ui: "client/update.html",
        path: "{profile}/rename",
        runtime_version: 9,
        description: "Rename a profile.",
        inputs: %{type: "object", required: ["profile", "name"], properties: %{profile: @profile, name: %{type: "string", minLength: 1, maxLength: 40}}},
        outputs: %{type: "object", properties: %{profile: @profile, was: %{type: "string"}}, required: ["profile", "was"]}
      },
      %{
        name: "remove",
        description: "Delete a profile and everything signed in on it: it's in Recently Deleted for 30 days, where it can be restored, then gone.",
        inputs: %{type: "object", required: ["profile"], properties: %{profile: @profile}},
        outputs: %{type: "object", properties: %{profile: @profile}, required: ["profile"]}
      },
      %{
        name: "open",
        description:
          "Open a Chrome browser on a profile: it starts as the profile was last saved, signed in to what it is. Then use Chrome's tools with its session. `save` with its session saves it back to the profile and closes it, and `discard` closes it without saving; with `save` false, Chrome's `close` does too. Two browsers on one profile each start from its last save, and the last saved is what's kept.",
        inputs: %{
          type: "object",
          required: ["profile", "session", "description"],
          properties: %{
            profile: @profile,
            session: %{type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "the browser's name, which Chrome's tools take"},
            description: %{type: "string", description: "what it's for, in a few words"},
            url: %{type: "string", description: "the page to open"},
            machine: %{type: "string", description: "the machine to run it on, by its name, as Chrome's `open` takes it; default this one, or the first that's on"},
            save: %{type: "boolean", description: "whether it's saved back to the profile before it's closed; default true. false for a throwaway"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            profile: @profile,
            session: %{type: "string", description: "What Chrome's tools take"},
            text: %{type: "string", description: "What navigating to url said, if it was given"}
          },
          required: ["profile", "session"]
        }
      },
      %{
        name: "update",
        ui: "client/update.html",
        path: "{profile}",
        runtime_version: 9,
        description:
          "Open a profile's browser for your person, under this call and in Vault on any device of theirs, to sign in to sites themselves, or anything else they'd do in their browser. Never sign in for them. It's saved when they tap Save there, or after #{@update_minutes} minutes.",
        inputs: %{
          type: "object",
          required: ["profile"],
          properties: %{profile: @profile, url: %{type: "string", description: "a page to open it at, like a site's sign-in page; default a new tab"}}
        },
        outputs: %{
          type: "object",
          properties: %{
            profile: @profile,
            session: %{type: "string", description: "Its browser, which you don't use while they do"},
            until: %{type: "integer", description: "When it's saved by itself, in milliseconds since 1970"},
            then: %{type: "string", description: "What to tell them"}
          },
          required: ["profile", "session", "until", "then"]
        }
      },
      %{
        name: "save",
        task_support: :optional,
        description:
          "Save a profile's browser back to it, and close the browser: the one your person is updating it in, or one you opened on it, by its session. A profile of hundreds of MB takes a minute or so. One that couldn't be saved stays open, with nothing lost, and saving it again tries again.",
        inputs: %{type: "object", required: ["profile"], properties: %{profile: @profile, session: @browser}},
        outputs: %{type: "object", properties: %{profile: @profile}, required: ["profile"]}
      },
      %{
        name: "discard",
        description:
          "Close a profile's browser without saving it: the one your person is updating it in, or one you opened on it, by its session. The profile stays as it was last saved.",
        inputs: %{type: "object", required: ["profile"], properties: %{profile: @profile, session: @browser}},
        outputs: %{type: "object", properties: %{profile: @profile}, required: ["profile"]}
      },
      %{
        name: "save_updates",
        task_support: :optional,
        description:
          "Save and close the updates past their #{@update_minutes} minutes, and end as couldn't be saved, saying why, a save whose browser is gone or that hasn't moved in #{@lost_minutes} minutes, so its person can try again or discard it. It's run every minute.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            saved: %{type: "array", items: %{type: "string"}, description: "The browsers saved and closed"},
            stopped: %{type: "array", items: %{type: "string"}, description: "The browsers whose save was ended as couldn't be saved"}
          },
          required: ["saved", "stopped"]
        }
      }
    ]
  end

  @impl true
  def call("list", _inputs, call) do
    updating =
      for {session, %{"update" => until} = note} <- notes(call),
          until,
          into: %{},
          do: {note["profile"], %{session: session, until: until, state: note["state"], stage: note["stage"], why: note["why"], window: note["window"]}}

    # When it was saved is when the Vault kept its contents, which one never saved has none of yet.
    profiles =
      for %{name: @item <> name, contents: contents} <- vault(call).items(call) do
        %{profile: name, saved: with(%{at: at} <- contents["profile"], do: at * 1000), updating: updating[name]}
      end

    %{profiles: profiles}
  end

  def call("create", %{"name" => name}, call) do
    name = String.trim(name)
    if name == "", do: raise(Call.Refused, "A profile has a name")
    if Enum.any?(profiles(call), &(String.downcase(&1) == String.downcase(name))), do: raise(Call.Refused, "You have a profile called #{name} already")
    vault(call).keep(call, @item <> name, %{})
    %{profile: name}
  end

  def call("rename", %{"profile" => from, "name" => to}, call) do
    from = profile!(call, from)
    to = String.trim(to)
    if Enum.any?(profiles(call), &(String.downcase(&1) == String.downcase(to) and &1 != from)), do: raise(Call.Refused, "You have a profile called #{to} already")
    vault(call).rename(call, @item <> from, @item <> to)
    for {session, %{"profile" => ^from}} <- notes(call), do: note(call, session, &%{&1 | "profile" => to})
    %{profile: to, was: from}
  end

  def call("remove", %{"profile" => name}, call) do
    name = profile!(call, name)
    vault(call).remove(call, @item <> name)
    %{profile: name}
  end

  def call("open", %{"profile" => name, "session" => session} = inputs, call) do
    name = profile!(call, name)
    open!(call, session, name)
    note(call, session, fn _ -> %{"profile" => name, "save" => Map.get(inputs, "save", true), "update" => nil, "state" => "ready"} end)
    opened = Call.tool(call, "chrome", "open", Map.take(inputs, ~w(session description url machine)))
    Map.put(opened, "profile", name)
  end

  def call("update", %{"profile" => name} = inputs, call) do
    name = profile!(call, name)
    session = update_session(name)
    running = open!(call, session, name)
    until = System.system_time(:millisecond) + @update_minutes * 60_000
    changes = %{"profile" => name, "save" => true, "update" => until, "why" => nil}
    # Only a browser that's ready is carried on with as it is: any other (one a carry left half done) starts.
    event = if running and match?(%{"state" => "ready"}, note(call, session)), do: "update", else: "start"
    %{"update" => until, "state" => state} = step(call, session, event, changes)
    # Chrome's own window, toolbar, tabs and extensions, which its person uses live, as they would their own Chrome.
    opening = Map.merge(%{"session" => session, "description" => "Updating #{name}", "headed" => true}, Map.take(inputs, ["url"]))

    try do
      opened = Call.tool(call, "chrome", "open", opening)
      step(call, session, "opened", %{"window" => opened["window"]})
    rescue
      # One that was running already is as it was: the caller hears why.
      e ->
        if state != "ready", do: step(call, session, "fail", %{"why" => Exception.message(e)})
        reraise e, __STACKTRACE__
    end

    timed(call)

    %{
      profile: name,
      session: session,
      until: until,
      then:
        "It's open for your person under this call, where your chat shows apps' pages, and in Vault on any device of theirs, where the profile says Updating under Chrome Profiles. " <>
          "Ask them to use it (notifications_send reaches their devices, if they aren't in this chat) and sign in to what they want, in its own address bar and tabs. " <>
          "It's saved when they tap Save, or in #{@update_minutes} minutes. Don't sign in for them, and don't use its browser while they do."
    }
  end

  def call(tool, %{"profile" => name} = inputs, call) when tool in ~w(save discard) do
    name = profile!(call, name)
    close(call, name, inputs["session"] || update_session(name), tool)
    %{profile: name}
  end

  # One past its end is saved, or closed if it never started. One that couldn't be saved waits for its person to try
  # again, and is tried again only once it hasn't moved in @lost_minutes, as a close a server lost midway is. A save
  # whose browser is gone, or that hasn't moved in @lost_minutes, is ended as one that couldn't be, saying why.
  def call("save_updates", _inputs, call) do
    now = System.system_time(:millisecond)
    lost = now - @lost_minutes * 60_000
    # A profile deleted while its browser was open has nothing to save it to: its browser waits as it is.
    notes = notes(call)
    kept = if notes == [], do: [], else: profiles(call)
    notes = for {_session, note} = noted <- notes, note["profile"] in kept, do: noted
    saving = for {session, %{"state" => "saving"} = note} <- notes, do: {session, note}
    open = if saving == [], do: [], else: for(%{"session" => session} <- Call.tool(call, "chrome", "list", %{})["browsers"], do: session)

    stopped =
      for {session, note} <- saving, (note["at"] || 0) < lost or session not in open do
        why =
          if session in open,
            do: "Its save stopped at #{note["stage"] || "its start"} and said nothing for #{@lost_minutes} minutes, as one does when the server saving it stops.",
            else: "Its browser closed before it was saved."

        step(call, session, "fail", %{"why" => why})
        session
      end

    saved =
      for {session, %{"update" => until, "profile" => name, "state" => state} = note} <- notes,
          state != "saving",
          until && until < now,
          state in ~w(starting opening failed) or (state == "ready" and note["why"] == nil) or (note["at"] || 0) < lost do
        close(call, name, session, "expire")
        session
      end

    timed(call)
    %{saved: saved, stopped: stopped}
  end

  # Has its person's timer call `save_updates` when their next update ends, or a save or a close that couldn't be is
  # next tried again, as `save_updates` does once one hasn't moved in @lost_minutes (`Database.timer/5`).
  defp timed(call) do
    times =
      for {_session, %{"update" => until} = note} <- notes(call), until != nil do
        if note["state"] in ~w(saving failed), do: (note["at"] || 0) + @lost_minutes * 60_000, else: until
      end

    next = if times != [], do: div(Enum.min(times), 1000) + 1
    Call.app(call, "database").timer(call, "save_updates", %{}, next)
  end

  # A profile is an item of the Vault's, in a section of its own, drawn by `client/profile.tsx`.
  @impl true
  def hook("vault.types", _about, _call),
    do: [
      %{
        name: "Chrome profile",
        section: "Chrome Profiles",
        prefix: @item,
        component: "profile",
        create: %{tool: "create", name: true}
      }
    ]

  # A browser on a profile is starting: it starts from the profile's last save, if it has one, which Chrome fetches
  # by the link and key handed it.
  def hook("chrome.starting", %{"session" => session}, call) do
    with %{"profile" => name} = note <- note(call, session),
         true <- name in profiles(call),
         _ <- if(note["state"] == "starting", do: step(call, session, "opening")),
         %{} = user_data <- vault(call).read_contents(call, @item <> name, "profile", &Map.take(&1, ["link", "key"])) do
      %{"user_data" => user_data}
    else
      _ -> %{}
    end
  end

  # A browser on a profile is closing: one whose note says it's saved closes only by `save` or `discard`, so what's in
  # it isn't lost, and its note goes as it does.
  def hook("chrome.closing", %{"session" => session}, call) do
    case note(call, session) do
      %{"profile" => name, "save" => true} ->
        if name in profiles(call),
          do:
            {:refuse,
             "#{session} is on the profile #{name}, which keeps what it closes with.\n\n" <>
               "Chrome Profiles' `save` (profile #{name}, session #{session}) saves it and closes it, and `discard` closes it without saving."},
          else: forget(call, session)

      _ ->
        forget(call, session)
    end
  end

  # Saves a profile from its browser, saying each stage as it goes: Chrome quit and the user data dir packed, then sent
  # as its contents in the Vault, which keeps the last save until this one is whole.
  defp save(call, name, session) do
    Call.stage(call, "Quitting Chrome")
    %{"size" => size} = timed("chrome quit", fn -> Call.tool(call, "chrome", "quit", %{"session" => session}) end)
    stage(call, session, "Saving #{Float.round(size / 1_000_000, 1)} MB to your Vault")
    timed("vault write_contents", fn -> vault(call).write_contents(call, @item <> name, "profile", &timed("chrome send", fn -> send_profile(call, session, &1)["size"] end)) end)
  end

  # Chrome's `send` of the profile's tarball `quit` packed, by what the Vault hands over.
  defp send_profile(call, session, %{"link" => link, "key" => key}),
    do: Call.tool(call, "chrome", "send", %{"session" => session, "link" => link, "key" => key})

  # The browser a person updates a profile in.
  defp update_session(name), do: "update-" <> (name |> String.downcase() |> String.replace(~r/[^a-z0-9]+/, "-") |> String.trim("-"))

  # Saves or discards a browser on a profile (`event`), as a step to `saving` or `discarding`, then closes it. One that
  # couldn't be saved or closed is ready again, saying why, and kept as it is.
  defp close(call, name, session, event) do
    if not match?(%{"profile" => ^name}, note(call, session)) do
      raise Call.Refused, "#{name} has no browser #{if session == update_session(name), do: "your person is updating it in", else: "called #{session}"}"
    end

    # A save's first word to its note is its first stage.
    %{"state" => state} = step(call, session, event, if(event == "save", do: %{"stage" => "Quitting Chrome"}, else: %{}))

    try do
      if state == "saving", do: save(call, name, session)
      stage(call, session, "Closing its browser", %{"save" => false})
      Call.tool(call, "chrome", "close", %{"session" => session})
    rescue
      e ->
        if note(call, session), do: step(call, session, "fail", %{"why" => Exception.message(e)})
        reraise e, __STACKTRACE__
    end

    # A browser that was gone already closes without `chrome.closing`, so its note goes here.
    forget(call, session)
  end

  # Says what a save or a close is doing: to its caller, and in its note, for its person's screen. The Vault's row
  # says Saving… from the step and not each stage, since each word to the Vault is a call to it, and a save said five.
  defp stage(call, session, text, changes \\ %{}) do
    Call.stage(call, text)
    transition(call, session, nil, Map.put(changes, "stage", text))
    Call.changed(call)
  end

  # Takes an update one step (`event`, by `@steps`) from the state its note is in, with `changes` to the note, and
  # gives the note. A `nil` event only changes the note.
  defp step(call, session, event, changes \\ %{}) do
    note = transition(call, session, event, changes)
    shown(call, note)
    Call.changed(call)
    note
  end

  defp transition(call, session, event, changes) do
    timed("note update", fn -> note(call, session, fn note ->
        was = note && note["state"]

        state =
          cond do
            event == nil -> was
            to = @steps[{was, event}] -> to
            true -> raise Call.Refused, "#{(note || changes)["profile"]} can't #{event} while it's #{was || "not being updated"}"
          end

        # A stage is of the state it's said in, and when it was said is when the note last moved.
        note = if event, do: Map.delete(note || %{}, "stage"), else: note || %{}
        note = Map.merge(note, changes) |> Map.merge(%{"state" => state, "at" => System.system_time(:millisecond)})
        if state in ~w(starting ready saving discarding) and event != "fail", do: Map.put(note, "why", nil), else: note
      end) end)
  end

  # Which of the Vault's three states the profile is in, from its update's own, said only of a profile that's there,
  # which whoever takes a step has found already: busy while its browser starts, is
  # open for its person, saves or closes; needs_action, with Try Again, where it couldn't start or couldn't save;
  # ready with no update. Its person isn't notified: they're in the update, which shows what went wrong.
  defp shown(call, %{"profile" => name, "update" => until} = note) when until != nil do
    {state, message, action} =
      case note do
        %{"state" => "failed"} -> {:needs_action, "Couldn't start its browser", %{label: "Try Again", tool: "update", inputs: %{profile: name}}}
        %{"state" => "ready", "why" => why} when why != nil -> {:needs_action, "Couldn't save", %{label: "Try Again", tool: "save", inputs: %{profile: name}}}
        %{"state" => "ready"} -> {:busy, "Updating", nil}
        %{"state" => "saving"} -> {:busy, "Saving…", nil}
        %{"state" => "discarding"} -> {:busy, "Closing…", nil}
        %{"state" => _starting} -> {:busy, "Starting…", nil}
      end

    timed("vault state", fn -> vault(call).state(call, @item <> name, state, message, action) end)
  end

  defp shown(_call, _note), do: :ok

  # A browser that's open already is only carried on with on the same profile: Chrome hands it a profile as it starts.
  # Whether it's running.
  defp open!(call, session, name) do
    running = Enum.find(Call.tool(call, "chrome", "list", %{})["browsers"], &(&1["session"] == session and &1["state"] == "running"))

    case {running, note(call, session)} do
      {nil, _} -> false
      {_, %{"profile" => ^name}} -> true
      _ -> raise Call.Refused, "#{session} is open already, not on #{name}.\n\nChrome's `close` closes it, or open another session."
    end
  end

  # The profiles' names, by their items in whoever this call is for's Vault, which this app keeps.
  defp profiles(call), do: for(%{name: @item <> name} <- vault(call).items(call), do: name)

  defp profile!(call, name) do
    Enum.find(profiles(call), &(String.downcase(&1) == String.downcase(String.trim(name)))) ||
      raise Call.Refused, "You have no profile called #{name}.\n\n`list` shows yours, and `create` makes one."
  end

  defp vault(call), do: Call.app(call, "vault")

  # Which profile each of whoever this call is for's browsers is on, by its session.
  defp notes(call) do
    prefix = "browsers/"
    names = Artifact.list(call.own, prefix)
    for {name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(call.own, names)), do: {String.replace_prefix(name, prefix, ""), JSON.decode!(data)}
  end

  defp note(call, session) do
    case Artifact.read(call.own, at(session)) do
      {:ok, data, _tag} -> JSON.decode!(data)
      :absent -> nil
    end
  end

  # Changes the session's note in one step, and gives it: `change` is given it as it is now, or `nil`.
  defp note(call, session, change) do
    JSON.decode!(Artifact.update(call.own, at(session), &JSON.encode!(change.(&1 && JSON.decode!(&1)))))
  end

  # A browser's note goes as it closes, and its profile is ready again.
  defp forget(call, session) do
    with %{} = note <- note(call, session) do
      Artifact.remove(call.own, at(session))
      name = note["profile"]
      if note["update"] != nil and name in profiles(call), do: vault(call).state(call, @item <> name, :ready)
    end

    :ok
  end
  defp at(session), do: "browsers/#{session}"

  # One of a save's steps as a span in Telemetry, since the Vault and Artifact calls it makes have none of their own.
  defp timed(name, fun), do: :otel_tracer.with_span(:opentelemetry.get_application_tracer(__MODULE__), "chrome-profiles " <> name, %{}, fn _span -> fun.() end)
end
