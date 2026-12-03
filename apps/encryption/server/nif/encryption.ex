defmodule Cipher do
  @moduledoc """
  Encryption for a server's apps: the encryption app's NIF (`nif/encryption`), which an app that requires
  `encryption` calls. It names no app: each says what it encrypts something for, `about`, which is all that then
  opens it. Which artifacts are encrypted, and who holds their keys, is the app `encryption`'s, whose skill says
  how an app keeps something encrypted.

  A machine is encrypted to by its key, the one it's reached by, with the X-Wing key it published, signed by it (`x_wing/1`). Keys stay in the NIF: `key/1` and `open_keys/3`
  give a reference to them, so nothing here can log or answer a key. A blob is encrypted with an artifact's keys
  under its whole name in the bucket, and opens under no other.

  What each of these is made of is in `apps/encryption/client/native/src/cipher.rs`, which a device runs too.
  """
  use OneCore.Nif

  @doc "The key kept in the file `file`, as a server keeps its own (`OneCore.Server.key_file/0`): `{:ok, keys}`."
  def key(_file), do: :erlang.nif_error(:nif_not_loaded)

  @doc "The newest of `keys` as a machine's key is named, which is what's encrypted to them: `{:ok, key}`."
  def public(_keys), do: :erlang.nif_error(:nif_not_loaded)

  @doc "The X-Wing key of the newest of `keys` as a machine publishes it, signed by it: `{:ok, published}`."
  def x_wing(_keys), do: :erlang.nif_error(:nif_not_loaded)

  @doc "Whether `sealed` was encrypted with X-Wing: it starts with its HPKE suite's IDs (`cipher::X_WING`). What was encrypted before it is X25519."
  def x_wing?(<<0x64, 0x7A, 0, 1, 0, 2, _::binary>>), do: true
  def x_wing?(_sealed), do: false

  @doc "Lets go of keys: whatever holds them opens nothing with them from now on."
  def forget(_keys), do: :erlang.nif_error(:nif_not_loaded)

  @doc "Encrypts `data` to the machine whose key is `to`, with the X-Wing key it published, for what `about` says: `{:ok, sealed}`."
  def seal(_to, _x_wing, _about, _data), do: :erlang.nif_error(:nif_not_loaded)

  @doc "Encrypts `data` to the X25519 form of the machine key `to`, for what `about` says: only a notification, which an iPhone before iOS 26 opens: `{:ok, sealed}`."
  def seal_x25519(_to, _about, _data), do: :erlang.nif_error(:nif_not_loaded)

  @doc "What was encrypted to the newest of `keys` for what `about` says: `{:ok, data}`, or `{:error, why}`."
  def open(_keys, _about, _sealed), do: :erlang.nif_error(:nif_not_loaded)

  @doc """
  What `open/3` would give, kept as keys rather than given, 32 bytes each: an artifact's for each epoch, the first
  first, or a key to open more with. `{:ok, keys}`, or `{:error, why}`.
  """
  def open_keys(_keys, _about, _sealed), do: :erlang.nif_error(:nif_not_loaded)

  @doc """
  What was encrypted to the newest of `keys` for what `about` says, encrypted again to the machine whose key is `to`,
  with the X-Wing key it published, for what `about_to` says, without it ever being given here: `{:ok, sealed}`, or
  `{:error, why}`.
  """
  def reseal(_keys, _about, _sealed, _to, _x_wing, _about_to), do: :erlang.nif_error(:nif_not_loaded)

  @doc "Encrypts a blob under the newest of an artifact's `keys`: `{:ok, blob}`. `name` is its whole name in the bucket."
  def encode(_keys, _name, _data), do: :erlang.nif_error(:nif_not_loaded)

  @doc "A blob as it was before `encode/3`: `{:ok, data}`, or `{:error, why}` if these keys don't open it under that name."
  def decode(_keys, _name, _blob), do: :erlang.nif_error(:nif_not_loaded)
end
