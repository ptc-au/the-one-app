defmodule Chrome.Kept do
  @moduledoc """
  What a stopped browser's profile is kept as in the bucket (`Chrome.Browser`): sealed copies, `chrome/browsers/<session>/<copy>`,
  each under a key made from the browser's own key and the copy's name (`OneCore.Sealed`), so no key seals two copies.
  A copy is named by when it was kept, so the newest is last, and something random, so no two are one name. Keeping a
  new copy removes those before the newest one before it, and none after it: another that kept its own meanwhile isn't
  replaced by it, and the copy another's `read` just listed as the newest isn't removed under it by this keep of a newer.
  """
  alias OneCore.{Bucket, Sealed}

  @doc """
  Puts the profile in `file` as the browser's newest sealed copy, then removes the copies before the newest one before it.
  """
  def put(session, key, file) do
    copy = copies(session) <> "#{System.system_time(:millisecond)}-#{random()}"
    Sealed.put(file, copy_key(key, copy), link(copy, :write))
    before = for older <- Bucket.list(copies(session)), older < copy, do: older
    for older <- Enum.drop(before, -1), do: Bucket.remove(older)
    :ok
  end

  @doc "Reads the browser's profile it was last kept as into `file`: whether there was one."
  def read(session, key, file) do
    case List.last(Bucket.list(copies(session))) do
      nil -> false
      copy -> Sealed.get(link(copy, :read), copy_key(key, copy), file) && true
    end
  end

  @doc "The browsers that have a profile kept."
  def sessions do
    for key <- Bucket.list("chrome/browsers/"), uniq: true, do: key |> String.split("/") |> Enum.at(2)
  end

  @doc "Removes every copy of the browser's profile."
  def remove(session), do: for(copy <- Bucket.list(copies(session)), do: Bucket.remove(copy))

  defp copies(session), do: "chrome/browsers/#{session}/"
  # Only so no two copies are one name: it isn't secret, as the copy's name is in the bucket's listing.
  defp random, do: Base.encode16(:rand.bytes(8), case: :lower)
  defp copy_key(key, copy), do: :crypto.mac(:hmac, :sha256, key, copy)
  defp link(blob, mode), do: blob |> Bucket.link(mode) |> Map.new(fn {name, value} -> {to_string(name), value} end)

  @doc "A file of this server's for the moment `fun` takes, gone after."
  def with_file(fun) do
    file = Path.join(System.tmp_dir!(), "one-chrome-" <> Base.encode16(:crypto.strong_rand_bytes(6), case: :lower))

    try do
      fun.(file)
    after
      File.rm(file)
    end
  end
end
