defmodule OneCore.Server.Runs do
  @moduledoc pure: true
  @moduledoc """
  Which of a device's runs a server asks (`OneCore.Server.ask_device/3`). A device runs its app and any number of `one`
  commands, each a run of its own that offers only its own tools, and a command run from a terminal none. Those that
  answer its tools are listed (`listed/1`), and asked one at a time, as `Enum.reduce_while/3` goes, until one does it
  (`asked/2`). Checked by `core/server/checks/runs.exs`.
  """

  @doc """
  Whether the next run is asked, after one came to `outcome`, `so_far` being what the runs asked before came to. A run
  that wasn't reached did nothing, nor did one that answered it has no such tool (JSON-RPC's -32601, Method not found,
  as a `one` command answers), so the next is asked, and the outcome stays the last such answer, or `:unreachable`.
  Any other answer is the outcome, as is one that stopped after it was asked, which may have done it: asking another
  could do it twice.
  """
  def asked(:unreachable, so_far), do: {:cont, so_far}

  def asked({:ok, answer} = outcome, _so_far) do
    case JSON.decode(answer) do
      {:ok, %{"error" => %{"code" => -32601}}} -> {:cont, outcome}
      _ -> {:halt, outcome}
    end
  end

  def asked(outcome, _so_far), do: {:halt, outcome}

  @doc """
  The devices connected to the network's relay, as `%{device => [run]}`, from each connected run as `{device, run,
  tools}`: whether that run answers the device's own tools, or `nil` for a client from before 2 Dec, which doesn't
  say. A device is listed while any run of it is connected, with the runs a server asks: all but those that say they
  answer none, as a `one` command run from a terminal does.
  """
  def listed(runs) do
    Map.new(Enum.group_by(runs, &elem(&1, 0)), fn {device, runs} ->
      {device, for({_, run, tools} <- runs, tools != false, do: run)}
    end)
  end
end
