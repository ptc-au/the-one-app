defmodule Encryption do
  @moduledoc """
  Encryption: a kind of artifact whose blobs are encrypted before they're stored, so that whoever runs the bucket
  can't read them, and nor can a server its owner didn't choose.

  An encrypted artifact's key is its owner's to give. Their key is made on the network's sign-in page, the first
  time their passkey unlocks it, and kept only encrypted to their passkeys and the devices they let in, in an
  artifact this app makes for them, so no server ever holds it. A server opens an artifact once its owner's passkey
  handed it the artifact's keys there, or a device of theirs that holds their key did by itself when a server asked it
  (`from_device/2`), encrypted to the server's own key, in the artifact's blob `keys/chosen` (`store`), or another of
  the network's servers that holds them handed them on (`hand_over/2`). A server that holds
  none passes a call on to one that does, and reads nothing.

  What a device does is the client's (`apps/encryption/client/native/src/lib.rs`), and what each thing is encrypted with is
  `apps/encryption/client/native/src/cipher.rs`, which a server runs too (`Cipher`).
  """
  @behaviour OneCore.App
  alias Encryption.Keys
  alias OneCore.{Artifact, Call, Server, Servers, User}
  require Logger
  alias OpenTelemetry.Tracer

  # Every device's key is kept with it, and the Vault and notifications use it.
  @impl true
  def icon, do: "icon.svg"

  # It reads which apps run inside a call as `call.loaded` names them.
  @impl true
  def requires,
    do: %{
      "core" => ">= 0.38.0",
      "database" => "to keep when it last checked who holds your keys",
      "sign-in" => "to tell a device that can hold your key, an app's, from a browser or an assistant, which can't"
    }

  # Whether each server that should hold what's encrypted for someone does, said in its telemetry (`check`).
  @impl true
  def jobs, do: [%{tool: "check", every: 600}]

  # Nothing looks into it as it runs (`server-debug`): what it's given and keeps are keys, and what they decrypt.
  @impl true
  def sensitive, do: true

  # Whether a device of the app holds your key is a group on its page in Settings.
  @impl true
  def settings, do: [%{in: "device", component: "device", kinds: ["app"]}]

  @impl true
  def hooks, do: ["renamed", "started"]

  # A server publishes its X-Wing key as it starts, so what's encrypted to it is encrypted with X-Wing (`x_wings/1`).
  @impl true
  def hook("started", _about, %Call{server: server}) do
    publish(server)
    nil
  end

  @impl true
  # Someone renamed keeps the key they had, sealed by the name it was made under (`keyed/1`), and what's encrypted for
  # them is listed by its new name. Asked for the network or a group, its key is wrapped for them by their new name.
  def hook("renamed", %{"who" => old, "to" => new}, %Call{subject: new}) do
    key = key_of(new)
    if Artifact.read(key, "check") != :absent and Artifact.read(key, "name") == :absent, do: Artifact.write(key, "name", old)

    for name <- Artifact.list(index(new)), String.starts_with?(name, old <> "/") do
      Artifact.write(index(new), new <> String.replace_prefix(name, old, ""), "")
      Artifact.remove(index(new), name)
    end

    nil
  end

  def hook("renamed", %{"who" => old, "to" => new}, %Call{subject: scope}) do
    with {:ok, wrapped, _tag} <- Artifact.read(key_of(scope), "owners/" <> old) do
      Artifact.write(key_of(scope), "owners/" <> new, wrapped)
      Artifact.remove(key_of(scope), "owners/" <> old)
    end

    nil
  end

  @doc """
  The name `owner`'s key was made under, which what's sealed with it names (`client/native/src/cipher.rs`), and what an
  artifact's keys are made from: their name now, unless they were renamed after it was made.
  """
  def keyed(owner) do
    case Artifact.read(key_of(owner), "name") do
      {:ok, name, _tag} -> name
      :absent -> owner
    end
  end

  @doc "An artifact's name as its keys were made from it: under the name its owner's key was made under (`keyed/1`)."
  def keyed_name(name) do
    owner = User.owner(name)
    keyed = keyed(owner)
    if keyed == owner, do: name, else: keyed <> String.replace_prefix(name, owner, "")
  end

  # An artifact's name now, from the name its keys were made from (`keyed_name/1`), which a device says: under `owner`,
  # whose key may have been made under another name.
  defp named(owner, keyed) do
    was = keyed(owner)
    if String.starts_with?(keyed, was <> "/"), do: owner <> String.replace_prefix(keyed, was, ""), else: keyed
  end

  defp key_of(owner), do: %Artifact{prefix: "#{owner}/made/encryption/key/"}


  @doc """
  `artifact`, encrypted: its blobs are encrypted as they're written and opened as they're read, by everything that
  uses what this gives. Only a server the artifact's owner chose gives it. Any other has a server that was chosen and
  acts for whose it is run the call instead, which ends here with that server's answer, and raises if none is up,
  saying which servers should hold its keys and don't (`access/1`).
  """
  def encrypted(%Call{} = call, %Artifact{codec: nil} = artifact) do
    name = Artifact.name(artifact)
    keys = Call.process(call, Keys, name, {%{artifact | reached: nil}, call.server})

    case GenServer.call(keys, :keys) do
      {:ok, codec} ->
        # Which artifacts a server opens for nobody's call, by the call's span, as the edge would refuse once servers
        # hold no keys of their own: what a grant should cover first.
        if (Call.client(call) || %{})["signed"] == nil, do: Tracer.set_attribute("one.encryption.unsigned", name)
        %{artifact | codec: codec}

      :none ->
        should = should()
        held = servers(artifact)
        # Only a server that both holds its keys and acts for whose it is runs the call. With none but this one, it
        # isn't passed on: one passed here already would come back as a loop, and say no server answered.
        others = Enum.filter(held, &(&1 in should)) -- [call.server]
        if others != [], do: :no_response = Call.forward(call, others)

        # None that acts for its owner holds them: the edge hands them for this call, from what a server left there,
        # or else a device of theirs that holds their key hands them over, if one's up.
        keyed = keyed_name(name)

        with :none <- Encryption.Edge.keys(call, artifact, keyed),
             :none <- if(from_device(call, User.owner(name)), do: GenServer.call(keys, :keys), else: :none) do
          waiting(call, should, held)
          # Nothing failed: it can't run until a passkey or a device hands the key over, so it isn't an error.
          {said, own?} = unopened(call, name, should, held)
          raise Call.Refused, message: said, code: :failed_precondition, reason: if(own?, do: "KEY_NOT_SET_UP", else: "NO_SERVER_OPENS_KEY")
        else
          {:edge, keys, epoch} -> %{artifact | codec: Encryption.Codec.of(keys, epoch, name, keyed)}
          {:ok, codec} -> %{artifact | codec: codec}
        end
    end
  end

  @doc false
  # Has a device of `owner`'s that holds their key and whose app is up hand the keys of what's encrypted for them to
  # the servers that act for them and are waiting (`encryption_servers` on the device, `client/native/src/device.rs`),
  # as their passkey does on the sign-in page: one device at a time, until one has. Whether one did. A device does it
  # only for a call its person signed (`client::signed`), and by itself every 10 minutes. This server publishes its
  # X-Wing key first if it hasn't, as one is handed nothing otherwise. Only a person's devices hold a key, so a group's
  # or the network's waits for an owner's passkey.
  def from_device(%Call{} = call, "users/" <> _ = owner) do
    up = Server.devices()
    holders = for "devices/" <> device <- Artifact.list(key_of(owner)), device in up, do: device
    signed = (Call.client(call) || %{})["signed"]

    if holders != [] and signed != nil do
      publish(call.server)
      Enum.any?(holders, &match?({:ok, %{"artifacts" => [_ | _]}}, OneCore.Devices.ask(&1, "encryption", "servers", %{}, signed)))
    else
      false
    end
  end

  def from_device(_call, _owner), do: false

  # A job of someone's own that no server that acts for them can open the key for waits until their passkey hands it
  # over, and they're told to use it (`tell/3`). Whoever is there to read a call's answer needs no notification.
  defp waiting(%Call{subject: "users/" <> _} = call, should, held) do
    if Call.client(call) == nil and Enum.all?(held, &(&1 not in should)), do: tell(call, call.subject, should)
  end

  defp waiting(_call, _should, _held), do: nil

  # Whoever's key servers wait for is told once while each waits, and again if it waits again after the key was handed
  # over (`store`), by a notification that opens Sign In & Security, where their passkey hands it over: a person of
  # their own, and the network's owners, as the edge keeps them, of the
  # network's.
  defp tell(call, owner, waiting) do
    key = key_of(owner)
    told = with {:ok, told, _tag} <- Artifact.read(key, "told"), do: JSON.decode!(told), else: (:absent -> [])
    new = waiting -- told

    if new != [] do
      names = Enum.map_join(new, ", ", &(Servers.name(&1) || String.slice(&1, 0, 8)))
      are = if length(new) == 1, do: "is", else: "are"
      {whose, to} = if owner == "network", do: {"the network's", owners()}, else: {"your", [owner]}
      text = "Open Sign In & Security and use your passkey."

      for to <- to,
          do: Call.tool(call, "notifications", "send", %{"title" => "#{names} #{are} waiting for #{whose} key", "text" => text, "to" => to, "app" => "sign-in", "section" => "passkeys"})
    end

    # Kept as it changes, in one step: every server of a network checks at the same 10 minutes.
    Artifact.update(key, "told", fn _was -> JSON.encode!(waiting) end)
  end

  defp owners do
    address = Application.get_env(:one_core, :address)

    with true <- is_binary(address),
         %{status: 200, body: %{"owners" => owners}} <-
           OneCore.Edge.ask!([method: :post, url: address <> "/sign-in/ask", body: JSON.encode!(%{ask: "owners"})], "/sign-in/ask"),
         do: owners,
         else: (_ -> [])
  end

  # Why nothing opens an encrypted artifact for a call: which servers that act for whose it is lack its keys, and which
  # hold them but don't act for them, so can't run the call. Where no server has someone's own key, their passkey is what
  # hands it over, so what they read (the first paragraph, which `kind` in the UI library knows by its reason,
  # `KEY_NOT_SET_UP`) says to set it up, and what follows is for an agent: what it is and where it's done. Gives it and
  # whether it's their own key that's not set up.
  defp unopened(call, name, should, held) do
    owner = User.owner(name)
    open = Enum.filter(held, &(&1 in should))

    said =
      cond do
        held == [] -> "#{name} is encrypted, and no server holds #{whose(owner)} key for it yet."
        open == [] -> "#{name} is encrypted, and no server that acts for #{whom(owner)} holds #{whose(owner)} key for it."
        true -> "#{name} is encrypted, and no server that may open it is up: #{named(open)}."
      end

    said = Enum.join([said | gaps(owner, should -- held, held -- should)], " ")

    if owner == call.actor and open == [],
      do: {"Your key isn't set up on a server yet.\n\n#{said} A device of yours that holds your key hands it to the servers by itself while its app is open, and so does your passkey, on the network's sign-in page: sign-in_unlock_with_passkey gives the link to open.", true},
      else: {said, false}
  end

  # What's missing of an owner's servers holding an artifact's keys, as a person reads it, a sentence each: `missing`
  # act for them and wait for the keys, and `extra` hold them and don't act for them.
  defp gaps(owner, missing, extra) do
    Enum.map(missing, &"#{named([&1])} is waiting for #{whose(owner)} key.") ++
      Enum.map(extra, &"#{named([&1])} holds #{whose(owner)} key and no longer acts for #{whom(owner)}.")
  end

  defp named(servers), do: servers |> Enum.map(&(Servers.name(&1) || String.slice(&1, 0, 8))) |> Enum.join(", ")
  defp whom("network"), do: "the network"
  defp whom(owner), do: owner |> String.split("/") |> List.last()
  defp whose(owner), do: whom(owner) <> "'s"

  @doc """
  The keys of the servers that should hold an encrypted artifact's keys: the network's own (`OneCore.Apps.servers/0`).
  They're who run its calls, so one that lacks them can't, and one that holds them and isn't one has access it
  doesn't need.
  """
  def should, do: OneCore.Apps.servers()

  @doc """
  Who should hold an encrypted artifact's keys: the servers that should (`should/0`), and the network's edge, which
  hands them to a server for a call of its owner's (`Encryption.Edge`).
  """
  def holders, do: should() ++ Encryption.Edge.holders()

  @doc """
  How each artifact encrypted for `owner` stands: its epoch, the servers that hold its keys, those that should and don't
  (`missing`, only those that published an X-Wing key: the others can't be handed any yet), and those that hold them and shouldn't (`extra`), each with what its machine is called, and each of
  those as a person reads it (`problems`). An artifact is known once a server that should hold its keys ran a call of it (`Encryption.Keys`),
  and `named` are more, as the apps that keep them name them before then (`encrypted/1`).
  """
  def access(owner, named \\ []), do: standings(owner, Artifact.list(index(owner)) ++ named)

  # Each artifact's blobs are read at once, and every artifact at once: a bucket that's far away, as R2 is from a
  # server in Australia, takes a round trip for each (2 s for one artifact, read one by one, on 23 Nov).
  defp standings(owner, names) do
    Enum.uniq(names)
    |> Task.async_stream(&standing(owner, &1), max_concurrency: 16, timeout: :infinity)
    |> Enum.map(fn {:ok, standing} -> standing end)
  end

  defp standing(owner, name) do
    artifact = %Artifact{prefix: name <> "/"}
    %{epoch: epoch, servers: held} = held(artifact)
    should = holders()
    x_wings = x_wings(Enum.uniq(should ++ held))
    # One that hasn't published its X-Wing key yet can't be handed any (`x_wings/1`), so it isn't waiting for one
    # anyone can give: it's when it publishes, as it starts.
    {missing, extra} = {for(server <- should -- held, x_wings[server], do: server), held -- should}

    %{
      artifact: keyed_name(name),
      epoch: epoch,
      servers: names(held, x_wings),
      missing: names(missing, x_wings),
      extra: names(extra, x_wings),
      problems: gaps(owner, missing, extra)
    }
  end

  # Each server with what its machine is called and the X-Wing key it published (`x_wings/1`), `nil` before it has.
  defp names(servers), do: names(servers, x_wings(servers))

  defp names(servers, x_wings) do
    for server <- servers, do: %{key: server, name: Servers.name(server) || if(server in Encryption.Edge.holders(), do: "The network's edge"), x_wing: x_wings[server]}
  end

  # Where each of the network's servers publishes its X-Wing key, signed by its own, by its key: what's encrypted to a
  # server is encrypted to that (`Cipher.seal/4`), which it derives from its own key, and one that hasn't published one
  # yet is encrypted to by nothing new.
  defp published, do: %Artifact{prefix: "network/made/encryption/x-wing/"}

  @doc "The X-Wing key each of `servers` published, by its key: one that hasn't isn't there."
  def x_wings(servers) do
    for {server, {:ok, x_wing, _tag}} <- Enum.zip(servers, Artifact.read_all(published(), servers)), into: %{}, do: {server, x_wing}
  end

  @doc false
  # Publishes this server's X-Wing key, where it isn't yet: as it starts, and when a server that hands keys over finds
  # it hasn't (`check`).
  def publish(%Call{server: server}), do: publish(server)

  def publish(server) when is_binary(server) do
    {:ok, own} = Cipher.key(Server.key_file())
    {:ok, x_wing} = Cipher.x_wing(own)
    published(server, x_wing)
  end

  @doc false
  # Publishes `x_wing` as the X-Wing key of the machine `server`, where it isn't yet: what a device checks it's signed by.
  def published(server, x_wing) do
    with {:ok, ^x_wing, _tag} <- Artifact.read(published(), server), do: :ok, else: (_ -> Artifact.write(published(), server, x_wing))
  end

  @doc "Where the artifacts encrypted for `owner` are listed: an empty blob each, named by the artifact."
  def index(owner), do: %Artifact{prefix: "#{owner}/made/encryption/encrypted/"}

  @doc """
  Lists an artifact with what's encrypted for its owner (`access/1`), where `server` should hold its keys, as one that
  acts for its owner and so writes their blobs, whether or not it holds them yet; once, as it's first used or looked at.
  """
  def known(name, server) do
    index = index(User.owner(name))

    if server in should() and Artifact.read(index, name) == :absent,
      do: Artifact.write(index, name, "")
  end

  @doc """
  Which servers open an artifact, as its owner last chose them on the sign-in page (`store`), with the tag it was
  read with, or `:absent` before any choice: the epoch it was chosen at, each server's `slot` (the artifact's keys
  encrypted to that server, in base64), and the owner's `signature` of which, with the public key that made it
  (`signer`). It's one blob, `keys/chosen`, so a choice is replaced whole or not at all: an older one that stalled
  can't take off a server a newer one kept.
  """
  def chosen(%Artifact{} = artifact) do
    with {:ok, json, tag} <- Artifact.read(%{artifact | codec: nil}, "keys/chosen"), do: {JSON.decode!(json), tag}
  end

  # What's chosen of an artifact, as a device and `access/1` read it.
  # `x25519` are the servers whose slot is encrypted with X25519, as before X-Wing, which `hand_over/2` replaces.
  defp held(artifact) do
    case chosen(artifact) do
      {chosen, _tag} ->
        x25519 = for {server, slot} <- chosen["slots"], not Cipher.x_wing?(Base.decode64!(slot)), do: server
        %{epoch: chosen["epoch"], servers: Enum.sort(Map.keys(chosen["slots"])), signed: Map.take(chosen, ["signature", "signer"]), x25519: Enum.sort(x25519)}

      :absent ->
        %{epoch: 0, servers: [], signed: %{}, x25519: []}
    end
  end

  @doc "The keys of the servers that hold an artifact's keys."
  def servers(%Artifact{} = artifact), do: held(artifact).servers

  @doc """
  What a device needs of an artifact to encrypt for it, for an app's read-only tool to answer: the artifact's
  name, its `epoch`, the `servers` that open it, by their keys, and the ones that `may` be chosen, which are those
  that act for whose it is (`should/1`),
  each with what its machine is called.
  """
  def unlocked_on(%Call{} = call, %Artifact{} = artifact) do
    # Known from the first look, so the passkey that first makes its owner's key hands its keys too, before any call of
    # it. Its blobs are read at once, as `access/1`'s are.
    # Its owner's signature of which servers open it at its epoch, and the public key that signed it, are as the device
    # that chose them gave them: a device checks it before it encrypts to them (`device.rs`). A server can't make one.
    known = Task.async(fn -> known(Artifact.name(artifact), call.server) end)
    %{epoch: epoch, servers: servers, signed: signed} = held(artifact)
    Task.await(known, :infinity)

    Map.merge(%{artifact: keyed_name(Artifact.name(artifact)), epoch: epoch, servers: servers, may: names(holders())}, signed)
  end

  # Makes the servers that open an artifact the ones its owner's passkey handed keys on the sign-in page (`store`):
  # `given` is the artifact's keys encrypted to each, with its owner's signature of which. Each one taken off loses its
  # keys. Only whoever the artifact belongs to chooses: the call is theirs, and by them.
  defp choose(%Call{} = call, given) do
    with %{"artifact" => keyed, "epoch" => epoch, "was" => was, "slots" => %{} = slots} = given when is_binary(keyed) <- given,
         name = named(call.subject, keyed),
         %{"signature" => signature, "signer" => signer} when is_binary(signature) and is_binary(signer) <- given,
         true <- is_integer(was) and epoch in [was, was + 1],
         true <- Enum.all?(slots, fn {server, slot} -> server =~ ~r/^[0-9a-f]{64}$/ and is_binary(slot) and Base.decode64(slot) != :error end) do
      artifact = %Artifact{prefix: name <> "/"}
      owner!(call, name)
      had = keep(artifact, given)
      GenServer.call(Call.process(call, Keys, name, {artifact, call.server}), :look)
      look(call, name, Enum.uniq(had ++ Map.keys(slots)))
      %{artifact: name, servers: Map.keys(slots)}
    else
      _ -> raise Call.Refused, "That isn't an artifact's keys as the sign-in page encrypts them with your passkey."
    end
  end

  @doc false
  # Keeps a choice of the servers that open `artifact` (`choose/2`), over the one it was chosen from, and gives the
  # servers that one had. Of two devices that chose from one epoch at once, one keeps theirs, and the other is told.
  # Checked in every interleaving the bucket could take its calls in, `checks/keys.exs`.
  def keep(artifact, %{"epoch" => epoch, "was" => was, "slots" => slots, "signature" => signature, "signer" => signer}) do
    raw = %{artifact | codec: nil}
    choice = JSON.encode!(%{epoch: epoch, slots: slots, signature: signature, signer: signer})

    {kept, had} =
      case chosen(artifact) do
        {%{"epoch" => ^was, "slots" => had}, tag} -> {Artifact.replace(raw, "keys/chosen", choice, tag), Map.keys(had)}
        :absent when was == 0 -> {Artifact.write(raw, "keys/chosen", choice), []}
        _changed -> {:changed, []}
      end

    if kept != :ok,
      do: raise(Call.Refused, "Which servers open #{Artifact.name(artifact)} was changed from another device just now. Look, and do this again.")

    had
  end

  # Has each of `servers` look at what it's handed of an artifact now, so one that was taken off lets go of its
  # keys at once, and one that was handed a new epoch's writes with them, all asked at once (`OneCore.Asks.each/3`),
  # and not waited for: the keys are kept already, and one that isn't up, as a laptop asleep, or doesn't answer in
  # time looks when it starts or once it gets to it (`Encryption.Keys`), so the sign-in page says they're handed over
  # without waiting up to 8 s for it.
  defp look(%Call{} = call, name, servers) do
    {at, app} = OneCore.Apps.found(call.subject, call.app_artifact)
    meta = %{actor: nil, subject: User.owner(name), forwarded: true}
    ask = %{for: at, app: app, function: "looked", arguments: [name], _meta: meta}
    trace = OpenTelemetry.Ctx.get_current()

    Task.Supervisor.start_child(OneCore.Asks, fn ->
      OpenTelemetry.Ctx.attach(trace)
      OneCore.Asks.each(servers -- [call.server], &Server.request(&1, "apps/call", ask))
    end)
  end

  @doc """
  Has each of the network's servers that should hold an artifact's keys hold them, and none other: being on the
  network's list is being one of its servers (`OneCore.Servers.joined?/2`), so a server that holds them hands them
  to one newly listed, and takes them from one taken off. Done by this server where it holds them, or else by the first
  of those that do and are the network's that answers (`handing/2`). Then each of them looks (`look/3`).
  """
  def hand_over(%Call{} = call, name) do
    artifact = %Artifact{prefix: name <> "/"}
    should = holders()
    %{servers: held, x25519: x25519} = held(artifact)

    cond do
      Enum.sort(should) == held and x25519 == [] ->
        :ok

      call.server in held ->
        x_wings = x_wings(should)
        handed = handed(artifact, call.server, should, &resealed(keyed_name(name), call.server, x_wings, &1, &2, &3))
        if handed == :handed, do: look(call, name, Enum.uniq(held ++ should))
        handed

      true ->
        {at, app} = OneCore.Apps.found(call.subject, call.app_artifact)
        ask = %{for: at, app: app, function: "handing", arguments: [name], _meta: %{actor: nil, subject: User.owner(name), forwarded: true}}
        Enum.find_value(Enum.filter(held, &(&1 in should)), :ok, &match?({:ok, _}, Server.request(&1, "apps/call", ask)))
    end
  end

  @doc false
  # What a server that holds none of an artifact's keys asks of one that does (`hand_over/2`).
  def handing(%Call{} = call, name), do: hand_over(call, name)

  @doc false
  # Hands the keys `server` holds of `artifact` to each of `should` that `reseal` gives them to, and takes them from
  # each that holds them and isn't one of `should`, at the same epoch, in one change of `keys/chosen`: `:handed`, `:ok`
  # where there was nothing to change or `server` holds none, or `:changed` where another changed it first, which the
  # next look does again from. `reseal` gets what `server`'s slot holds, a server of `should` and the slot it has, if
  # it has one, and gives that server's new slot, or `nil` to leave it as it is (`resealed/6`). Checked in every
  # interleaving the bucket could take its calls in, `checks/keys.exs`.
  def handed(artifact, server, should, reseal) do
    with {%{"epoch" => epoch, "slots" => %{^server => mine} = slots}, tag} <- chosen(artifact),
         true <- server in should,
         kept = Map.take(slots, should),
         given = for(to <- should, sealed = reseal.(Base.decode64!(mine), to, slots[to] && Base.decode64!(slots[to])), sealed != nil, into: %{}, do: {to, Base.encode64(sealed)}),
         true <- given != %{} or map_size(kept) < map_size(slots) do
      case Artifact.replace(%{artifact | codec: nil}, "keys/chosen", JSON.encode!(%{epoch: epoch, slots: Map.merge(kept, given)}), tag) do
        :ok -> :handed
        _changed -> :changed
      end
    else
      _ -> :ok
    end
  end

  # What this server's slot of an artifact's keys holds, encrypted to `to` with the X-Wing key it published, where it
  # holds none or holds them encrypted with X25519, as before X-Wing, which this replaces. Nothing new is encrypted to
  # one that hasn't published an X-Wing key: it's on an older build, and is handed the keys once it publishes one.
  defp resealed(keyed, server, x_wings, mine, to, had) do
    x_wing = x_wings[to]

    if x_wing && (had == nil or not Cipher.x_wing?(had)) do
      {:ok, own} = Cipher.key(Server.key_file())
      {:ok, sealed} = Cipher.reseal(own, "one/encryption/1/keys\n#{keyed}\n#{server}", mine, to, x_wing, "one/encryption/1/keys\n#{keyed}\n#{to}")
      sealed
    end
  end

  # Has each of the network's servers that hasn't published its X-Wing key publish it, all asked at once and waited
  # for, so the keys handed over next are encrypted to it with X-Wing: one that was up as this build came starts no more.
  defp unpublished(%Call{} = call) do
    should = should()
    x_wings = x_wings(should)

    case for(server <- should, not Map.has_key?(x_wings, server), do: server) do
      [] ->
        :ok

      missing ->
        if call.server in missing, do: publish(call.server)
        {at, app} = OneCore.Apps.found(call.subject, call.app_artifact)
        ask = %{for: at, app: app, function: "publish", arguments: [], _meta: %{actor: nil, subject: call.subject, forwarded: true}}
        OneCore.Asks.each(missing -- [call.server], &Server.request(&1, "apps/call", ask))
    end
  end

  @doc false
  # What another server asks of this one once the servers that open an artifact were chosen again.
  def looked(%Call{} = call, name) do
    GenServer.call(Call.process(call, Keys, name, {%Artifact{prefix: name <> "/"}, call.server}), :look)
  end

  @doc """
  What a person typed on their device, which encrypted it for the servers that open what it's kept in: `given` is
  what the device filled in for an input whose format is `secret`. Raises if it wasn't encrypted for this server.
  """
  def secret(%Call{server: server}, given) do
    with {:ok, %{^server => sealed}} <- JSON.decode(given),
         {:ok, sealed} <- Base.decode64(sealed),
         {:ok, own} <- Cipher.key(Server.key_file()),
         {:ok, secret} <- Cipher.open(own, "one/encryption/1/secret\n#{server}", sealed) do
      secret
    else
      _ ->
        raise Call.Refused, "That wasn't encrypted on a device for this server, so it isn't kept.\n\nA secret is typed on a device of yours, or given there to `one`'s own tool, never in code mode. An assistant in code mode or anywhere else asks its person for it with `vault_request`, which has them type it on their device."
    end
  end

  # What's encrypted for someone is theirs alone to hand keys for: a user's by that user, and a group's or the
  # network's by an owner of it. No relation tuple lets anyone else, the network's owner included.
  defp owner!(%Call{subject: subject, actor: actor} = call, artifact) do
    cond do
      User.owner(artifact) != subject ->
        raise Call.Refused, "#{artifact} isn't #{subject}'s"

      String.starts_with?(subject, "users/") and actor != subject ->
        raise Call.Refused, "What's encrypted for #{subject} is theirs alone to hand the keys of."

      String.starts_with?(subject, "users/") ->
        :ok

      true ->
        with {:refuse, why} <-
               OneCore.Hooks.validate(
                 "reach",
                 %{"who" => actor, "relation" => "owner", "artifact" => subject},
                 {actor, subject}
               ),
             do: raise(Call.Refused, why)
    end

    call
  end

  @impl true
  def tools do
    device = %{type: "string", format: "device", description: "The device's key. This device's, if left out"}

    named = %{
      type: "object",
      properties: %{device: %{type: "string", description: "The device's key"}, name: %{type: "string"}},
      required: ["device", "name"]
    }

    x_wing = %{type: ["string", "null"], description: "The X-Wing key it published, signed by its own, which what's encrypted to it is encrypted to"}

    server = %{
      type: "object",
      properties: %{key: %{type: "string"}, name: %{type: ["string", "null"], description: "What its machine is called"}, x_wing: x_wing},
      required: ["key", "name", "x_wing"]
    }

    asker = put_in(named, [:properties, :x_wing], x_wing)

    access = %{
      type: "array",
      description: """
      Each artifact encrypted for you, and which servers hold your key for it: every server that acts for you
      should, as it runs what uses it, and none other. One that lacks it is waiting for it, and its calls of that
      artifact fail until it has it.
      """,
      items: %{
        type: "object",
        properties: %{
          artifact: %{type: "string"},
          servers: %{type: "array", items: server, description: "The servers that hold it"},
          missing: %{type: "array", items: server, description: "Servers that act for you and are waiting for it, which published an X-Wing key to be handed it by"},
          extra: %{type: "array", items: server, description: "Servers that hold it and don't act for you"},
          problems: %{type: "array", items: %{type: "string"}, description: "Each of those, as a person reads it"}
        },
        required: ["artifact", "servers", "missing", "extra", "problems"]
      }
    }

    [
      %{
        name: "key",
        read_only: true,
        no_store: true,
        description: "Says which of your devices are trusted, which want to be, what this device holds of your key, and which servers hold the keys of what's encrypted for you, and which should",
        inputs: %{type: "object", properties: %{device: device}},
        outputs: %{
          type: "object",
          properties: %{
            owner: %{type: "string", description: "Whose key"},
            device: %{type: ["string", "null"], description: "The device asked about: none for a browser or an assistant, which can't hold a key"},
            check: %{type: ["string", "null"], description: "What tells the key from another, once there's one"},
            slot: %{
              type: ["string", "null"],
              description: "The key, encrypted to the device asked about, if it holds it"
            },
            devices: %{type: "array", items: named, description: "The devices that hold it"},
            asking: %{type: "array", items: asker, description: "The devices asking to"},
            wrapped: %{
              type: ["string", "null"],
              description: "A group's or the network's key, encrypted to your own, which your passkey opens on the sign-in page"
            },
            access: access
          },
          required: ["owner", "device", "check", "slot", "devices", "asking", "wrapped", "access"]
        }
      },
      %{
        name: "check",
        description: """
        Says in the network's telemetry how what's encrypted for you stands, as the clock does every 10 minutes: a
        record `one.encryption.access` for each artifact, `incomplete` while a server that acts for you is waiting for
        your key, or one that doesn't holds it, and `one.encryption.wraps`, how many of what's handed over is encrypted
        with X-Wing and how many with X25519, as before it. Servers holding keys encrypted with X25519 are handed them
        again with X-Wing. For the network, it's every person's too, and their servers are handed their keys by
        one that holds them; its owners are notified once when a server starts waiting for the network's, and a
        person once when no server that acts for them holds theirs. Answers as `key`'s `access`.
        """,
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            access: access,
            wraps: %{
              type: "object",
              description: "How many of your key's copies and the keys handed to servers are encrypted with X-Wing, and how many with X25519, as before it",
              properties: %{x_wing: %{type: "integer"}, x25519: %{type: "integer"}},
              required: ["x_wing", "x25519"]
            }
          },
          required: ["access", "wraps"]
        }
      },
      %{
        name: "store",
        description: """
        Stores what the network's sign-in page encrypted with your passkey, which nothing else can make: your new key's
        check, as it's first made (`check`), your key for a
        device of yours (`device`), the keys of what's encrypted for you for the servers that act for you
        (`artifacts`), or a group's or the network's key encrypted to your own (`wrapped`). Only the sign-in page calls it.
        """,
        inputs: %{
          type: "object",
          properties: %{
            check: %{type: "string", description: "What tells your key from another, as it's first made"},
            device: %{
              type: "object",
              properties: %{key: %{type: "string"}, name: %{type: "string"}, check: %{type: "string"}, slot: %{type: "string"}},
              required: ["key", "name", "check", "slot"]
            },
            wrapped: %{
              type: "object",
              properties: %{check: %{type: "string"}, slot: %{type: "string"}},
              required: ["check", "slot"]
            },
            artifacts: %{type: "array", items: %{type: "object"}}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            device: %{type: ["string", "null"]},
            wrapped: %{type: "boolean"},
            artifacts: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{artifact: %{type: "string"}, servers: %{type: "array", items: %{type: "string"}}},
                required: ["artifact", "servers"]
              }
            }
          },
          required: ["device", "wrapped", "artifacts"]
        }
      },
      %{
        name: "hand_over",
        description: """
        Lets a device of yours hold your key, from a device that holds it: the one whose QR code your person scanned
        to let it in, or to unlock their Vault there, by its key as the code says it. Whoever holds that device has your
        key from then on, so only for a device your person named as theirs and in front of them
        """,
        inputs: %{
          type: "object",
          properties: %{
            device: %{type: "string", description: "The device's key, as its QR code says it"},
            name: %{type: "string", description: "What it's called"},
            x_wing: %{type: "string", description: "The X-Wing key it published, signed by its own, as `sign-in_scanned` says it"},
            keys: %{type: "string", format: "device-key", description: "Your key, encrypted to that device, which this device fills in"}
          },
          required: ["device", "name"]
        },
        outputs: %{type: "object", properties: %{device: %{type: "string"}}, required: ["device"]}
      },
      %{
        name: "ask",
        description: "Asks for your key: Unlock with Passkey, on the sign-in page, then lets this device hold it",
        inputs: %{
          type: "object",
          properties: %{
            device: device,
            name: %{type: "string", format: "device-name", description: "What to call it"}
          }
        },
        outputs: %{type: "object", properties: %{device: %{type: "string"}}, required: ["device"]}
      },
      %{
        name: "revoke",
        description: "Takes a device's copy of your key away, or its asking for one",
        inputs: %{type: "object", properties: %{device: device}, required: ["device"]},
        outputs: %{type: "object", properties: %{device: %{type: "string"}}, required: ["device"]}
      }
    ]
  end

  @impl true
  # The artifacts the apps that encrypt for whose a call is keep encrypted, as each names them (`encryption.artifacts`):
  # so the passkey that first makes a group's key hands their keys over too, before anyone has used them.
  defp encrypted(call) do
    {:ok, parts, _failed} = OneCore.Hooks.collect("encryption.artifacts", %{}, {call.actor, call.subject})
    for {_app, names} <- parts, name <- List.wrap(names), is_binary(name), User.owner(name) == call.subject, do: name
  end

  def call("key", inputs, call) do
    key = key(call)
    inputs = Map.update(inputs, "device", nil, &holder(call, &1))
    access = Task.async(fn -> access(call.subject, encrypted(call)) end)
    # A scheduled call is nobody's, so no key is encrypted to its owner's.
    wrapped = if is_binary(call.actor), do: "owners/" <> call.actor
    # Every blob this says is read at once, as `access/1`'s are.
    names =
      for name <- Artifact.list(key),
          name in ["check", wrapped] or String.starts_with?(name, ["devices/", "asking/"]),
          do: name

    read = for {name, {:ok, data, _tag}} <- Enum.zip(names, Artifact.read_all(key, names)), into: %{}, do: {name, data}
    held = for {"devices/" <> device, data} <- read, do: %{device: device, name: JSON.decode!(data)["name"]}
    asking = for {"asking/" <> device, data} <- read, do: Map.merge(%{device: device}, Map.take(JSON.decode!(data), ["name", "x_wing"]))

    slot =
      with device when is_binary(device) <- inputs["device"],
           data when is_binary(data) <- read["devices/" <> device],
           do: JSON.decode!(data)["slot"],
           else: (_ -> nil)

    %{
      owner: keyed(call.subject),
      device: inputs["device"],
      check: read["check"],
      slot: slot,
      devices: held,
      asking: asking,
      wrapped: wrapped && read[wrapped],
      access: Task.await(access, :infinity)
    }
  end

  # Each artifact as a record of the network's telemetry (`OneCore.Otlp`), saying what's missing.
  # The network's, as the clock checks it, is every person's too: a server newly on the network's list was handed the
  # keys of what's encrypted only for those who checked (PTC, 4 Dec: its Cloudflare server waited days for two people's,
  # which the server that held them would have handed over), and someone whose keys no server holds is told.
  def call("check", _inputs, call) do
    unpublished(call)
    names = Artifact.list(index(call.subject))
    owners = [{call.subject, names}]
    owners = if call.subject == "network", do: owners ++ people(), else: owners
    access = Enum.flat_map(owners, fn {owner, names} -> checked(call, owner, names) end)

    records =
      for artifact <- access do
        outcome = if artifact.problems == [], do: "complete", else: "incomplete"
        attributes = %{"one.artifact" => artifact.artifact, "one.outcome" => outcome, "one.problem" => Enum.join(artifact.problems, " ")}
        %{"name" => "one.encryption.access", "attributes" => Map.reject(attributes, &match?({_, ""}, &1))}
      end

    for %{"name" => name, "attributes" => attributes} <- records,
        do: Logger.info(name, record?: true, attributes: Map.put(attributes, "event.name", name))

    # How many of what's handed over for them is encrypted with X-Wing and how many with X25519, as before it: once
    # no network has any X25519 left, which each network's alert rule `x25519 gone` says, the code that opens it goes.
    wraps = wraps(call.subject, names)
    Logger.info("one.encryption.wraps", record?: true, attributes: %{"event.name" => "one.encryption.wraps", "one.encryption.x_wing" => wraps.x_wing, "one.encryption.x25519" => wraps.x25519})
    %{access: access, wraps: wraps}
  end

  # Hands what's encrypted for `owner` to every server that acts for them from one that holds it, and gives how it
  # stands. What no such server holds a device of theirs that holds their key hands over by itself, every 10 minutes
  # (`client/native/src/device.rs`), and where none has, they're told to use their passkey (`tell/3`), as the network's
  # owners are of the network's.
  defp checked(call, owner, names) do
    for name <- names, do: hand_over(call, name)
    access = standings(owner, names)
    stranded? = Enum.any?(access, fn artifact -> artifact.missing != [] and artifact.servers -- artifact.extra == [] end)
    # Whoever's key is waited for is told of the servers that wait: the edge waits with them, and is handed it as they are.
    should = should()
    missing = Enum.uniq(for artifact <- access, server <- artifact.missing, server.key in should, do: server.key)
    if owner == "network" or (stranded? and missing != []), do: tell(call, owner, missing)
    access
  end

  # Everyone with something encrypted for them, with what: listed once, as the bucket's dearest request is a list.
  defp people do
    for "users/" <> _ = folder <- OneCore.Bucket.folders("users/"),
        owner = String.trim_trailing(folder, "/"),
        names = Artifact.list(index(owner)),
        names != [],
        do: {owner, names}
  end

  # What the sign-in page encrypted with a passkey: each part is checked against the key it says it's of, by the key's
  # `check`, so nothing but a holder of that key makes one that's kept.
  def call("store", inputs, call) do
    key = key(owner!(call, call.subject))
    if check = inputs["check"], do: checked!(key, check)

    device =
      with %{"key" => device, "name" => name, "check" => check, "slot" => slot} <- inputs["device"] do
        if not (device =~ ~r/^[0-9a-f]{64}$/), do: raise(Call.Refused, "A device is named by its key.")
        hold(key, device, name, check, slot)
      end

    wrapped =
      with %{"check" => check, "slot" => slot} <- inputs["wrapped"] do
        if String.starts_with?(call.subject, "users/"), do: raise(Call.Refused, "Your own key is encrypted to your passkeys, not to itself.")
        with {:ok, held, _tag} when held != check <- Artifact.read(key, "check"), do: raise(Call.Refused, "That isn't #{whose(call.subject)} key.")
        if Artifact.read(key, "check") == :absent, do: raise(Call.Refused, "#{whom(call.subject)} has no key yet.")
        # Over the one they had, in one change: one removed to be written again is lost if the second fails.
        Artifact.update(key, "owners/" <> call.actor, fn _had -> slot end)
        true
      end

    artifacts = Enum.map(inputs["artifacts"] || [], &choose(call, &1))
    # What they were told is waiting for their key is forgotten once it's handed over, so a server that waits again is told of.
    if String.starts_with?(call.subject, "users/"), do: Artifact.remove(key_of(call.subject), "told")
    %{device: device, wrapped: wrapped == true, artifacts: artifacts}
  end

  @doc """
  How many of what's handed over for `owner` is encrypted with X-Wing (`x_wing`) and how many with X25519, as before
  it (`x25519`): their key's copies for their devices, a group's or the network's for its owners, and the keys of what's
  encrypted for them (`names`, the artifacts `index/1` lists, which the caller has listed), for each server. A passkey's
  is the sign-in page's, in the edge.
  """
  def wraps(owner, names) do
    key = key_of(owner)
    copies = for name <- Artifact.list(key), String.starts_with?(name, ["devices/", "owners/"]), do: name

    held =
      for {name, {:ok, data, _tag}} <- Enum.zip(copies, Artifact.read_all(key, copies)),
          do: if(String.starts_with?(name, "devices/"), do: JSON.decode!(data)["slot"], else: data)

    slots =
      for name <- names, {chosen, _tag} <- [chosen(%Artifact{prefix: name <> "/"})], {_server, slot} <- chosen["slots"], do: slot

    {x_wing, x25519} = Enum.split_with(held ++ slots, &Cipher.x_wing?(Base.decode64!(&1)))
    %{x_wing: length(x_wing), x25519: length(x25519)}
  end

  @doc false
  # Keeps `slot`, the key `check` says is theirs encrypted to `device`'s key, over the one it had in one change: a slot
  # removed to be written again is lost if the second fails (`OneCore.Artifact`). Then the device isn't asking for it.
  # Checked in every interleaving the bucket could take them in, `checks/keys.exs`.
  def hold(key, device, name, check, slot) do
    checked!(key, check)
    Artifact.update(key, "devices/" <> device, fn _had -> JSON.encode!(%{name: name, slot: slot}) end)
    Artifact.remove(key, "asking/" <> device)
    device
  end

  # A device that holds the key encrypted it to the one its person let in by its QR code (`device-key`, filled in on
  # that device): kept as `store` keeps one a passkey encrypted, only if it's the key that's there.
  def call("hand_over", %{"device" => device, "name" => name} = inputs, call) do
    if not String.starts_with?(call.subject, "users/"), do: raise(Call.Refused, "A device holds its own person's key, not a group's or the network's.")
    if not (device =~ ~r/^[0-9a-f]{64}$/), do: raise(Call.Refused, "A device is named by its key.")

    %{"check" => check, "slot" => slot} =
      case inputs["keys"] do
        keys when is_binary(keys) -> JSON.decode!(keys)
        _ -> raise Call.Refused, "Your key is handed over from a device that holds it, in the app there."
      end

    call("store", %{"device" => %{"key" => device, "name" => name, "check" => check, "slot" => slot}}, call)
    %{device: device}
  end

  def call("ask", %{"device" => device} = inputs, call) do
    key = key(call)
    if holder(call, device) == nil, do: raise(Call.Refused, "A browser can't hold your key. Use the app on your phone or computer for that.")
    if not (device =~ ~r/^[0-9a-f]{64}$/), do: raise(Call.Refused, "A device is named by its key.")

    # Its X-Wing key is the one its request says it has (`_meta.x_wing`), as every write from a build since X-Wing
    # says it, so an ask never depends on which tools the device last listed. Only a device asks for itself.
    x_wing =
      case Call.client(call) do
        %{"device" => ^device, "x_wing" => x_wing} when is_binary(x_wing) -> x_wing
        %{"device" => ^device} -> raise(Call.Refused, "This app is too old to hold your key. Update it, then try again.")
        _ -> raise(Call.Refused, "A device asks for your key from itself: in the app there, or with `one` on it.")
      end

    # The latest ask is the one kept: one from an older build, or by another name, never stands in its place.
    Artifact.update(key, "asking/" <> device, fn _had -> JSON.encode!(%{name: inputs["name"] || "A device", x_wing: x_wing}) end)
    %{device: device}
  end

  def call("ask", _inputs, _call), do: raise(Call.Refused, "A device asks for your key from itself: in the app there, or with `one` on it.")

  def call("revoke", %{"device" => device}, call) do
    key = key(owner!(call, call.subject))
    if not (device =~ ~r/^[0-9a-f]{64}$/), do: raise(Call.Refused, "A device is named by its key.")
    for prefix <- ["devices/", "asking/"], do: Artifact.remove(key, prefix <> device)
    %{device: device}
  end

  # The device a call names, where it can hold a key: any but the one it came from over the web, unless that's an
  # app's, proved by its signature. A browser or an assistant is named there by a hash of its session or token
  # (`apps/sign-in/edge/auth.ts`), which is no key anything can be encrypted to, so it holds none.
  defp holder(call, device) do
    case Call.client(call) do
      %{"web" => true, "device" => ^device} -> if Call.app(call, "sign-in").device(call)["kind"] == "app", do: device
      _ -> device
    end
  end

  # Where an owner's key is kept, encrypted to each of their devices. It's theirs alone: nobody asks for a user.
  # Who holds a group's or the network's key is its owners' to say, as which servers open what's theirs is
  # (`owner!/2`): store and revoke ask that first. Anyone it's for reads what their own device holds.
  defp key(%Call{subject: subject, actor: actor} = call) do
    if String.starts_with?(subject, "users/") and actor != subject, do: raise(Call.Refused, "#{subject}'s key is theirs alone.")
    Call.make(call, "key")
  end

  # The first key's check written is the owner's from then on: what's handed over is kept only if it's that one's.
  defp checked!(key, check) do
    # What's there decides, so a write the bucket can't say it made (`Ambiguous`) is as good as one refused.
    try do
      Artifact.write(key, "check", check)
    rescue
      OneCore.Bucket.Ambiguous -> :unknown
    end

    if Artifact.read(key, "check") |> elem(1) != check,
      do: raise(Call.Refused, "That isn't your key: another was made before it. Use your passkey that unlocks it, or your recovery key.")
  end
end
