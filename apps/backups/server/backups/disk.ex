defmodule Backups.Disk do
  @moduledoc """
  A folder on the machine it runs on, as on a disk plugged in there, that backups go to. It holds nothing between
  calls: each is told the folder. What's written is written beside its name and then given it, so a name holds a
  whole object or nothing.
  """
  use GenServer
  @behaviour OneCore.Service

  @impl OneCore.Service
  def called, do: "Backups to a disk"

  @impl OneCore.Service
  def needs,
    do: "A folder on this machine to back up to, as on a disk plugged into it, which whoever runs the server may write"

  @impl GenServer
  def init(_), do: {:ok, nil}

  def put(_service, folder, name, data) do
    file = file(folder, name)
    File.mkdir_p!(Path.dirname(file))
    writing = file <> ".writing"
    File.write!(writing, Base.decode64!(data))
    File.rename!(writing, file)
    "ok"
  end

  @doc """
  Writes `data` at byte `at` of what's being written as `name`, a part of it sent in a call of its own, and gives it
  that name once it's `done`. The first part starts it again, so one cut short is written again whole.
  """
  def write(_service, folder, name, at, data, done) do
    file = file(folder, name)
    File.mkdir_p!(Path.dirname(file))
    writing = file <> ".writing"
    modes = if at == 0, do: [:write, :binary], else: [:read, :write, :binary]
    File.open!(writing, modes, fn opened -> :ok = :file.pwrite(opened, at, Base.decode64!(data)) end)
    if done, do: File.rename!(writing, file)
    "ok"
  end

  @doc "The size and SHA-256 digest of what's at `name`, hashed a part at a time, or `nil`."
  def digest(_service, folder, name) do
    file = file(folder, name)
    if File.exists?(file), do: [File.stat!(file).size, Backups.Run.digest_file(file)]
  end

  def get(_service, folder, name) do
    case File.read(file(folder, name)) do
      {:ok, data} -> Base.encode64(data)
      {:error, :enoent} -> nil
    end
  end

  def remove(_service, folder, name) do
    File.rm(file(folder, name))
    "ok"
  end

  def list(_service, folder, prefix) do
    Path.wildcard(Path.join(folder, "**"))
    |> Enum.filter(&File.regular?/1)
    |> Enum.map(&Path.relative_to(&1, folder))
    |> Enum.filter(&(String.starts_with?(&1, prefix) and not String.ends_with?(&1, ".writing")))
    |> Enum.sort()
    |> Enum.map(&[&1, File.stat!(Path.join(folder, &1), time: :posix).mtime * 1000])
  end

  # A name is the backup's own, so it stays inside the folder.
  defp file(folder, name) do
    if Path.type(folder) != :absolute or ".." in Path.split(name), do: raise("#{name} isn't in #{folder}")
    Path.join(folder, name)
  end
end
