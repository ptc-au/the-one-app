defmodule OneCore.Command do
  @moduledoc """
  Runs a program on this machine for at most a while, as an app's service runs adb, simctl, podman or a person's
  command. It leads a process group of its own, as every program a server starts does (`erl_child_setup` starts each
  in a session of its own), and once it takes too long the group is killed whole, so whatever it started goes too.

  It runs through `sh`, which gives it `/dev/null` (or the file it's given) as its input and another file as its
  errors', since a port reads a program's output as one stream.
  """

  @doc """
  Runs `[program | args]` for at most `timeout` seconds. Gives its exit code, -1 where it was stopped (its errors
  then end "(stopped after <timeout>s)"), and all it printed and wrote as errors, in `stdout` and `stderr`.

  Options: `env`, the variables it's given beside this server's, as `{name, value}`s, a `nil` value taking away one
  of this server's; `cd`, the folder it runs in;
  `in`, a file it's given as its input, where it reads one; `each`,
  `{fun, first}`, which is given each line it prints and what it gave for the line before, `first` for the first.
  """
  def run([program | args], timeout, options \\ []) do
    errors = Path.join(System.tmp_dir!(), "one-command-#{System.unique_integer([:positive])}")
    arguments = ["-c", ~s(exec <"$0" 2>"$1"; shift 1; exec "$@"), options[:in] || "/dev/null", errors, program | args]
    env = for {name, value} <- Keyword.get(options, :env, []), do: {String.to_charlist(name), if(value, do: String.to_charlist(value), else: false)}

    port =
      Port.open(
        {:spawn_executable, System.find_executable("sh")},
        [:binary, :exit_status, args: arguments, env: env] ++
          Enum.flat_map(options, fn
            {:env, _} -> []
            {:cd, folder} -> [cd: folder]
            {:each, _} -> [line: 16_384]
            {:in, _} -> []
            # What told a Windows server's how it gave errors, which apps' code before 2 Dec still gives.
            {:binary, _} -> []
          end)
      )

    {exit, stdout} = read(port, System.monotonic_time(:millisecond) + timeout * 1000, [], options[:each])
    stderr = with {:ok, text} <- File.read(errors), do: text, else: (_ -> "")
    File.rm(errors)
    stderr = if exit == -1, do: noted(stderr, "(stopped after #{timeout}s)"), else: stderr

    %{exit: exit, stdout: stdout, stderr: stderr}
  end

  defp noted(text, note) do
    cond do
      text == "" or String.ends_with?(text, "\n") -> text <> note
      true -> text <> "\n" <> note
    end
  end

  # Reads what it prints until it ends, or kills its group once `until` passes. Its id is asked for only then: one
  # that has ended has none.
  defp read(port, until, printed, each) do
    receive do
      {^port, {:data, {:noeol, part}}} -> read(port, until, [printed | part], each)
      {^port, {:data, {:eol, line}}} -> read(port, until, [printed, line, "\n"], with({fun, at} <- each, do: {fun, fun.(line, at)}))
      {^port, {:data, data}} -> read(port, until, [printed | data], each)
      {^port, {:exit_status, status}} -> {status, IO.iodata_to_binary(printed)}
    after
      max(0, until - System.monotonic_time(:millisecond)) ->
        kill(port)
        {-1, killed(port, printed)}
    end
  end

  # Ends what it runs with everything it started, its group. Run through `System.cmd`, as `run` would ask this of
  # itself.
  defp kill(port) do
    with {:os_pid, pid} <- Port.info(port, :os_pid), do: System.cmd("kill", ["-KILL", "--", "-#{pid}"])
  end

  # What it printed before its group was killed, read until its port ends with it, as it does at once. One the kill
  # didn't reach (it left its group) is let go after a second.
  defp killed(port, printed) do
    receive do
      {^port, {:data, {:eol, line}}} -> killed(port, [printed, line, "\n"])
      {^port, {:data, {:noeol, part}}} -> killed(port, [printed | part])
      {^port, {:data, data}} -> killed(port, [printed | data])
      {^port, {:exit_status, _}} -> IO.iodata_to_binary(printed)
    after
      1000 ->
        Port.close(port)
        IO.iodata_to_binary(printed)
    end
  end

  @doc "The end of `text`, at most `max` bytes of it, where errors usually are, saying how much was cut before."
  def clip(text, max) do
    text = String.replace_invalid(text)

    if byte_size(text) <= max do
      text
    else
      tail = String.replace_invalid(binary_part(text, byte_size(text) - max, max), "")
      "(#{byte_size(text) - byte_size(tail)} earlier bytes cut) …" <> tail
    end
  end
end
