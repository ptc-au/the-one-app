defmodule OneCore.Devices do
  @moduledoc """
  The devices an app's tools act on for whoever a call is for: their own devices whose app is watching this server and
  that answer the app's tools of the device's own (`client::DeviceTools`), each picked by the name it gives itself
  (its `about`), and asked a tool as MCP's `tools/call` (`OneCore.Server.ask_device/3`). A device answers only a server
  acting for its person, and a call is only ever for its own person's devices.
  """
  alias OneCore.{Call, Hooks, Server}

  @doc """
  The caller's devices that are watching this server and answer `app`'s `about`, each as `%{key, name, os}` with what
  else its `about` says, in the order they're listed: each is asked what it is, together, and one that doesn't answer
  in time, as a phone, has none.
  """
  def mine(call, app), do: named(answers(call, app))

  defp named(answers) do
    Enum.flat_map(answers, fn
      {key, {:ok, %{"name" => name} = about}} -> [Map.merge(%{key: key, name: name, os: about["os"]}, Map.drop(about, ["name", "os"]))]
      _ -> []
    end)
  end

  defp answers(%Call{subject: subject} = call, app) do
    signed = (Call.client(call) || %{})["signed"]

    Server.devices()
    |> Enum.filter(&(Hooks.whose(&1) == subject))
    |> Task.async_stream(&{&1, ask(&1, app, "about", %{}, signed)}, timeout: 5_000, on_timeout: :kill_task)
    |> Enum.flat_map(fn
      {:ok, answer} -> [answer]
      _ -> []
    end)
  end

  @doc """
  The caller's device called `name`, any case, or the first of `mine/2` for none named. Refused where none answers,
  saying why each it asked didn't, as one does for a call its person didn't sign (`client::signed`).
  """
  def pick(call, app, name) do
    answers = answers(call, app)
    devices = named(answers)
    found = if name, do: Enum.find(devices, &(String.downcase(&1.name) == String.downcase(name))), else: List.first(devices)
    whys = for {_, {:error, why}} <- answers, uniq: true, do: why

    found ||
      raise Call.Refused,
            if(devices == [],
              do: "None of your devices with the One App open answered#{if whys != [], do: ": " <> Enum.join(whys, "; ")}.",
              else: "None of your devices that answered is called #{name}: they're #{Enum.map_join(devices, ", ", & &1.name)}."
            )
  end

  @doc """
  What the device whose key is `key` answers `app`'s `tool` with, for whoever `call`'s actor is (`by`): its structured
  result, or refused with why it couldn't, the device's name first. A device's tool says what it couldn't do as `{"error": why}`.
  """
  def ask!(call, %{key: key, name: name}, app, tool, arguments) do
    case ask(key, app, tool, Map.put(arguments, :by, call.actor), (Call.client(call) || %{})["signed"]) do
      {:ok, %{"error" => why}} -> raise Call.Refused, why
      {:ok, result} -> result
      {:error, why} -> raise Call.Refused, "#{name}: #{why}"
    end
  end

  @doc """
  Asks the device whose key is `key` `app`'s `tool` with `arguments`, for the call its person's device `signed`
  (`OneCore.Call.client/1`), which the device checks it against (`client::signed`): `{:ok, structured result}` or
  `{:error, why}`. What nobody asked for at that moment, as a scheduled job's, has none, and is done only where its
  person granted it.
  """
  def ask(key, app, tool, arguments, signed \\ nil) do
    params = %{name: "#{app}_#{tool}", arguments: arguments}
    params = if signed, do: Map.put(params, :_meta, %{"one/signed" => signed}), else: params

    # It says how long its call's caller has left to wait, as gRPC propagates a deadline (`OneCore.Call.Deadline`), so
    # the device drops it then rather than run it for nobody, as Computer Use's queued screenshots ran (2 Dec).
    params =
      with until when is_integer(until) <- OneCore.Call.State.until(),
           do: Map.update(params, :_meta, %{timeout: left(until)}, &Map.put(&1, :timeout, left(until))),
           else: (_ -> params)

    request = JSON.encode!(%{jsonrpc: "2.0", id: 1, method: "tools/call", params: params})

    case Server.ask_device(key, request, wake: false) do
      {:ok, answer} ->
        case JSON.decode(answer) do
          {:ok, %{"result" => %{"structuredContent" => result}}} -> {:ok, result}
          {:ok, %{"result" => %{"content" => [%{"text" => why} | _]}}} -> {:error, why}
          {:ok, %{"error" => %{"message" => why}}} -> {:error, why}
          _ -> {:error, "its app answered what isn't a tool's result"}
        end

      :unreachable -> {:error, "its app isn't running, or didn't answer"}
      :stopped -> {:error, "its app went away before it answered, so it may or may not have done it"}
    end
  end

  defp left(until), do: OneCore.Call.Deadline.left(until, System.monotonic_time(:millisecond), OneCore.Writes.awaited())
end
