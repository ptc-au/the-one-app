defmodule OneCore.CodeMode do
  @moduledoc """
  Code mode's `execute` and `call` over the web, as Executor has them. `execute` runs a short script that calls tools,
  by OpenCode's interpreter in a QuickJS sandbox of the server's own (`OneCore.CodeMode.Runner`), where nothing but
  `tools` reaches the world. Each call it makes comes back here and is run as whoever asked, exactly as their MCP call would be, its
  inputs checked against what the tool takes. `call` makes one call or several at once with no script. Every client
  has both run here, `one mcp --code` too, and no device fills in a script's inputs: a secret comes from its person
  through the Vault's `request`, and what needs a device's own key is a plain tool on that device.

  A run of one script, `codemode_run`, is in one of three states, and nothing it starts outlives it:

      running ─done / cancelled / caller gone─► stopping (its calls cancelled) ─► stopped

  It runs until its script is done, with no limit on its time or its calls, as OpenCode's Core has it. It's cancelled
  as any call is (`OneCore.Call.State`): by `notifications/cancelled`, or `tasks/cancel` when it runs as an MCP task.
  Its caller going away cancels it too, unless it's a task, which outlives its caller's connection by design. Stopping,
  its runner is stopped, and every call it started that's still in flight is cancelled and awaited, so none ends after
  whoever asked was told it stopped, nor any of their processes' exits reaches whoever asked. What it gives back says
  which of its calls finished and which were cancelled. Its moves are `OneCore.CodeMode.Run`'s.
  """
  alias OneCore.Call.State
  alias OneCore.CodeMode.{Run, Runner}

  @doc """
  `call`'s answer: each of `calls` run at once by `call`, given a tool's name and inputs as `run/4`'s is, `named`
  giving the name of the tool at each path a script reaches. Each answers, in order, with its `path`, `ok`, and its
  `value` or `error`, and what isn't text of its answer, such as a picture, is MCP's content after it
  (`{:content, answer, parts}`, `OneCore.Apps.Calls.structured/1`). Raises with them all where every one failed.
  """
  def calls(calls, named, call) do
    calls
    |> List.wrap()
    |> Task.async_stream(
      fn request ->
        path = request["path"]
        name = named[path]

        if name,
          do: {path, answered(call, name, request["input"])},
          else: {path, {:error, "#{path} isn't a tool's path. search gives each exactly, as tools.gmail.search."}}
      end,
      timeout: :infinity,
      ordered: true
    )
    |> Enum.map(fn {:ok, answer} -> answer end)
    |> then(fn answers ->
      calls =
        for {path, answer} <- answers do
          case answer do
            {:ok, result} -> %{path: path, ok: true, value: value(result)}
            {:error, why} -> %{path: path, ok: false, error: why}
          end
        end

      # What isn't text of an answer, as a picture is, stays MCP's content, for whoever called to see.
      files = for {_path, {:ok, result}} <- answers, part <- result["content"], part["type"] != "text", do: part

      if Enum.all?(answers, &match?({_, {:error, _}}, &1)),
        do: raise(JSON.encode!(%{calls: calls})),
        else: {:content, %{calls: calls}, files}
    end)
  end

  @doc "A tool's path in a script, as MCP lists it: `gmail.search`, or One Core's own by its name, `deploy`."
  def path(%{_meta: %{app: app}} = tool), do: app <> "." <> String.replace_prefix(tool.name, app <> "_", "")
  def path(tool), do: tool.name

  @doc """
  Runs `code` with `tools`, each `%{name, app, description, input, output}`, and `namespaces`, what each app is for by
  its name, as this process's call (`OneCore.Call.State`). `call` runs one: given its name and inputs, it gives MCP's
  result of calling it. Gives `{:ok, text}` or `{:error, text}`: what it returned or what went wrong, with what it
  logged and which of its calls finished and which were cancelled.
  """
  def run(code, tools, namespaces, call) do
    tag = System.unique_integer()
    # The interpreter, bundled as this server's build has it (`core/runtime/codemode`).
    bundle = File.read!(Application.app_dir(:one_core, "priv/codemode.js"))
    runner = Runner.start(bundle, JSON.encode!(%{code: code, tools: tools, namespaces: namespaces}), tag)

    # What it starts is linked to it, so a run that's killed takes its calls with it, and they end as messages
    # here meanwhile, as its caller's going does.
    trapping = Process.flag(:trap_exit, true)

    try do
      listen(%Run{}, %{runner: runner, tag: tag, call: call})
    after
      Runner.stop(runner)
      Process.flag(:trap_exit, trapping)
      told(tag)
    end
  end

  # Hears what's the run's, has `OneCore.CodeMode.Run` say what it does, and does it, until it's stopped.
  defp listen(run, %{tag: tag} = shell) do
    event =
      receive do
        {:codemode, ^tag, message} -> {:runner, message}
        {ref, {result, stopped}} when is_map_key(run.calls, ref) -> {:answered, ref, result, stopped}
        {:DOWN, ref, :process, _pid, why} when is_map_key(run.calls, ref) -> {:down, ref, Exception.format_exit(why)}
        {State, :cancelled, _id} -> {:cancelled, System.monotonic_time(:millisecond), State.grace()}
        {State, :gone, id} -> {:gone, id}
        {:EXIT, from, why} -> {:exit, from, why}
      after
        Run.timeout(run, System.monotonic_time(:millisecond)) -> {:timeout, System.monotonic_time(:millisecond)}
      end

    {run, actions} = Run.step(run, event)
    done(Enum.reduce(actions, {run, nil}, &did(&1, &2, shell)), shell)
  end

  defp done({run, nil}, shell), do: listen(run, shell)
  defp done({_run, {:return, result}}, _shell), do: result
  defp done({_run, {:exit, why}}, _shell), do: exit(why)

  defp did({:start, id, name, input}, {run, last}, shell) do
    {run, []} = Run.step(run, started(shell.call, id, name, input))
    {run, last}
  end

  defp did({:reply, json}, acc, shell), do: tap(acc, fn _ -> Runner.reply(shell.runner, json) end)
  defp did(:stop_runner, acc, shell), do: tap(acc, fn _ -> Runner.stop(shell.runner) end)
  defp did({:cancel, call, why}, acc, _shell), do: tap(acc, fn _ -> State.cancel(call, why) end)
  defp did({:finish, call}, acc, _shell), do: tap(acc, fn _ -> State.finish(call) end)
  defp did({:demonitor, ref}, acc, _shell), do: tap(acc, fn _ -> Process.demonitor(ref, [:flush]) end)
  defp did({:kill, pid}, acc, _shell), do: tap(acc, fn _ -> Process.exit(pid, :kill) end)
  defp did(last, {run, nil}, _shell), do: {run, last}

  # A call the script made, run beside its others in a process of its own, as a call of its own that stopping
  # cancels. The run waits for it to begin, so it has every call's id before it can stop.
  defp started(of, id, name, input) do
    here = self()

    task =
      Task.async(fn ->
        call = State.begin()
        send(here, {__MODULE__, :began, self(), call})

        # Its answer, and whether it stopped at its cancel before its end, which its state says.
        try do
          {called(of, name, input), State.get(call)[:stopped] == true}
        after
          State.finish(call)
        end
      end)

    pid = task.pid
    call = receive do: ({__MODULE__, :began, ^pid, call} -> call)
    {:started, task.ref, pid, id, name, call}
  end

  # What a runner said as it was stopped, which nothing hears now.
  defp told(tag) do
    receive do
      {:codemode, ^tag, _} -> told(tag)
    after
      0 -> :ok
    end
  end

  # One call, as MCP answered it: what it answered as JSON (`structuredContent`). An error is what the script's call
  # throws.
  defp called(call, name, input) do
    case answered(call, name, input) do
      {:ok, result} -> %{ok: value(result)}
      {:error, why} -> %{error: why}
    end
  end

  # MCP's result of a call, as JSON has it.
  defp answered(call, name, input) do
    case call.(name, input || %{}) do
      {:ok, result} ->
        case OneCore.JSON.normalize(result) do
          %{"isError" => true, "content" => content} -> {:error, texts(content)}
          result -> {:ok, result}
        end

      {:error, _code, why} ->
        {:error, why}

      {:error, why} ->
        {:error, why}
    end
  rescue
    error -> {:error, Exception.message(error)}
  catch
    :exit, why -> {:error, Exception.format_exit(why)}
  end

  # What a call answered as JSON. A tool of a version deployed before tools said what they answer has none, so its
  # text is read: text that's JSON is that, and other text is a string.
  defp value(%{"structuredContent" => structured}), do: structured

  defp value(%{"content" => content}) do
    text = texts(content)

    case JSON.decode(text) do
      {:ok, value} -> value
      _ -> text
    end
  end

  defp texts(content), do: content |> Enum.filter(&(&1["type"] == "text")) |> Enum.map_join("\n", & &1["text"])
end
