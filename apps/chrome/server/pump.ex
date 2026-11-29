defmodule Chrome.Pump do
  @moduledoc """
  Joins two sockets: what one receives the other sends, until either ends. A browser behind the wall reaches this
  server only by unix sockets (`Sandbox.relay/0`), and the Playwright MCP server that drives it by a port, so a port of
  this machine's own is joined to a unix socket, as the relay does inside the wall.
  """

  @doc "Passes bytes between `a` and `b` until either side ends, then closes both."
  def join(a, b) do
    me = self()
    one = spawn_link(fn -> copy(a, b, me) end)
    two = spawn_link(fn -> copy(b, a, me) end)
    receive do: (:done -> :ok)
    Process.unlink(one)
    Process.unlink(two)
    Process.exit(one, :kill)
    Process.exit(two, :kill)
    close(a)
    close(b)
  end

  @doc """
  Closes a socket. Closing one of Windows' socket backend that's still connecting crashes OTP 29's `gen_tcp_socket`
  (`handle_close` doesn't take `{:error, :enotsock}`, as the socket's gone already): the socket is closed either way,
  so the caller carries on.
  """
  def close(socket) do
    :gen_tcp.close(socket)
  catch
    :exit, _ -> :ok
  end

  defp copy(from, to, parent) do
    with {:ok, data} <- :gen_tcp.recv(from, 0),
         :ok <- :gen_tcp.send(to, data) do
      copy(from, to, parent)
    else
      _ -> send(parent, :done)
    end
  end

  @doc """
  Listens on a port of this machine's own loopback, a free one, and joins each connection to the unix socket
  `socket`. Gives `{port, listener}`, the listener linked to the caller, which it goes with.
  """
  def listen(socket) do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false, packet: :raw, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listener)
    {port, spawn_link(fn -> accept(listener, socket) end)}
  end

  defp accept(listener, socket) do
    {:ok, client} = :gen_tcp.accept(listener)

    pid =
      spawn(fn ->
        receive do
          :go ->
            case connect(socket) do
              {:ok, upstream} -> join(client, upstream)
              {:error, _} -> close(client)
            end
        end
      end)

    :ok = :gen_tcp.controlling_process(client, pid)
    send(pid, :go)
    accept(listener, socket)
  end

  @doc """
  Listens on the unix socket `socket`, for `Chrome.Gate` and every other that serves one. Windows' Erlang has unix sockets
  only through its `socket` backend, where Unix has them in the default one (and the option goes first: later, it's
  ignored): that's the one thing about the machine this is told by.
  """
  def listen_unix(socket), do: :gen_tcp.listen(0, backend() ++ [:binary, active: false, packet: :raw, ifaddr: {:local, to_charlist(socket)}])

  @doc "Connects to the unix socket `socket`, which a client of the `socket` backend must say has no address of its own."
  def connect(socket) do
    own = if backend() == [], do: [], else: [ifaddr: {:local, <<>>}]
    :gen_tcp.connect({:local, to_charlist(socket)}, 0, backend() ++ own ++ [:binary, active: false, packet: :raw])
  end

  defp backend, do: if(match?({:win32, _}, :os.type()), do: [inet_backend: :socket], else: [])
end
