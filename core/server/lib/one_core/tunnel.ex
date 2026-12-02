defmodule OneCore.Tunnel do
  @moduledoc """
  A network server's connector to its network's Cloudflare Tunnel: `cloudflared`, run for as long as the server runs,
  which passes what the network's edge sends its servers to this one's origin (`origin.rs` in `nif/one_core_iroh`).
  Every network server runs one, a replica of the same tunnel, and Cloudflare sends each request to the closest that's
  connected, and to another at once where that one goes (Cloudflare's "Deploy replicas"). The edge gives a network
  server the tunnel's token as it asks (`/presigner/tunnel`), so a server that starts joins by itself, and a machine
  keeps no secret for it. A server that isn't one of the network's own runs none: its person's computer takes no
  calls.
  """
  use GenServer
  require Logger
  alias OneCore.{Edge, Server, Servers}

  # The cloudflared it runs, for each kind of machine a network server is, with its SHA-256, from Cloudflare's
  # releases (https://github.com/cloudflare/cloudflared/releases).
  @version "2025.11.1"
  @builds %{
    "x86_64" => {"cloudflared-linux-amd64", "991dffd8889ee9f0147b6b48933da9e4407e68ea8c6d984f55fa2d3db4bb431d"},
    "aarch64" => {"cloudflared-linux-arm64", "9979dc152097a29b6de4d1ef13e2f1821c67a6f096f88cc18f0fd25106305d3a"}
  }

  # How long it waits before starting one that ended again, in milliseconds.
  @again 5_000

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @impl true
  def init(nil) do
    if Application.get_env(:one_core, :address) && Servers.network?(Server.key()) && Server.origin() > 0,
      do: {:ok, nil, {:continue, :run}},
      else: :ignore
  end

  @impl true
  def handle_continue(:run, nil), do: {:noreply, run()}

  @impl true
  def handle_info({port, {:data, {_, line}}}, port) do
    Logger.debug("cloudflared: #{line}")
    {:noreply, port}
  end

  def handle_info({port, {:exit_status, status}}, port) do
    Logger.warning("cloudflared ended (#{status}), so it's started again in #{div(@again, 1000)} s")
    Process.send_after(self(), :run, @again)
    {:noreply, nil}
  end

  def handle_info(:run, nil), do: {:noreply, run()}
  def handle_info(_, state), do: {:noreply, state}

  # A port's program isn't stopped as the server is, only its input closed, which cloudflared doesn't read: so `sh`
  # runs it and stops it as its input closes, or ends as it does. A replica left running after its server stopped
  # would still be sent requests, and answer each that nothing's there.
  @runs ~S(exec 3<&0; "$0" "$@" </dev/null & child=$!; { read _ <&3; kill $child; } & wait $child)

  # A network on this machine has no tunnel: its edge reaches the server's origin itself (`tooling/network`).
  defp run do
    %{"token" => token, "secret" => secret} = tunnel()
    Server.admit(secret)
    if local?(), do: :local, else: connect(token)
  rescue
    error ->
      Logger.warning("Couldn't run cloudflared, so it's tried again in #{div(@again, 1000)} s: #{Exception.message(error)}")
      Process.send_after(self(), :run, @again)
      nil
  end

  defp local?, do: URI.parse(Application.fetch_env!(:one_core, :address)).host in ["localhost", "127.0.0.1"]

  defp connect(token) do
    program = program()
    url = "http://127.0.0.1:#{Server.origin()}"

    Port.open({:spawn_executable, System.find_executable("sh")}, [
      :binary,
      :exit_status,
      :stderr_to_stdout,
      line: 4096,
      args: ["-c", @runs, program, "tunnel", "--no-autoupdate", "--loglevel", "warn", "run", "--url", url],
      env: [{~c"TUNNEL_TOKEN", String.to_charlist(token)}]
    ])
  end

  # The tunnel's token and the origin secret, as the edge gives them to one of the network's servers.
  defp tunnel do
    path = "/presigner/tunnel"
    response = Edge.send!(method: :post, url: Application.fetch_env!(:one_core, :address) <> path, body: "", headers: Edge.signed(path, ""))
    if response.status != 200, do: raise("the edge didn't give the tunnel's token (#{response.status}): #{inspect(response.body)}")
    response.body
  end

  # cloudflared, kept in the server's home by its version, fetched once.
  defp program do
    arch = :erlang.system_info(:system_architecture) |> to_string() |> String.split("-") |> hd()
    {name, sha256} = Map.fetch!(@builds, arch)
    path = Path.join([Path.dirname(Server.key_file()), "cloudflared", @version])

    unless File.exists?(path) do
      url = "https://github.com/cloudflare/cloudflared/releases/download/#{@version}/#{name}"
      body = Req.get!(url, retry: :transient).body
      if Base.encode16(:crypto.hash(:sha256, body), case: :lower) != sha256, do: raise("#{url} isn't the cloudflared it should be")
      File.mkdir_p!(Path.dirname(path))
      File.write!(path <> ".part", body)
      File.chmod!(path <> ".part", 0o755)
      File.rename!(path <> ".part", path)
    end

    path
  end
end
