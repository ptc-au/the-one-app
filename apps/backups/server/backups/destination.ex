defmodule Backups.Destination do
  @moduledoc """
  Where backups go: the network's own bucket of S3-compatible storage, whose bucket and keys are in the server's
  environment (`network/0`).
  """

  @doc """
  The network's own bucket and its keys: `BACKUPS_BUCKET` (`https://<account>.r2.cloudflarestorage.com/<name>`),
  `BACKUPS_ACCESS_KEY_ID` and `BACKUPS_SECRET_ACCESS_KEY` in the server's environment, which its secrets manager gives
  it, as GreptimeDB's bucket is (`GreptimeDB.bucket/1`).
  """
  def network do
    names = %{bucket: "BACKUPS_BUCKET", access_key_id: "BACKUPS_ACCESS_KEY_ID", secret_access_key: "BACKUPS_SECRET_ACCESS_KEY"}
    values = Map.new(names, fn {field, name} -> {field, System.fetch_env!(name)} end)
    %URI{scheme: scheme, host: host, path: path} = URI.parse(values.bucket)
    %{values | bucket: String.trim(path || "", "/")} |> Map.put(:endpoint, "#{scheme}://#{host}")
  end

  @doc "Its storage and bucket, as `host/bucket`."
  def where do
    %{endpoint: endpoint, bucket: bucket} = network()
    URI.parse(endpoint).host <> "/" <> bucket
  end

  @doc "The network's bucket ready to reach, its keys read from the server's environment once."
  def open do
    %{endpoint: endpoint, bucket: bucket, access_key_id: id, secret_access_key: secret} = network()
    %{endpoint: endpoint, bucket: bucket, sign: [access_key_id: id, secret_access_key: secret, service: :s3, region: "auto"]}
  end

  def put(opened, name, data), do: s3(opened, :put, name, body: data) |> ok(name)

  # How much of a file is sent, or hashed, at once.
  @part 1_048_576

  @doc "Sends the file at `path` as `name`, a part at a time, so only a little of it is held at once."
  def put_file(opened, name, path),
    do: s3(opened, :put, name, body: parts(path), headers: [content_length: File.stat!(path).size]) |> ok(name)

  # The file at `path` a part at a time. Each part is let go once it's sent, but freed only once the process sending
  # it is collected, which one with a small heap seldom is (Erlang's "binary leak"), so it's collected for each.
  defp parts(path), do: path |> File.stream!(@part) |> Stream.each(fn _part -> :erlang.garbage_collect() end)

  @doc "The size and SHA-256 digest of what's at `name`, hashed as it's read, or `nil`."
  def digest(opened, name) do
    # Each part is collected once it's hashed, as one sent is (`parts/1`).
    hash = fn {:data, data}, {request, response} ->
      hash = Req.Response.get_private(response, :hash, :crypto.hash_init(:sha256))
      :erlang.garbage_collect()
      {:cont, {request, Req.Response.put_private(response, :hash, :crypto.hash_update(hash, data))}}
    end

    case s3(opened, :get, name, into: hash) do
      %{status: 200} = got ->
        {String.to_integer(hd(Req.Response.get_header(got, "content-length"))), got |> Req.Response.get_private(:hash, :crypto.hash_init(:sha256)) |> :crypto.hash_final() |> Base.encode16(case: :lower)}

      %{status: 404} ->
        nil

      result ->
        ok(result, name)
    end
  end

  @doc "What's at `name`, or `nil`."
  def get(opened, name) do
    case s3(opened, :get, name) do
      %{status: 200, body: data} -> data
      %{status: 404} -> nil
      result -> ok(result, name)
    end
  end

  @doc "Reads what's at `name` into the file at `path` a part at a time, so only a little of it is held at once: `:ok`, or `nil` if there's none."
  def get_file(opened, name, path) do
    {:ok, file} = :file.open(path, [:write, :raw, :binary])

    try do
      case s3(opened, :get, name, into: &received(file, &1, &2)) do
        %{status: 200} -> :ok
        %{status: 404} -> nil
        result -> ok(result, name)
      end
    after
      :file.close(file)
    end
  end

  # Writes what's received to `file` as it comes, from its start again for each try, and collects the process's
  # garbage for each part, as `parts/1` does. What answered anything but 200 is kept, to say why.
  defp received(file, {:data, data}, {request, %{status: 200} = response}) do
    if Req.Response.get_private(response, :written) == nil do
      {:ok, 0} = :file.position(file, 0)
      :ok = :file.truncate(file)
    end

    :ok = :file.write(file, data)
    :erlang.garbage_collect()
    {:cont, {request, Req.Response.put_private(response, :written, true)}}
  end

  defp received(_file, {:data, data}, {request, response}), do: {:cont, {request, %{response | body: response.body <> data}}}

  @doc """
  Removes the objects `names`, a request for each 1,000 (S3's most for DeleteObjects, which R2 takes:
  https://developers.cloudflare.com/r2/api/s3/api/). One that isn't there is no failure; one the storage couldn't
  remove, which it says in a 200, is.
  """
  def remove(opened, names) do
    for some <- Enum.chunk_every(names, 1000) do
      keys = Enum.map_join(some, fn name -> "<Object><Key>#{xml_escape(folder(opened) <> name)}</Key></Object>" end)
      body = "<Delete><Quiet>true</Quiet>#{keys}</Delete>"
      checksum = :crypto.hash(:sha256, body) |> Base.encode64()
      answer = s3(opened, :post, nil, params: [{"delete", ""}], body: body, headers: [{"x-amz-checksum-sha256", checksum}, {"content-type", "application/xml"}])
      ok(answer, "#{length(some)} objects")
      {result, _} = :xmerl_scan.string(:binary.bin_to_list(answer.body))

      case texts(result, ~c"//*[local-name()='Error']/*[local-name()='Key']") do
        [] -> :ok
        failed -> raise "the storage didn't remove #{length(failed)} of #{length(some)} objects, as #{hd(failed)}"
      end
    end

    :ok
  end

  defp xml_escape(text), do: text |> String.replace("&", "&amp;") |> String.replace("<", "&lt;") |> String.replace(">", "&gt;")

  @doc """
  The names starting with `prefix`, in order, each with when it was last written, in milliseconds: `{name, modified}`.
  They're listed a page at a time as they're read, so only a page is held at once.
  """
  def list(opened, prefix) do
    Stream.resource(
      fn -> :first end,
      fn
        nil ->
          {:halt, nil}

        next ->
          {page, next} = list_page(opened, prefix, if(next == :first, do: nil, else: next))
          {page, next}
      end,
      fn _ -> :ok end
    )
  end

  defp list_page(opened, prefix, next) do
    params =
      [{"list-type", "2"}, {"prefix", folder(opened) <> prefix}] ++
        if(next, do: [{"continuation-token", next}], else: [])

    case s3(opened, :get, nil, params: params) do
      %{status: 200, body: listed} ->
        {listed, _} = :xmerl_scan.string(:binary.bin_to_list(listed))

        names =
          for object <- :xmerl_xpath.string(~c"//*[local-name()='Contents']", listed) do
            [name] = texts(object, ~c"./*[local-name()='Key']")
            [modified] = texts(object, ~c"./*[local-name()='LastModified']")
            {:ok, modified, _} = DateTime.from_iso8601(modified)
            {String.replace_prefix(name, folder(opened), ""), DateTime.to_unix(modified, :millisecond)}
          end

        {names, List.first(texts(listed, ~c"//*[local-name()='NextContinuationToken']"))}

      result ->
        ok(result, prefix)
    end
  end

  defp texts(xml, path) do
    for element <- :xmerl_xpath.string(path, xml) do
      {:xmlElement, _, _, _, _, _, _, _, content, _, _, _} = element
      for {:xmlText, _, _, _, text, _} <- content, into: "", do: List.to_string(text)
    end
  end

  # A request to the bucket, for one of its objects or, with no name, the bucket itself.
  defp s3(%{endpoint: endpoint, bucket: bucket, sign: sign} = opened, method, name, options \\ []) do
    [bucket | _] = String.split(bucket, "/")

    path =
      if name,
        do: "/" <> Enum.map_join(String.split(folder(opened) <> name, "/"), "/", &URI.encode_www_form/1),
        else: ""

    # A big object sent while the machine's upload is busy takes longer than Req's 15 s to be answered. Storage
    # answers a request it's too busy for with a 503 or drops the connection, which is asked again as S3's SDKs do,
    # where one is all it takes to end an hour's backup. Req's connections are shared with the rest of the server, which
    # takes them all for a while as it starts, so a request waits for one rather than fail after Req's 5 s: on PTC on
    # 4 Dec that failed a backup.
    Req.request!(
      [method: method, url: "#{endpoint}/#{bucket}#{path}", aws_sigv4: sign, decode_body: false, receive_timeout: 120_000, pool_timeout: :infinity, retry: :transient] ++
        options
    )
  end

  # The folder in the bucket backups are, as the start of its objects' names.
  defp folder(%{bucket: bucket}) do
    case String.split(bucket, "/", parts: 2) do
      [_bucket, folder] -> String.trim(folder, "/") <> "/"
      [_bucket] -> ""
    end
  end

  defp ok(%{status: status}, _name) when status in 200..299, do: :ok

  defp ok(%{status: status, body: body}, name),
    do: raise("the storage answered #{status} for #{name}: #{String.slice(body, 0, 200)}")
end
