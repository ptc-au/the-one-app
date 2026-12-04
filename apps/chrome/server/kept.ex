defmodule Chrome.Kept do
  @moduledoc """
  What a stopped browser's profile is kept as in the bucket (`Chrome.Browser`): sealed copies, `chrome/browsers/<session>/<copy>`,
  each under a key made from the browser's own key and the copy's name (`OneCore.Sealed`), so no key seals two copies.
  A copy is named by when it was kept, so the newest is last, and something random, so no two are one name. Keeping a
  new copy removes those before it, and none after it: another that kept its own meanwhile isn't replaced by it. A profile kept before they were sealed is a plain `chrome/browsers/<session>.tar.gz`,
  which is sealed (`seal_plain/2`, or as it's read, `read/3`) and removed.
  """
  alias OneCore.{Bucket, Sealed}

  @doc """
  Puts the profile in `file` as the browser's newest sealed copy, then removes the copies before it and the plain one.
  """
  def put(session, key, file) do
    copy = copies(session) <> "#{System.system_time(:millisecond)}-#{random()}"
    Sealed.put(file, copy_key(key, copy), link(copy, :write))
    for older <- [plain_name(session) | Bucket.list(copies(session))], older == plain_name(session) or older < copy, do: Bucket.remove(older)
    :ok
  end

  @doc """
  Reads the browser's profile it was last kept as into `file`: whether there was one. The plain copy is looked for first,
  as `seal_plain/2` seals it before it removes it, so one that's gone is sealed and found next. One found is sealed as
  it's read.
  """
  def read(session, key, file) do
    if Bucket.download_file(plain_name(session), file) != :absent do
      put(session, key, file)
      true
    else
      case List.last(Bucket.list(copies(session))) do
        nil -> false
        copy -> Sealed.get(link(copy, :read), copy_key(key, copy), file) && true
      end
    end
  end

  @doc """
  Seals the browser's plain profile under `key`, if there's one and no sealed copy, and removes the plain one. The sealed
  copy is named `0-…`, older than any `put/3` makes, so a profile kept meanwhile isn't replaced by this older one.
  """
  def seal_plain(session, key) do
    with_file(fn file ->
      if Bucket.list(copies(session)) == [] and Bucket.download_file(plain_name(session), file) != :absent do
        copy = copies(session) <> "0-#{random()}"
        Sealed.put(file, copy_key(key, copy), link(copy, :write))
      end
    end)

    Bucket.remove(plain_name(session))
  end

  @doc "The browsers that have a plain profile kept."
  def plain do
    for key <- Bucket.list("chrome/browsers/"), String.ends_with?(key, ".tar.gz"), not String.contains?(String.replace_prefix(key, "chrome/browsers/", ""), "/"),
        do: key |> String.replace_prefix("chrome/browsers/", "") |> String.replace_suffix(".tar.gz", "")
  end

  @doc "The browsers that have a profile kept."
  def sessions do
    for key <- Bucket.list("chrome/browsers/"), uniq: true, do: key |> String.split("/") |> Enum.at(2) |> String.replace_suffix(".tar.gz", "")
  end

  @doc "Removes every copy of the browser's profile."
  def remove(session), do: for(copy <- [plain_name(session) | Bucket.list(copies(session))], do: Bucket.remove(copy))

  @doc "The plain profile's blob."
  def plain_name(session), do: "chrome/browsers/#{session}.tar.gz"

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
