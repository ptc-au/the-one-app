defmodule Chrome.Gate do
  @moduledoc """
  The web a browser behind the wall reaches: an HTTP proxy that listens on a unix socket, which Chrome's
  `--proxy-server` reaches through the wall's relay (`Sandbox.relay/0`), as the wall gives the browser no network.

  It allows the public internet and nothing else: not this machine, the networks it's on, or this network's own
  servers. A request names a host. The gate resolves it once, refuses it if any address it has is one that isn't
  public (loopback, private, link-local, carrier-grade NAT, documentation, multicast and the rest that aren't the
  internet's: `public?/1`), and connects to the address it checked, never the name again, so a name that answers
  differently the next time (DNS rebinding) reaches nothing it didn't pass. The network's own address is refused by
  its name, as a page of it is the servers'. Each host it lets through or refuses is in the debug log (`Logger`).
  """
  require Logger
  import Bitwise

  @head_limit 65_536

  @doc """
  Starts the gate on the unix socket `socket`, linked to the caller, for the browser `label`: it goes with the caller.
  """
  def start_link(socket, label) do
    File.rm(socket)
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false, packet: :raw, ifaddr: {:local, socket}])
    {:ok, spawn_link(fn -> accept(listener, label) end)}
  end

  defp accept(listener, label) do
    {:ok, client} = :gen_tcp.accept(listener)
    pid = spawn(fn -> receive do: (:go -> serve(client, label)) end)
    :ok = :gen_tcp.controlling_process(client, pid)
    send(pid, :go)
    accept(listener, label)
  end

  defp serve(client, label) do
    with {:ok, head, rest} <- head(client, ""),
         {:ok, method, target, version, headers} <- request(head),
         {:ok, host, port, forward} <- destination(method, target, version, headers),
         {:ok, upstream} <- reach(host, port, label) do
      case forward do
        :tunnel ->
          :gen_tcp.send(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
          if rest != "", do: :gen_tcp.send(upstream, rest)

        {:request, rewritten} ->
          :gen_tcp.send(upstream, [rewritten, rest])
      end

      pump(client, upstream)
    else
      {:refused, why} -> :gen_tcp.send(client, "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n#{why}\n")
      {:error, _} -> :gen_tcp.send(client, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
      _ -> :gen_tcp.send(client, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
    end

    :gen_tcp.close(client)
  end

  # A request's head: what's read up to its blank line, and what came after it.
  defp head(socket, so_far) do
    case :binary.split(so_far, "\r\n\r\n") do
      [head, rest] ->
        {:ok, head, rest}

      _ when byte_size(so_far) > @head_limit ->
        :error

      _ ->
        with {:ok, more} <- :gen_tcp.recv(socket, 0, 15_000), do: head(socket, so_far <> more)
    end
  end

  defp request(head) do
    [line | headers] = String.split(head, "\r\n")

    case String.split(line, " ") do
      [method, target, "HTTP/1." <> _ = version] -> {:ok, method, target, version, headers}
      _ -> :error
    end
  end

  # Where a request goes: a CONNECT is a tunnel to its host and port; any other, which Chrome sends to a proxy in
  # absolute form, is sent on to its host in the form the host reads, to be closed after its answer.
  defp destination("CONNECT", target, _version, _headers) do
    with {host, port} <- host_port(target, nil), do: {:ok, host, port || 443, :tunnel}
  end

  defp destination(method, "http://" <> rest, version, headers) do
    [authority | path] = String.split(rest, "/", parts: 2)

    with {host, port} <- host_port(authority, 80) do
      kept = Enum.reject(headers, &(String.downcase(&1) =~ ~r/\A(proxy-connection|connection|keep-alive):/))
      request = Enum.join(["#{method} /#{List.first(path, "")} #{version}" | kept] ++ ["Connection: close", "", ""], "\r\n")
      {:ok, host, port, {:request, request}}
    end
  end

  defp destination(_method, _target, _version, _headers), do: :error

  defp host_port("[" <> rest, default) do
    case String.split(rest, "]", parts: 2) do
      [host, ""] -> {host, default}
      [host, ":" <> port] -> port(host, port)
      _ -> :error
    end
  end

  defp host_port(authority, default) do
    case String.split(authority, ":") do
      [host] -> {host, default}
      [host, port] -> port(host, port)
      _ -> :error
    end
  end

  defp port(host, port) do
    case Integer.parse(port) do
      {number, ""} when number in 1..65_535 -> {host, number}
      _ -> :error
    end
  end

  # Resolves the host once and connects to an address that was checked.
  defp reach(host, port, label) do
    with :ok <- allowed(host),
         {:ok, addresses} <- resolve(host),
         [] <- Enum.reject(addresses, &public?/1),
         {:ok, upstream} <- connect(addresses, port) do
      Logger.debug("Chrome #{label} reached #{host}:#{port}")
      {:ok, upstream}
    else
      {:refused, why} ->
        Logger.debug("Chrome #{label} was refused #{host}:#{port}: #{why}")
        {:refused, why}

      [_ | _] = private ->
        why = "#{host} is #{:inet.ntoa(hd(private))}, which isn't on the public internet"
        Logger.debug("Chrome #{label} was refused #{host}:#{port}: #{why}")
        {:refused, why}

      _ ->
        Logger.debug("Chrome #{label} couldn't reach #{host}:#{port}")
        {:error, host}
    end
  end

  # The network's own address, by its name.
  defp allowed(host) do
    own = with at when is_binary(at) <- Application.get_env(:one_core, :address), do: URI.parse(at).host
    host = host |> String.trim_trailing(".") |> String.downcase()

    if is_binary(own) and (host == String.downcase(own) or String.ends_with?(host, "." <> String.downcase(own))),
      do: {:refused, "#{host} is this network's own address"},
      else: :ok
  end

  defp resolve(host) do
    case :inet.parse_address(String.to_charlist(host)) do
      {:ok, address} ->
        {:ok, [address]}

      {:error, _} ->
        addresses = for family <- [:inet, :inet6], {:ok, found} <- [:inet.getaddrs(String.to_charlist(host), family)], address <- found, do: address
        if addresses == [], do: :error, else: {:ok, addresses}
    end
  end

  defp connect([], _port), do: :error

  defp connect([address | more], port) do
    case :gen_tcp.connect(address, port, [:binary, active: false, packet: :raw], 10_000) do
      {:ok, upstream} -> {:ok, upstream}
      {:error, _} -> connect(more, port)
    end
  end

  @doc "Whether an address is on the public internet: not one of the ranges below, which are this machine's or a network's own."
  def public?({a, b, c, d}) do
    not (a == 0 or a == 10 or a == 127 or a >= 224 or
           (a == 100 and b in 64..127) or
           (a == 169 and b == 254) or
           (a == 172 and b in 16..31) or
           (a == 192 and b == 168) or
           (a == 192 and b == 0 and c in [0, 2]) or
           (a == 198 and b in [18, 19]) or
           (a == 198 and b == 51 and c == 100) or
           (a == 203 and b == 0 and c == 113) or
           {a, b, c, d} == {255, 255, 255, 255})
  end

  # IPv4 mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96), 6to4 (2002::/16): the IPv4 address they hold decides.
  def public?({0, 0, 0, 0, 0, 0xFFFF, x, y}), do: public?(v4(x, y))
  def public?({0x64, 0xFF9B, 0, 0, 0, 0, x, y}), do: public?(v4(x, y))
  def public?({0x2002, x, y, _, _, _, _, _}), do: public?(v4(x, y))

  def public?({a, b, _, _, _, _, _, _} = address) do
    not (address == {0, 0, 0, 0, 0, 0, 0, 0} or address == {0, 0, 0, 0, 0, 0, 0, 1} or
           (a &&& 0xFE00) == 0xFC00 or (a &&& 0xFFC0) == 0xFE80 or (a &&& 0xFF00) == 0xFF00 or
           (a == 0x2001 and b == 0xDB8) or (a == 0x100 and b == 0))
  end

  defp v4(x, y), do: {x >>> 8, x &&& 255, y >>> 8, y &&& 255}

  # Passes bytes both ways until either side ends.
  defp pump(a, b) do
    me = self()
    one = spawn_link(fn -> copy(a, b, me) end)
    two = spawn_link(fn -> copy(b, a, me) end)
    receive do: (:done -> :ok)
    Process.unlink(one)
    Process.unlink(two)
    Process.exit(one, :kill)
    Process.exit(two, :kill)
    :gen_tcp.close(b)
  end

  defp copy(from, to, parent) do
    with {:ok, data} <- :gen_tcp.recv(from, 0),
         :ok <- :gen_tcp.send(to, data) do
      copy(from, to, parent)
    else
      _ -> send(parent, :done)
    end
  end
end
