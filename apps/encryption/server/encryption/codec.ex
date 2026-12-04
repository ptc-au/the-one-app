defmodule Encryption.Codec do
  @moduledoc """
  The codec of an encrypted artifact (`OneCore.Artifact`): its `keys`, as the NIF holds them (`Cipher`), of the
  artifact's choice at `epoch` (`Encryption.chosen/1`), which open every epoch's blobs up to it and encrypt with
  its newest. Two of the same epoch are the same codec, whichever server's slot or call of the edge's opened them,
  so a database kept open under one is open under the other (`Database.Lease`).

  Where its owner was renamed after its keys were made, each blob was encrypted with its name as it was then, which
  is authenticated with it (`client/native/src/cipher.rs`), so it's passed to the keys under that name: its owner's
  name then, `keyed`, in place of their prefix now, `prefix`. A blob may be of another artifact its app opens with
  these keys, as a Vault item is.
  """
  @enforce_keys [:keys, :epoch, :prefix, :keyed]
  defstruct [:keys, :epoch, :prefix, :keyed]

  @doc "The codec of the artifact `name` with its `keys` of `epoch`, made under the name `keyed` (`Encryption.keyed_name/1`)."
  def of(keys, epoch, name, keyed) do
    owner = OneCore.User.owner(name)
    {__MODULE__, %__MODULE__{keys: keys, epoch: epoch, prefix: owner <> "/", keyed: OneCore.User.owner(keyed) <> "/"}}
  end

  def encode(%__MODULE__{keys: {cipher, keys}} = codec, name, data), do: cipher.encode(keys, keyed(codec, name), data)
  def decode(%__MODULE__{keys: {cipher, keys}} = codec, name, blob), do: cipher.decode(keys, keyed(codec, name), blob)

  defp keyed(%{prefix: prefix, keyed: prefix}, name), do: name
  defp keyed(%{prefix: prefix, keyed: keyed}, name), do: keyed <> String.replace_prefix(name, prefix, "")
end
