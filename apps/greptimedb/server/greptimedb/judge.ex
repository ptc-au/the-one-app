defmodule GreptimeDB.Judge do
  @moduledoc """
  Whether an alert rule's candidate is worth waking the network's maintainer for, as a fast model through AI Gateway
  decides it (`chat_completions`), given the candidate and what it's like: the rule and what it says is normal, what's
  firing now, the candidates of the last three days and what was decided of each, and the network's own notes of what's
  known or being fixed (`alert_judge`). It answers whether to send it, the kind of problem it is, in the same words each
  time that kind comes back, and why, in a line. A rule finds candidates cheaply and broadly, and this keeps the noise
  out: a release's restarts, a device asleep, what's already firing or being fixed.

  A judge that can't be asked (no AI Gateway key, a provider that's down) sends the candidate, saying so: an alert lost
  while the network is in trouble costs more than one sent that wasn't needed.
  """
  alias OneCore.Call

  # Flash: fast and cheap enough to ask about every candidate, as Claims reads receipts with it.
  @model "google/gemini-flash-latest"

  @prompt """
  You decide whether a candidate alert from a One App network's telemetry is worth waking its maintainer for: an AI \
  agent that looks after the network and fixes what's wrong, and is interrupted by each alert it's sent. A rule found \
  the candidate cheaply and broadly, so most are noise: a release restarting servers, a person's device asleep, offline \
  or being set up, a known problem already being fixed (the notes), a level that's normal for this network, or what's \
  already firing or was sent in the last hours.

  Send it when it's trouble people using the network feel now or soon, that nobody is on yet: a server or device \
  crash-looping, the network or one of its core apps unreachable, backups or scheduled jobs not running, GreptimeDB \
  itself restarting, errors well above their normal, a new kind of error, or a kind that had stopped and is back. \
  Judge by kind, not exact text: a new error that resembles a kind sent before is that kind, and a kind whose last \
  alert resolved and that recurs is worth sending again. Don't send the same kind again while it's firing, unless it \
  has clearly got worse or spread.

  Answer only JSON: send (true or false), kind (a short name for the kind of problem, the same words each time that \
  kind comes back, e.g. "server crash loop"), and reason (one line, why, which the maintainer reads first).
  """

  @answer %{
    type: "json_schema",
    json_schema: %{
      name: "verdict",
      schema: %{
        type: "object",
        properties: %{send: %{type: "boolean"}, kind: %{type: "string"}, reason: %{type: "string"}},
        required: ["send", "kind", "reason"]
      }
    }
  }

  @doc "The model asked where the network's settings name none."
  def model, do: @model

  @doc "What the model is told where the network's settings say nothing else."
  def prompt, do: @prompt

  @doc """
  The verdict on `candidate` given `context`, with `settings` (`model`, `prompt`, `notes`, each nil for the default):
  `%{"send", "kind", "reason", "model"}`.
  """
  def ask(%Call{} = call, candidate, context, settings) do
    model = settings["model"] || @model

    request = %{
      "model" => model,
      "temperature" => 0,
      "response_format" => @answer,
      "messages" => [
        %{"role" => "system", "content" => settings["prompt"] || @prompt},
        %{
          "role" => "user",
          "content" => JSON.encode!(Map.merge(context, %{"candidate" => candidate, "notes" => settings["notes"]}))
        }
      ]
    }

    answer = Call.tool(call, "ai-gateway", "chat_completions", request)

    %{"send" => send, "kind" => kind, "reason" => reason} =
      JSON.decode!(get_in(answer, ["choices", Access.at(0), "message", "content"]))

    %{"send" => send == true, "kind" => kind, "reason" => reason, "model" => model}
  rescue
    error -> unjudged(model_of(settings), Exception.message(error))
  catch
    :exit, why -> unjudged(model_of(settings), inspect(why))
  end

  defp model_of(settings), do: settings["model"] || @model

  defp unjudged(model, why) do
    %{
      "send" => true,
      "kind" => nil,
      "reason" => "Sent unjudged: #{model} couldn't be asked (#{String.slice(why, 0, 200)})",
      "model" => model
    }
  end
end
