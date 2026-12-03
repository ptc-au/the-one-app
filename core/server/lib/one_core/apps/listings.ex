defmodule OneCore.Apps.Listings do
  @moduledoc """
  Every app's latest version, as its listing says it (`OneCore.Apps.Store.listing/1`), read as a server starts from one
  list of `network/deployed/`, which gives each blob's tag: a listing whose tag is the one this server read before is
  the same blob, so it's taken from the copy kept in the server's home, and only the others are read, as an HTTP cache
  checks an ETag. A copy is only ever of a blob and the tag the same read gave, so one a server kept that's out of
  date, as when two of its reads at once kept theirs in the other order, has a tag no list gives, and is read again.
  """
  alias OneCore.{Bucket, Server}

  @prefix "network/deployed/"

  @doc "Every app's latest version, by its artifact, as `latest/1` gives it, with the copy kept in this server's home."
  def latest do
    file = Path.join(Server.home(), "listings")
    cached = with {:ok, binary} <- File.read(file), %{} = cached <- :erlang.binary_to_term(binary), do: cached, else: (_ -> %{})
    {versions, cache} = latest(cached)

    if cache != cached do
      writing = "#{file}.#{System.unique_integer([:positive])}"
      File.write!(writing, :erlang.term_to_binary(cache))
      File.rename!(writing, file)
    end

    versions
  end

  @doc """
  Every app's latest version, by its artifact, as the bucket's listings say it now, where `cached` is what was read of
  them before, `%{key => {tag, listing}}`: `{versions, cache}`, the cache to keep for the next.
  """
  def latest(cached) do
    {same, changed} = Enum.split_with(Bucket.list_tagged(@prefix), fn {key, tag} -> match?({^tag, _}, cached[key]) end)
    read = Enum.zip(Enum.map(changed, &elem(&1, 0)), Bucket.read_all(Enum.map(changed, &elem(&1, 0))))
    cache = Map.new(for({key, _tag} <- same, do: {key, cached[key]}) ++ for({key, {:ok, data, tag}} <- read, do: {key, {tag, data}}))
    versions = for {key, {_tag, data}} <- cache, %{} = version <- [decoded(data)], into: %{}, do: {artifact(key), version}
    {versions, cache}
  end

  @doc """
  The version a listing says, or `nil` where it says none, as one of a deploy that didn't finish: its `generation`,
  which counts each write of the listing, as Kubernetes' `metadata.generation` does, so a server never takes a listing
  older than one it has; its build, `code`; and the build before, `before`.
  """
  def decoded(listing) do
    case JSON.decode(listing) do
      {:ok, %{} = version} -> version(version)
      _ -> nil
    end
  end

  @doc """
  A version as a listing or a server's `reload` says it, or `nil`. One written before listings said a `generation` says
  its `number`, which counted the same, and is read as that until every app's listing is written anew.
  """
  def version(%{"generation" => generation, "code" => _} = version) when is_integer(generation), do: version
  def version(%{"number" => number, "code" => _} = version) when is_integer(number), do: Map.put(version, "generation", number)
  def version(_version), do: nil

  # `network/deployed/<whose>/<name>` lists `<whose>/apps/<name>`.
  defp artifact(@prefix <> listed), do: "#{Path.dirname(listed)}/apps/#{Path.basename(listed)}"
end
