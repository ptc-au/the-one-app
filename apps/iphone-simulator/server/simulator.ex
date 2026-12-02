defmodule IphoneSimulator.Simulator do
  @moduledoc """
  Where each simulator is in its life, on a network server, while its Mac does each step (`IphoneSimulator.Mac`).

  Each simulator is in one state, which changes only as `@steps` says, and every app watching is told as it does:
  `stopped`, `starting` (its `step`: `booting` iOS, then `connecting` idb to its screen), `running`, `stopping`,
  `removing`, and `gone` once Xcode no longer has it. Running, stopped and gone are what its Mac's simctl says;
  starting, stopping and removing, and why a start failed, are kept here while a call is under way. A step that
  isn't one, such as Start while it's stopping, is refused saying why.
  """
  use GenServer
  @behaviour OneCore.Service

  # A simulator's states, by the state it's in and what happens, as the moduledoc says. `fail` is a start that
  # couldn't finish, `stopped` a stop that's over, however it went.
  @steps %{
    {"stopped", "start"} => "starting",
    {"starting", "started"} => "running",
    {"starting", "fail"} => "stopped",
    {"starting", "stop"} => "stopping",
    {"running", "stop"} => "stopping",
    {"stopping", "stop"} => "stopping",
    {"stopped", "stop"} => "stopped",
    {"stopping", "started"} => "stopping",
    {"stopping", "fail"} => "stopping",
    {"stopped", "fail"} => "stopped",
    {"stopping", "stopped"} => "stopped",
    {"stopped", "stopped"} => "stopped",
    {"stopped", "remove"} => "removing",
    {"starting", "remove"} => "removing",
    {"running", "remove"} => "removing",
    {"stopping", "remove"} => "removing",
    {"gone", "remove"} => "removing",
    {"removing", "removed"} => "stopped",
    {"removing", "fail"} => "stopped"
  }
  # The states kept here, as simctl can't say them.
  @kept ~w(starting stopping removing)

  # Those in a state of `@kept`, or stopped with why a start failed, by their Mac's device key and udid,
  # "<key>/<udid>", each as %{"state", "step", "why"}.
  defstruct simulators: %{}

  @impl OneCore.Service
  def called, do: "iPhone Simulator's simulators"

  @impl OneCore.Service
  def os, do: ["linux", "darwin"]

  @impl OneCore.Service
  def needs do
    "A network server, which keeps where each simulator is in its life. The simulators run on its people's Macs, " <>
      "each asked through the One App open there: Apple silicon, macOS 15 or later, Xcode 26 or later with an iOS " <>
      "runtime, and uv, about 2 GB of memory each while one runs."
  end

  @impl GenServer
  def init(_), do: {:ok, %__MODULE__{}}

  # Each version's module has a name of its own, so its struct is taken by its fields. A version before this one
  # kept nothing (`nil`).
  @impl GenServer
  def code_change(_old, %_{} = data, _extra), do: {:ok, struct(__MODULE__, Map.from_struct(data))}
  def code_change(_old, _data, _extra), do: {:error, "kept nothing to carry on with"}

  @doc """
  Takes the simulator `id` (`"<its Mac's key>/<udid>"`) one step, `event` by `@steps` or `nil` for none, with
  `changes` (`"step"`, `"why"`), from `was`, the state its Mac says, where none is kept here. Gives its state.
  """
  def step(service, id, was, event, changes) do
    case GenServer.call(service, {:step, id, was, event, changes}, 30_000) do
      {:ok, to} -> to
      {:error, why} -> raise OneCore.Call.Refused, why
    end
  end

  @doc "What's kept here, by id, as `step/5` keeps it."
  def kept(service), do: GenServer.call(service, :kept)

  @impl GenServer
  def handle_call({:step, id, was, event, changes}, _from, data) do
    case next(data.simulators, id, was, event, changes) do
      {:ok, to, simulators} ->
        if event || simulators != data.simulators, do: OneCore.Service.changed(self())
        {:reply, {:ok, to}, %{data | simulators: simulators}}

      refused ->
        {:reply, refused, data}
    end
  end

  def handle_call(:kept, _from, data), do: {:reply, data.simulators, data}

  @doc false
  # The step itself, as a plain function: what's kept, the step, and what's kept after, or why it's refused.
  def next(simulators, id, was, event, changes) do
    kept = simulators[id]
    was = (kept && kept["state"]) || was

    case if(event, do: @steps[{was, event}], else: was) do
      nil ->
        {:error, refused(was, event)}

      to ->
        # Why a start failed is kept until the next step, and only for one that was starting.
        why = if event == "fail" and was == "starting", do: changes["why"]
        step = if to == "starting", do: changes["step"] || (kept && kept["step"])

        simulators =
          if to in @kept or why,
            do: Map.put(simulators, id, %{"state" => to, "step" => step, "why" => why}),
            else: Map.delete(simulators, id)

        {:ok, to, simulators}
    end
  end

  defp refused("starting", "start"), do: "It's starting already."
  defp refused("running", "start"), do: "It's running already."
  defp refused("stopping", "start"), do: "It's still stopping. Start it once it's stopped.\n\n`list` says when it is."
  defp refused("removing", _), do: "It's being removed."
  defp refused("gone", _), do: "It's gone from Xcode, deleted outside the One App. `remove` takes it off the list."
  defp refused(state, event), do: "It can't #{event} while it's #{state}."
end
