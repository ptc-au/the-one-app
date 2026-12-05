defmodule Vault.Items do
  @moduledoc """
  An item: its fields (a secret one never read back), its websites, who has access (`Vault.Access`), what kind it is,
  and its status, as the app that keeps it says. Every write of an item that may make it goes through `write!/5`.

  Its record:

      %{"id", "name", "kind", "type", "app", "hosts", "access", "oauth", "fields", "contents", "status", "added", "changed"}

  - `kind` is stored once, as it's made, never worked out again: `password`, which a person or an agent keeps; `account`,
    a sign-in or a secret an app keeps for itself; or `app_item`, an item of a type an app registered (`vault.types`),
    `type` naming it by its app's artifact and its name: `%{"app" => "network/apps/chrome-profiles", "name" => "Chrome
    profile"}`.
  - `app` is the app that keeps an account or an app item, which alone says its status; nil for a password.
  - `status` is nil when it's ready, else `%{"state" => "busy" | "needs_action", "message", "action", "by"}`.
  """

  alias OneCore.Apps
  alias Vault.{Secrets, Store}

  @kinds ~w(password account app_item)

  # An item's status, which only the app that keeps it moves (`status!/5`): ready, which shows nothing; busy, something's
  # under way; or needs_action, its person has to act. Any moves to any other, and to itself with new words:
  #
  #   ready <-> busy <-> needs_action <-> ready
  @status_moves %{"ready" => ~w(ready busy needs_action), "busy" => ~w(ready busy needs_action), "needs_action" => ~w(ready busy needs_action)}

  @doc "The kinds an item may be."
  def kinds, do: @kinds

  @doc """
  The one write of an item that may make it: finds `name` and gives its record to `change`, which gives what it's to
  be, or makes it first from `made` where there's none and `made` says how (`password/1`, `kept_by/3`). `by` is
  whoever writes, which must have access to an item that's there: `:person`, or `{:app, artifact}`.
  """
  def write!(call, db, name, made, by, change) do
    found = Store.find(call, db, name)

    item =
      cond do
        found -> Vault.Access.may!(found, by)
        made -> Store.create(call, db, name, made)
        true -> raise OneCore.Call.Refused, "There's no item named #{name} in the Vault."
      end

    Store.change!(db, item, change)
  end

  @doc "A new password's record: what a person or an agent keeps, with access for nobody until they say."
  def password(hosts), do: blank("password", nil, nil, hosts, [])

  @doc """
  A new record for what `app` keeps: an item of its type where the name is of one it registered, or else an account,
  with access for it alone.
  """
  def kept_by(call, app, name, hosts \\ []) do
    case type_of(call, app, name) do
      nil -> blank("account", nil, app, hosts, [app])
      type -> blank("app_item", %{"app" => app, "name" => type.name}, app, hosts, [app])
    end
  end

  @doc """
  What its person presses to sign an item of an app's type in again, if its type says how to make one: the tool that makes
  one, as the Vault's Add Account runs it, or nil.
  """
  def sign_in_action(call, %{"type" => %{"app" => app, "name" => name}}) do
    with %{create: %{"tool" => tool} = create} <- Enum.find(types(call), &(&1.artifact == app and &1.name == name)),
         do: %{"label" => "Sign In", "tool" => tool, "inputs" => create["inputs"] || %{}}
  end

  def sign_in_action(_call, _item), do: nil

  @doc "The type `app` registered (`types/1`) that an item named `name` is of, by its prefix, or nil."
  def type_of(call, app, name), do: Enum.find(types(call), &(&1.artifact == app and String.starts_with?(name, &1.prefix)))

  defp blank(kind, type, app, hosts, access) do
    %{
      "kind" => kind,
      "type" => type,
      "app" => app,
      "hosts" => hosts!(hosts),
      "access" => access,
      "oauth" => nil,
      "fields" => [],
      "contents" => %{},
      "status" => nil,
      "added" => nil
    }
  end

  @doc "The item named `name`, or raises."
  def find!(call, db, name), do: Store.find(call, db, name) || raise(OneCore.Call.Refused, "There's no item named #{name} in the Vault.")

  @doc "An item's field by its name, as it's kept, or nil."
  def field(item, name), do: Enum.find(item["fields"], &(&1["name"] == name))

  @doc """
  An item's fields, by name: a secret one as it's sealed to the edge, which tells one value from another and holds
  none (`Vault.Secrets`), and one that isn't as its value.
  """
  def fields(item), do: Map.new(item["fields"], &{&1["name"], &1["sealed"] || &1["value"]})

  @doc "Whether the item has the field as given already, with all its websites: a write of it would change nothing."
  def holds?(item, field, value, secret, hosts),
    do: Enum.any?(item["fields"], &(&1["name"] == field and same?(&1, value) and &1["secret"] == (secret == true))) and hosts!(hosts) -- item["hosts"] == []

  defp same?(%{"sealed" => _} = kept, value), do: kept["sha256"] == Secrets.sha256(value) and kept["length"] == String.length(value)
  defp same?(kept, value), do: kept["value"] == value

  @doc """
  Puts fields in a record, each in place of one by its name or after the rest: `fields` are `{name, value, secret}`,
  and each secret one is sealed to the edge for the record's websites, all in one ask (`Vault.Secrets`).
  """
  def put_fields(item, db, fields) do
    secret = for {name, value, true} <- fields, into: %{}, do: {field!(name), value}
    sealed = Secrets.sealed(Store.artifact(db, item["id"]), secret, sites(item))
    item = if sealed_for?(item), do: Map.put(item, "sealed_for", sites(item)), else: item

    Enum.reduce(fields, item, fn {name, value, secret?}, item ->
      name = field!(name)
      put(item, if(secret? == true, do: Secrets.field(name, sealed[name]), else: %{"name" => name, "value" => value, "secret" => false}))
    end)
  end

  def put_field(item, db, name, value, secret), do: put_fields(item, db, [{name, value, secret}])

  @doc "Puts a secret field in a record as the edge sealed it for the record's item (`Vault.Secrets.field/2`)."
  def put_kept(item, name, kept), do: put(item, Secrets.field(field!(name), kept))

  defp put(item, %{"name" => name} = field) do
    Map.update!(item, "fields", fn fields ->
      if Enum.any?(fields, &(&1["name"] == name)),
        do: Enum.map(fields, &if(&1["name"] == name, do: field, else: &1)),
        else: fields ++ [field]
    end)
  end

  @doc """
  Adds websites to a record's: a write never takes one away, which only its person does. Its secrets are sealed again
  for them, as the edge sends each only to the websites it was sealed for, for `call`, which its person's device signed.
  """
  def add_hosts(item, call, db, hosts) do
    hosts = Enum.uniq(item["hosts"] ++ hosts!(hosts))

    if hosts == item["hosts"] do
      item
    else
      was = sealed_for?(item)
      item = %{item | "hosts" => hosts}
      sealed = Secrets.resealed(call, Store.artifact(db, item["id"]), item["fields"], sites(item))
      item = %{item | "fields" => Enum.map(item["fields"], &if(kept = sealed[&1["name"]], do: Secrets.field(&1["name"], kept), else: &1))}
      if was, do: Map.put(item, "sealed_for", sites(item)), else: item
    end
  end

  @doc "Whether each of an item's secrets is sealed to the edge for the websites it goes to, as `reseal/2` leaves them."
  def sealed_for?(item),
    do: item["sealed_for"] == sites(item) or not Enum.any?(item["fields"], &(&1["secret"] == true))

  @doc """
  Whether `reseal/3` has something to do for `call`: a secret kept as its value, from before, or, for a call its
  person's device signed, which the edge opens one for, one sealed for other sites.
  """
  def reseal?(call, item), do: resealed(call, item) != %{}

  defp resealed(call, item) do
    if sealed_for?(item),
      do: %{},
      else:
        for(
          %{"secret" => true, "name" => name} = field <- item["fields"],
          field["value"] || Secrets.signed(call),
          into: %{},
          do: {name, Map.take(field, ["sealed", "value"])}
        )
  end

  @doc """
  An item with its secrets sealed to the edge for the websites it goes to (`sites/1`), as `reseal?/2` says: one kept as
  its value, from before, and one sealed already, for other sites, for a call its person's device signed. It says it's
  sealed for them once each is.
  """
  def reseal(item, call, db) do
    fields = resealed(call, item)
    sealed = if fields == %{}, do: %{}, else: Secrets.ask!("seal", %{artifact: Store.artifact(db, item["id"]), fields: fields, hosts: sites(item), signed: Secrets.signed(call)})["sealed"]
    item = Enum.reduce(sealed, item, fn {name, kept}, item -> put_kept(item, name, kept) end)
    if map_size(fields) == Enum.count(item["fields"], &(&1["secret"] == true)), do: Map.put(item, "sealed_for", sites(item)), else: item
  end

  @doc """
  The websites an item's secrets are sealed for: its own, and its sign-in's token endpoint, where its refresh token
  is sent for new tokens.
  """
  def sites(item) do
    token = get_in(item, ["oauth", "token"])
    Enum.uniq(item["hosts"] ++ if(token, do: [Vault.Fetch.site!(URI.parse(token))], else: []))
  end

  @doc """
  What a use of an item's secret that nobody asked for, as a scheduled job's, says of it: where the edge opened it
  for no call its person's device signed and no grant of theirs (`unproven`), or refused to (`use` raised), its person is asked to allow it while
  they're away, by a grant in Sign In & Security (`vault_use`), on the item and once in a notification; where it was
  granted, that's done, and a use the edge opened for that clears the ask, which nothing else does. A call its person
  asked for says nothing of a grant.
  """
  def away(call, db, item, use) when is_function(use, 0) do
    use.()
  rescue
    refused in Secrets.Unproven ->
      away(call, db, item, refused.message)
      reraise Secrets.Unproven, [message: "#{item["name"]} is used while its person is away only once they allow it, on it in Vault (#{refused.message})."], __STACKTRACE__
  end

  def away(call, db, item, unproven) do
    asking? = get_in(item, ["status", "action", "tool"]) == "grant"

    cond do
      Secrets.signed(call) != nil -> item
      unproven != nil and not asking? -> ask_away(call, db, item)
      unproven == nil and asking? -> Store.change!(db, item, &if(get_in(&1, ["status", "action", "tool"]) == "grant", do: Map.put(&1, "status", nil), else: &1))
      true -> item
    end
  end

  defp ask_away(call, db, item) do
    artifact = Store.artifact(db, item["id"])
    name = "#{item["name"]} used while you're away"
    action = %{"label" => "Allow", "tool" => "grant", "inputs" => %{"tool" => "vault_use", "arguments" => %{"item" => artifact}, "name" => name}}
    status = %{"state" => "needs_action", "message" => "Your apps use it while you're away", "action" => action, "by" => "sign-in"}
    # The notification is once for the item (`asked_away`), which a cleared ask keeps: an ask a use the edge opened for
    # a while cleared (a sign-in's new tokens moved to it), and the next job's use set again, sent it every 10 minutes
    # to two people at PTC (5 Dec).
    asked = Store.random(9)

    changed =
      Store.change!(db, item, fn kept ->
        if get_in(kept, ["status", "state"]) == "needs_action", do: kept, else: Map.merge(kept, %{"status" => status, "asked_away" => kept["asked_away"] || asked})
      end)

    if changed["asked_away"] == asked do
      Store.notify(
        call,
        "Allow #{item["name"]} while you're away",
        "Your apps use it when you aren't using them. Open it in Vault to allow it.",
        "accounts#item=#{URI.encode_www_form(item["name"])}&owner=#{URI.encode_www_form(call.subject)}"
      )
    end

    changed
  end

  @doc """
  Moves an item's status, as the app that keeps it says (`@status_moves`): `:ready`, which keeps nothing; `:busy`,
  with a `message`; or `:needs_action`, with a `message` and the one `action` that fixes it.
  """
  def status!(call, db, item, app, state, message \\ nil, action \\ nil) do
    if item["app"] != app,
      do: raise(OneCore.Call.Refused, "Only the app that keeps #{item["name"]} says how it is, and #{Path.basename(app)} doesn't.")

    said = said!(state, message, action, app_name(call, app))
    from = if item["status"], do: item["status"]["state"], else: "ready"
    to = if said, do: said["state"], else: "ready"
    if to not in @status_moves[from], do: raise(OneCore.Call.Refused, "An item doesn't go from #{from} to #{to}.")
    if item["status"] != said, do: Store.change!(db, item, &Map.put(&1, "status", said)), else: item
  end

  # What an app said of its item's status, checked, as an item keeps it: nothing for `ready`, since fine is silent.
  defp said!(state, message, action, app) do
    case to_string(state) do
      "ready" ->
        nil

      "busy" when is_binary(message) ->
        %{"state" => "busy", "message" => message, "by" => app}

      "needs_action" when is_binary(message) and is_map(action) ->
        action = JSON.decode!(JSON.encode!(action))

        if not is_binary(action["label"]) or not is_binary(action["tool"]),
          do: raise(OneCore.Call.Refused, "An action has a label and a tool of the app's, with its inputs.")

        action = Map.take(action, ["label", "tool", "inputs"])

        %{"state" => "needs_action", "message" => message, "action" => action, "by" => app}

      _ ->
        raise OneCore.Call.Refused, "An item is ready, busy with a message, or needs_action with why and an action."
    end
  end

  def field!(name) do
    if is_binary(name) and name =~ ~r/^[A-Za-z0-9_]+$/,
      do: name,
      else: raise(OneCore.Call.Refused, "A field's name is letters, digits and _.")
  end

  @doc """
  A site is a host's name, with its port if it has one: never a path, so a secret goes to all of it or none. One given
  as a URL (an S3 bucket's address) is its host and port.
  """
  def hosts!(hosts) do
    for site <- hosts do
      case is_binary(site) && Regex.run(~r{^(?:[a-z][a-z0-9+.-]*://)?([a-z0-9.-]+(?::\d+)?)(?:[/?#]|$)}, site) do
        [_, host] -> host
        _ -> raise(OneCore.Call.Refused, "A site is a host's name, like api.example.com.")
      end
    end
  end

  @doc """
  The item types of the apps whoever this runs for has (`vault.types`), with each app's name, artifact, title and
  icon, and whether it's trusted, which decides where its component is drawn. A type that doesn't say what one must
  is left out.
  """
  def types(call) do
    # Asked by the hook's whole name, since an app keeping an item calls this in its own call, not the Vault's.
    {:ok, parts, _failed} = OneCore.Hooks.collect("vault.types", %{}, {call.actor, call.subject})
    running = Apps.running(call.subject)

    for {app, part} <- Enum.sort(parts),
        version = running[app],
        version != nil,
        type <- List.wrap(JSON.decode!(JSON.encode!(part))),
        type?(type) do
      %{
        id: "#{app}/#{type["name"]}",
        app: app,
        artifact: version.artifact,
        title: version.title,
        icon: version.icon,
        trusted: Map.get(version, :trusted, true),
        name: type["name"],
        prefix: type["prefix"],
        section: type["section"],
        component: type["component"],
        create: type["create"]
      }
    end
  end

  defp type?(%{"name" => name, "prefix" => prefix, "section" => section})
       when is_binary(name) and is_binary(prefix) and prefix != "" and is_binary(section),
       do: true

  defp type?(_type), do: false

  @doc "The apps' names as whoever this runs for finds them, by their artifacts."
  def names(call), do: Map.new(Apps.running(call.subject), fn {name, version} -> {version.artifact, name} end)
  def named(names, app), do: Map.get(names, app, Path.basename(app))
  def app_name(call, app), do: named(names(call), app)

  @doc "What a person calls an app, by its artifact."
  def title(call, app),
    do: Enum.find_value(Apps.running(call.subject), Path.basename(app), fn {_name, version} -> version.artifact == app && version.title end)

  # An action is kept as its tool and inputs. Where its tool is a screen (it says `ui`), `list` gives the page that
  # opens it, made from them as every link is (`client/sign-in.html#account&account=%2B614…`), so one is never kept.
  defp screen(%{"action" => %{"tool" => tool} = action, "by" => app} = status, running) do
    case running[app] && Enum.find(running[app].tools, &(&1.name == tool)) do
      %{ui: ui} when is_binary(ui) ->
        inputs = action["inputs"] || %{}
        put_in(status, ["action", "page"], "#{ui}##{tool}#{if inputs != %{}, do: "&" <> URI.encode_query(inputs)}")

      _ ->
        status
    end
  end

  defp screen(status, _running), do: status

  @doc "An item as `list` gives it: never a secret field's value."
  def listed(item, db, names, types, running) do
    fields =
      for field <- item["fields"] do
        if field["secret"],
          do: %{name: field["name"], secret: true},
          else: %{name: field["name"], secret: false, value: field["value"]}
      end

    type = item["type"] && Enum.find(types, &(&1.artifact == item["type"]["app"] and &1.name == item["type"]["name"]))
    apps = Enum.uniq(for who <- item["access"], who not in Vault.Access.own(), do: named(names, who))

    %{
      name: item["name"],
      artifact: Store.artifact(db, item["id"]),
      kind: item["kind"],
      type: type && type.id,
      status: item["status"] && screen(item["status"], running),
      fields: fields,
      hosts: item["hosts"],
      access: Enum.filter(Vault.Access.own(), &(&1 in item["access"])) ++ Enum.sort(apps),
      sign_in: item["oauth"] != nil,
      added: item["added"],
      changed: item["changed"]
    }
  end
end
