defmodule Vault.Store do
  @moduledoc """
  Where someone's Vault is kept. Each item is an artifact of its own, `<owner>/made/vault/<id>`, so soft delete deletes,
  restores and purges one as it does anything an app made, and the Vault keeps no lifecycle of its own: it stores and
  encrypts. An item's record is the blob `<id>/item`, encrypted with the Vault's keys, and changed in one step
  (`change!/3`); its contents are blobs beside it, `<id>/contents/<blob>`, each sealed under a key the record holds.
  Their Vault's database, encrypted the same, says which id each name is (`artifacts`), so finding one by name is one
  read, and one soft delete took aside isn't there to read until it's restored. It keeps what's been asked for
  (`Vault.Requests`), the sign-ins under way (`Vault.SignIns`) and what's been handed to commands (`Vault.Handles`) too.
  """

  alias OneCore.{Artifact, Call, Server}

  # A database runs the statements it hasn't, as many as its `user_version` counts (`Database.transaction/3`). The
  # Vaults made before the schema was squashed to what follows ran 20 statements, so a new one counts the same: a
  # statement added at the end is the 21st for a Vault of either kind.
  @squashed List.duplicate("select 1", 17)

  @schema @squashed ++ [
    # Which item each name is, as each item is an artifact of its own.
    "create table artifacts (id text primary key, name text not null)",
    """
    create table requests (
      id text primary key, title text not null, fields text not null, hosts text not null, app text, why text,
      state text not null, at integer not null, by text
    ) without rowid
    """,
    # Where each sign-in began, the apps it's for, and how it ended, which its page says (`Vault.SignIns`).
    """
    create table sign_ins (
      state text primary key, verifier text not null, service text not null, app text not null,
      item text not null, at integer not null, began text, apps text, ended text, ending text
    ) without rowid
    """,
    # The browser a sign-in's link was opened in, by its hash, which alone finishes it.
    "alter table sign_ins add column browser text",
    # What's been handed to commands (`Vault.Handles`), and what a browser sent until it's used.
    """
    create table handles (
      id text primary key, item text, field text, site text, value text, by text,
      at integer not null, expires integer not null, used integer, used_by text
    ) without rowid
    """,
    # The item a request was answered with, which its asker finds it by.
    "alter table requests add column item text",
    "select 1",
    # When a sign-in's browser came back and its code began to be swapped for tokens, which happens once.
    "alter table sign_ins add column finishing integer",
    # How a sign-in ends once its item keeps its tokens, written before it does (`Vault.SignIns`).
    "alter table sign_ins add column kept text",
    "drop table if exists versions"
  ]

  # Someone's Vault is theirs alone: no relation tuple has anyone else ask for a user, the network's owner included.
  defp mine!(%Call{subject: subject, actor: actor} = call) do
    if String.starts_with?(subject, "users/") and actor not in [subject, nil],
      do: raise(Call.Refused, "#{subject}'s Vault is theirs alone.")

    call
  end

  @doc "The artifact of the database of whoever a call of the Vault's own tools is for."
  def items_artifact(call), do: Call.make(mine!(call), "items")

  @doc "Their Vault, opened: on a server they chose, which this call ends up on."
  def own(call), do: encryption(call).encrypted(call, items_artifact(call))

  @doc """
  The Vault of whoever `as` is for, another's than `call`'s (the network's, or a group's), opened here where this server
  opens it, or else `call` is run by one of the servers that do and act for whoever it's for, and ends with its answer.
  A server that doesn't is refused their data by the presigner. Only a server acting for someone is believed about what
  they ask, and that their Vault's app asked it (`OneCore.Mcp.Principal`), so the call is passed on as theirs.
  """
  def opened(call, as) do
    servers = encryption(call).should()

    if call.subject == as.subject or call.server in servers do
      own(as)
    else
      :no_response = Call.forward(call, servers)
      raise "#{as.subject}'s Vault can't be opened just now: none of the servers that open it answered."
    end
  end

  @doc "The same artifact by its name, for an app that uses the Vault, which finds it added as `vault`."
  def theirs(call), do: "#{mine!(call).subject}/made/vault/items"

  @doc "Their Vault, for an app that uses it: it reaches it as an editor, which a tuple says once it has access to an item."
  def reached(call), do: encryption(call).encrypted(call, Call.reach(call, theirs(call), "editor"))

  def encryption(call), do: Call.app(call, "encryption")

  @doc """
  A transaction on someone's Vault's database. It's theirs, so this server's copy of it is kept by its name. One that
  writes sets the Vault's timer in it too (`armed/1`), so whatever it left to expire has the timer set with it, never
  in a transaction after it that a server stopping between them doesn't make.
  """
  def transaction(call, artifact, fun, options \\ []) do
    database = Call.app(call, "database")
    call = %{call | own: artifact, folder: Path.join(Server.home(), Artifact.name(artifact))}

    database.transaction(
      call,
      @schema,
      fn d ->
        before = changes({database, d})
        result = fun.({database, d})
        if changes({database, d}) != before, do: armed({database, d})
        result
      end,
      options
    )
  end

  defp changes(d), do: d |> query("select total_changes() as n") |> hd() |> Map.fetch!("n")

  # Has the Vault's timer go off when a request next waits a week or ended a month ago, or a handle's time is over or
  # it's a month old (`Database.timer/5`), where One Core's clock finds it.
  defp armed({database, db} = d) do
    next = Enum.reject([Vault.Requests.next(d), Vault.Handles.next(d)], &is_nil/1)
    database.timer(db, "expire", %{}, Enum.min(next, fn -> nil end))
  end

  def query({database, db}, sql, values \\ []), do: database.query(db, sql, values)

  @doc "Where someone's items are: their Vault's database, with its keys and its reach, at the folder it's in."
  def root(%Artifact{} = db), do: %Artifact{db | prefix: String.replace_suffix(db.prefix, "items/", "")}

  @doc "An item's artifact, by its id, as soft delete knows it."
  def artifact(db, id), do: root(db).prefix <> id

  @doc "An item's record, by its id, or nil where it's gone or aside."
  def record(call, db, id) do
    case Artifact.read(root(db), "#{id}/item") do
      {:ok, data, _tag} -> sealed(call, db, JSON.decode!(data))
      :absent -> nil
    end
  end

  @doc """
  A record with its secrets sealed for the websites they go to (`Vault.Items.sites/1`), as `sealed_for` says they
  were: one kept as its value, from before they were sealed to the edge (`Vault.Secrets`), or sealed for other sites,
  is sealed again as it's first read since, in one step, and changed for nothing else. One sealed for other sites is
  opened to be sealed again, so only for a call its person's device signed (`Vault.Items.reseal/3`).
  """
  def sealed(call, db, record) do
    if not Vault.Items.reseal?(call, record) do
      record
    else
      changed =
        Artifact.update(root(db), "#{record["id"]}/item", fn
          nil -> nil
          data -> data |> JSON.decode!() |> Vault.Items.reseal(call, db) |> JSON.encode!()
        end)

      changed && JSON.decode!(changed)
    end
  end

  @doc "Changes an item's record in one step: `change` is given it as it is, and gives what it's to be."
  def change!(db, item, change) do
    changed =
      Artifact.update(root(db), "#{item["id"]}/item", fn
        nil -> nil
        data -> data |> JSON.decode!() |> change.() |> Map.put("changed", now()) |> JSON.encode!()
      end)

    if changed, do: JSON.decode!(changed), else: raise(Call.Refused, "There's no item named #{item["name"]} in the Vault.")
  end

  @doc "The item named `name`, any case: the first whose record is there."
  def find(call, db, name) do
    ids = transaction(call, db, &for(%{"id" => id} <- query(&1, "select id from artifacts where name = ? collate nocase", [name]), do: id))
    Enum.find_value(ids, &record(call, db, &1))
  end

  def find!(call, db, name), do: find(call, db, name) || raise(Call.Refused, "There's no item named #{name} in the Vault.")

  @doc "Every item that's there."
  def everything(call, db) do
    ids = transaction(call, db, &for(%{"id" => id} <- query(&1, "select id from artifacts"), do: id))
    for {:ok, data, _tag} <- Artifact.read_all(root(db), Enum.map(ids, &"#{&1}/item")), sealed = sealed(call, db, JSON.decode!(data)), do: sealed
  end

  @doc "Whether a name is another item's than `id`'s."
  def taken?(call, db, name, id \\ nil), do: transaction(call, db, &(taken(&1, db, name, id) != []))

  defp taken(d, db, name, id) do
    for %{"id" => other} <- query(d, "select id from artifacts where name = ? collate nocase", [name]),
        other != id,
        Artifact.read(root(db), "#{other}/item") != :absent,
        do: other
  end

  @doc """
  A new item, made once its name is free: `record` is all of it but its name and when it changed, and its id where
  what's sealed for it was sealed before it's made (a sign-in's tokens), or else a new one.
  """
  def create(call, db, name, record) do
    if String.trim(name) == "", do: raise(Call.Refused, "An item has a name.")
    id = record["id"] || random(9)

    transaction(call, db, fn d ->
      if taken(d, db, name, nil) != [], do: raise(Call.Refused, "There's an item named #{name} already.")
      query(d, "insert into artifacts (id, name) values (?, ?)", [id, name])
    end)

    item = Map.merge(record, %{"id" => id, "name" => name, "changed" => now()})
    :ok = Artifact.write(root(db), "#{id}/item", JSON.encode!(item))
    item
  end

  @doc "Renames an item, once the name is free."
  def rename(call, db, item, to) do
    if String.trim(to) == "", do: raise(Call.Refused, "An item has a name.")

    transaction(call, db, fn d ->
      if taken(d, db, to, item["id"]) != [], do: raise(Call.Refused, "There's an item named #{to} already.")
      query(d, "update artifacts set name = ? where id = ?", [to, item["id"]])
    end)

    change!(db, item, &Map.put(&1, "name", to))
  end

  @doc "What items are called, by their artifacts, deleted ones too, from the database, which keeps each name."
  def names(call, db) do
    for %{"id" => id, "name" => name} <- transaction(call, db, &query(&1, "select id, name from artifacts")), do: {artifact(db, id), name}
  end

  @doc "A short-lived link to one blob of an item's, as what's handed on takes it: JSON's keys."
  def link(db, blob, mode), do: %{root(db) | codec: nil} |> Artifact.link(blob, mode) |> JSON.encode!() |> JSON.decode!()

  @doc """
  Tells their person, on their devices and in their inbox, and opens the Vault where `section` says (`accounts#request=4`)
  when it's tapped (or another app's section when `extra` names `"app"`, such as `soft-delete`). Only a user's own
  Vault has someone to tell: a group's or the network's has owners, whom this doesn't know.
  """
  def notify(call, title, text, section, extra \\ %{}) do
    if String.starts_with?(call.subject, "users/") do
      body = Map.merge(%{"title" => String.slice(title, 0, 120), "text" => text, "section" => section}, extra)
      Call.app(call, "notifications").send(call, body)
    end
  end

  def random(bytes), do: Base.url_encode64(:crypto.strong_rand_bytes(bytes), padding: false)
  def now, do: System.os_time(:second)

  @doc false
  # Runs what handles secrets, so that nothing it raises says one: only what this app raised in its own words
  # is passed on, and anything else is said as what was being done. A call that another server ran ends as it does.
  def quietly(what, fun) do
    fun.()
  rescue
    error in [RuntimeError, Call.Refused, Vault.Secrets.Unproven] -> reraise error, __STACKTRACE__
    error -> raise "#{what} didn't work (#{inspect(error.__struct__)})."
  end
end
