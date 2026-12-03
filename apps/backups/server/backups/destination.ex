defmodule Backups.Destination do
  @moduledoc """
  Where backups go, reached by name: a folder on a machine of the network's, through the service `Backups.Disk`
  there, or a bucket of S3-compatible storage, signed with the keys in the network's Vault item that it names, or the
  network's own, whose bucket and keys are in the server's environment (`network/0`).
  """
  alias Backups.Disk
  alias OneCore.Service

  @doc """
  The network's own bucket and its keys: `BACKUPS_BUCKET` (`https://<account>.r2.cloudflarestorage.com/<name>`),
  `BACKUPS_ACCESS_KEY_ID` and `BACKUPS_SECRET_ACCESS_KEY` in the server's environment, which its secrets manager gives
  it, as GreptimeDB's bucket is (`GreptimeDB.bucket/1`).
  """
  def network do
    names = %{bucket: "BACKUPS_BUCKET", access_key_id: "BACKUPS_ACCESS_KEY_ID", secret_access_key: "BACKUPS_SECRET_ACCESS_KEY"}
    values = Map.new(names, fn {field, name} -> {field, System.get_env(name)} end)
    missing = for {field, nil} <- values, do: names[field]
    if missing != [], do: raise("this server has no #{Enum.join(missing, ", ")} in its environment")
    %URI{scheme: scheme, host: host, path: path} = URI.parse(values.bucket)
    %{values | bucket: String.trim(path || "", "/")} |> Map.put(:endpoint, "#{scheme}://#{host}")
  end

  @doc "A destination ready to reach: a folder's call to its machine, or a bucket's keys, read from the Vault or the server's environment once."
  def open(call, %{"kind" => "folder"} = destination), do: %{destination: destination, call: call}

  def open(call, %{"kind" => "network"} = destination) do
    %{endpoint: endpoint, bucket: bucket, access_key_id: id, secret_access_key: secret} = network()
    destination = Map.merge(destination, %{"endpoint" => endpoint, "bucket" => bucket, "region" => "auto"})
    %{destination: destination, call: call, sign: [access_key_id: id, secret_access_key: secret, service: :s3, region: "auto"]}
  end

  def open(call, %{"kind" => "s3", "item" => item} = destination) do
    vault = OneCore.Call.app(call, "vault")

    sign = [
      access_key_id: vault.value(call, item, "access_key_id"),
      secret_access_key: vault.value(call, item, "secret_access_key"),
      service: :s3,
      region: destination["region"]
    ]

    %{destination: destination, call: call, sign: sign}
  end

  @doc "Tries a destination before it's added: writes something there, reads it back and removes it."
  def try(call, destination) do
    opened = open(call, destination)
    tried = "tried-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)
    put(opened, tried, "tried")
    if get(opened, tried) != "tried", do: raise("What was written to #{Backups.where(destination)} didn't read back.")
    remove(opened, tried)
  rescue
    failed -> reraise "#{Backups.where(destination)} didn't work: #{Exception.message(failed)}", __STACKTRACE__
  end

  def put(%{destination: %{"kind" => "folder"} = destination, call: call}, name, data),
    do: Service.call(call, Disk, :put, [destination["folder"], name, Base.encode64(data)], destination["machine"])

  def put(opened, name, data), do: s3(opened, :put, name, body: data) |> ok(name)

  # How much of a file is sent, or hashed, at once.
  @part 1_048_576

  @doc "Sends the file at `path` as `name`, a part at a time, so only a little of it is held at once."
  def put_file(%{destination: %{"kind" => "folder"} = destination, call: call}, name, path) do
    # Each part is a call of its own, as a call is held whole, and the last one names what they wrote.
    parts = div(File.stat!(path).size + @part - 1, @part)

    path
    |> parts()
    |> Stream.concat(if(parts == 0, do: [""], else: []))
    |> Stream.with_index()
    |> Enum.each(fn {data, at} ->
      Service.call(call, Disk, :write, [destination["folder"], name, at * @part, Base.encode64(data), at == max(parts - 1, 0)], destination["machine"])
    end)
  end

  def put_file(opened, name, path),
    do: s3(opened, :put, name, body: parts(path), headers: [content_length: File.stat!(path).size]) |> ok(name)

  # The file at `path` a part at a time. Each part is let go once it's sent, but freed only once the process sending
  # it is collected, which one with a small heap seldom is (Erlang's "binary leak"), so it's collected for each.
  defp parts(path), do: path |> File.stream!(@part) |> Stream.each(fn _part -> :erlang.garbage_collect() end)

  @doc "The size and SHA-256 digest of what's at `name`, hashed as it's read, or `nil`."
  def digest(%{destination: %{"kind" => "folder"} = destination, call: call}, name) do
    with [size, digest] <- Service.call(call, Disk, :digest, [destination["folder"], name], destination["machine"]), do: {size, digest}
  end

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
  def get(%{destination: %{"kind" => "folder"} = destination, call: call}, name) do
    with data when is_binary(data) <- Service.call(call, Disk, :get, [destination["folder"], name], destination["machine"]),
         do: Base.decode64!(data)
  end

  def get(opened, name) do
    case s3(opened, :get, name) do
      %{status: 200, body: data} -> data
      %{status: 404} -> nil
      result -> ok(result, name)
    end
  end

  def remove(%{destination: %{"kind" => "folder"} = destination, call: call}, name),
    do: Service.call(call, Disk, :remove, [destination["folder"], name], destination["machine"])

  def remove(opened, name), do: s3(opened, :delete, name) |> ok(name)

  @doc "The names starting with `prefix`, in order, each with when it was last written, in milliseconds: `{name, modified}`."
  def list(%{destination: %{"kind" => "folder"} = destination, call: call}, prefix) do
    for [name, modified] <- Service.call(call, Disk, :list, [destination["folder"], prefix], destination["machine"]),
        do: {name, modified}
  end

  def list(opened, prefix, next \\ nil) do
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

        case texts(listed, ~c"//*[local-name()='NextContinuationToken']") do
          [next] -> names ++ list(opened, prefix, next)
          [] -> names
        end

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
  defp s3(%{destination: destination, sign: sign} = opened, method, name, options \\ []) do
    [bucket | _] = String.split(destination["bucket"], "/")

    path =
      if name,
        do: "/" <> Enum.map_join(String.split(folder(opened) <> name, "/"), "/", &URI.encode_www_form/1),
        else: ""

    # A big object sent while the machine's upload is busy takes longer than Req's 15 s to be answered. Storage
    # answers a request it's too busy for with a 503 or drops the connection, which is asked again as S3's SDKs do,
    # where one is all it takes to end an hour's backup.
    Req.request!(
      [method: method, url: "#{destination["endpoint"]}/#{bucket}#{path}", aws_sigv4: sign, decode_body: false, receive_timeout: 120_000, retry: :transient] ++
        options
    )
  end

  # The folder in the bucket the destination is, as the start of its objects' names.
  defp folder(%{destination: destination}) do
    case String.split(destination["bucket"], "/", parts: 2) do
      [_bucket, folder] -> String.trim(folder, "/") <> "/"
      [_bucket] -> ""
    end
  end

  defp ok(%{status: status}, _name) when status in 200..299, do: :ok

  defp ok(%{status: status, body: body}, name),
    do: raise("the storage answered #{status} for #{name}: #{String.slice(body, 0, 200)}")
end
