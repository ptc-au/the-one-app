defmodule Encryption.Keys do
  @moduledoc """
  One encrypted artifact's keys on this server, for as long as it's chosen to open it. They're its slot in the
  artifact's choice (`Encryption.chosen/1`), opened once with the server's own key and held in the NIF (`Cipher`),
  where nothing reads them. The server that records a choice tells the others to look at the blob at once
  (`Encryption.choose/2`), so one that was taken off lets go of its keys, and one that's handed a new epoch's
  takes them. One that wasn't reached then looks every few seconds while the artifact is in use. A server that
  holds none looks each time it's asked: it's about to ask another server anyway.

  They're kept with the build of `Cipher` that opened them, `{cipher, keys}`, which is the codec an artifact opened
  with them has, since what a build opens works only with that build (`OneCore.Nif`). Keys handed over anew are a
  new reference, and the one before opens nothing more. So whatever held the
  artifact open with the old one finds out, as a database does (`Database.Lease`): what a server had open before
  it was taken off isn't what it carries on with when it's chosen again.
  """
  use GenServer

  defstruct [:artifact, :server, :keys, :slot, :looked, :keyed]

  # How long this server goes without looking at what it was handed, in milliseconds: as long as it keeps that it
  # may reach something (`OneCore.Hooks`).
  @looks_after 10_000

  @impl true
  def init({artifact, server}),
    do: {:ok, %__MODULE__{artifact: artifact, server: server}, {:continue, :index}}

  # It's listed with what's encrypted for its owner (`Encryption.access/1`).
  @impl true
  def handle_continue(:index, state) do
    name = OneCore.Artifact.name(state.artifact)
    Encryption.known(name, state.server)
    {:noreply, Map.put(state, :keyed, Encryption.keyed_name(name))}
  end

  @impl true
  def handle_call(:keys, _from, state) do
    now = System.monotonic_time(:millisecond)
    state = if state.slot == nil or now - state.looked > @looks_after, do: look(state, now), else: state
    {:reply, if(state.slot, do: {:ok, codec(state)}, else: :none), state}
  end

  def handle_call(:look, _from, state), do: {:reply, :ok, look(state, System.monotonic_time(:millisecond))}

  # Its blobs are encrypted by their names as its keys were made (`Encryption.keyed_name/1`): under a name its owner
  # had before a rename, they're opened as if they were still there (`Encryption.Keyed`).
  defp codec(%{keyed: keyed, artifact: artifact, keys: keys}), do: codec(keys, OneCore.Artifact.name(artifact), keyed)

  @doc "The codec of the artifact `name` with its `keys`, made under the name `keyed` (`Encryption.keyed_name/1`)."
  def codec(keys, name, keyed) do
    owner = OneCore.User.owner(name)
    was = OneCore.User.owner(keyed)
    if was == owner, do: keys, else: {Encryption.Keyed, {keys, owner <> "/", was <> "/"}}
  end

  defp look(%{server: server} = state, now) do
    name = state.keyed
    state = %{state | looked: now}

    case Encryption.chosen(state.artifact) do
      {%{"slots" => %{^server => slot}}, _tag} when slot == state.slot ->
        state

      {%{"slots" => %{^server => slot}}, _tag} ->
        state = forgotten(state)

        with {:ok, own} <- Cipher.key(OneCore.Server.key_file()),
             {:ok, keys} <- Cipher.open_keys(own, "one/encryption/1/keys\n#{name}\n#{server}", Base.decode64!(slot)) do
          %{state | keys: {Cipher, keys}, slot: slot}
        else
          {:error, _why} -> state
        end

      _none ->
        forgotten(state)
    end
  end

  defp forgotten(%{keys: {cipher, keys}} = state) do
    cipher.forget(keys)
    %{state | keys: nil, slot: nil}
  end

  defp forgotten(state), do: %{state | keys: nil, slot: nil}

  # Keys opened by another build of `Cipher` are opened again by this version's the next time they're asked for. Calls
  # that hold them still open with them, with the version they run, so they're let go of, not forgotten.
  @impl true
  def code_change(_vsn, state, _extra) do
    # A process from before `keyed` was kept had the keys of the name it's under now.
    state = Map.put_new_lazy(state, :keyed, fn -> Encryption.keyed_name(OneCore.Artifact.name(state.artifact)) end)
    if match?(%{keys: {cipher, _keys}} when cipher != Cipher, state), do: {:ok, %{state | keys: nil, slot: nil}}, else: {:ok, state}
  end
end
