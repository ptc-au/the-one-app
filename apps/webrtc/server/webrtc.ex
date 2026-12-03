defmodule WebRTC do
  @moduledoc """
  WebRTC: what an app needs to stream something to a person's app as live video, a screen most of all. It hands
  out ICE servers for one stream: TURN credentials of Cloudflare Realtime's, made with the network's TURN key, its ID
  and API token in the server's environment (`CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_KEY_API_TOKEN`), which its
  secrets manager gives it.

  A stream's two ends reach each other only through TURN (`iceTransportPolicy: "relay"`), so neither learns the
  other's addresses, and every network can reach Cloudflare's. Signalling is the streaming app's own: its tool
  takes the app's SDP offer, whole, with its candidates, and answers with its end's SDP answer, as WHEP does, so a
  stream is two tool calls (`ice_servers`, then the offer) and needs nothing pushed.

  It drives Cloudflare Realtime's SFU too, with the SFU app's ID and token, in the environment as
  `CLOUDFLARE_SFU_APP_ID` and `CLOUDFLARE_SFU_APP_TOKEN`: a session, its tracks, renegotiation and closing, for a stream the SFU carries. The app's code
  drives it session by session, with the SDP offers and answers its own end makes, as Cloudflare's client does.

  The sender is this app's program, `server/bin/stream/`, one for every kind of screen: `sender` gives where each
  kind of machine's build is published, which the streaming app's code on that machine downloads once, checks and
  runs. Its `src/main.rs` says what it takes.

  Only an app gets them: it's the app that knows who may see what it streams.
  """
  @behaviour OneCore.App
  alias OneCore.Call

  # Each key's fields, by the environment variables that give them.
  @turn %{"key_id" => "CLOUDFLARE_TURN_KEY_ID", "api_token" => "CLOUDFLARE_TURN_KEY_API_TOKEN"}
  @sfu %{"app_id" => "CLOUDFLARE_SFU_APP_ID", "app_token" => "CLOUDFLARE_SFU_APP_TOKEN"}
  # How long a stream's credentials last. A stream that outlives them loses its relay, and its app connects again.
  @ttl 4 * 3600

  @impl true
  def icon, do: "icon.svg"

  # It keeps nothing of anyone's and uses its servers' keys: so it runs on theirs, for whoever asks, as the network's
  # own apps do.
  @impl true
  def own, do: :network

  # 0.48.58 is the first server that reads `environment/0`; an older one has no such callback.
  @impl true
  def requires, do: %{"core" => ">= 0.48.58"}

  # A server says at start which of these its env file lacks (`OneCore.Apps.missing_environment/0`), where a stream
  # would say only when it asks.
  @impl true
  def environment do
    Map.new(Map.values(@turn), &{&1, "to give a stream TURN credentials"})
    |> Map.merge(Map.new(Map.values(@sfu), &{&1, "to carry a stream by the SFU"}))
  end

  @impl true
  def tools do
    session = %{type: "string", description: "The session's id, as `sfu_session` answered"}

    offer = %{
      type: "object",
      description: "The SDP offer the app's end makes",
      properties: %{type: %{type: "string", enum: ["offer"]}, sdp: %{type: "string"}},
      required: ["type", "sdp"]
    }

    answer = %{
      type: "object",
      description: "The SDP answer the app's end makes to the SFU's offer",
      properties: %{type: %{type: "string", enum: ["answer"]}, sdp: %{type: "string"}},
      required: ["type", "sdp"]
    }

    reply = %{
      type: ["object", "null"],
      description: "Cloudflare's SDP, where it sent one: an answer to apply, or an offer to answer",
      properties: %{type: %{type: "string", enum: ~w(answer offer)}, sdp: %{type: "string"}}
    }

    track = %{
      type: "object",
      description:
        "A track to add: this end's (`location: local`, by `mid`) or another session's (`location: remote`, by `sessionId` and `trackName`)",
      properties: %{
        location: %{type: "string", enum: ~w(local remote)},
        mid: %{type: "string", description: "Its transceiver's mid, or #<trackName> for an existing one"},
        trackName: %{type: "string"},
        sessionId: %{type: "string", description: "The session that publishes it, for a remote track"}
      }
    }

    closing = %{
      type: "object",
      description: "A track to close, by the mid of its transceiver on this session",
      properties: %{mid: %{type: "string"}},
      required: ["mid"]
    }

    [
      %{
        name: "ice_servers",
        description:
          "For an app's code that streams to a person's app over WebRTC: ICE servers for one stream, TURN only, as RTCPeerConnection takes them (`iceServers`), good for #{div(@ttl, 3600)} hours. Both ends take them, with iceTransportPolicy relay. Not for a person or an agent.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            iceServers: %{
              type: "array",
              description: "As RTCPeerConnection takes them",
              items: %{
                type: "object",
                properties: %{
                  urls: %{type: "array", items: %{type: "string"}},
                  username: %{type: "string"},
                  credential: %{type: "string"}
                },
                required: ["urls"]
              }
            }
          },
          required: ["iceServers"]
        }
      },
      %{
        name: "sender",
        description:
          "For an app's code that streams to a person's app over WebRTC: the program that sends a screen, `stream <file>`, built for each kind of machine (linux-x86_64, linux-aarch64, macos-aarch64, windows-x86_64), as its `url` and `sha256`. The app's code on that machine downloads it once, checks it, and runs it with the viewer's offer, the ICE servers and its screen's source. Not for a person or an agent.",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          description: "By kind of machine",
          additionalProperties: %{
            type: "object",
            properties: %{url: %{type: "string"}, sha256: %{type: "string"}},
            required: ["url", "sha256"]
          }
        }
      },
      %{
        name: "sfu_session",
        description:
          "For an app's code that streams over WebRTC through Cloudflare Realtime's SFU: a new session, as `sessionId`. The page's SDP offer goes with the tracks, `sfu_tracks`. The app's code drives the session with the other SFU tools. Not for a person or an agent.",
        inputs: %{type: "object"},
        outputs: %{
          type: "object",
          properties: %{
            sessionId: %{type: "string", description: "The session's id"},
            sessionDescription: reply
          },
          required: ["sessionId"]
        }
      },
      %{
        name: "sfu_tracks",
        description:
          "For an app's code using a Cloudflare Realtime SFU session: tracks added to it, each this end's (`location: local`) or another session's (`location: remote`), with the SDP offer its end makes where it has one. As Cloudflare answers: whether the app must renegotiate now, Cloudflare's SDP (an offer to answer with `sfu_renegotiate` when it must), and the tracks. Not for a person or an agent.",
        inputs: %{
          type: "object",
          properties: %{
            sessionId: session,
            tracks: %{type: "array", items: track, description: "The tracks to add"},
            sessionDescription: offer
          },
          required: ["sessionId", "tracks"]
        },
        outputs: %{
          type: "object",
          properties: %{
            requiresImmediateRenegotiation: %{
              type: "boolean",
              description: "Whether the app renegotiates now, with `sfu_renegotiate`"
            },
            sessionDescription: reply,
            tracks: %{
              type: "array",
              items: %{type: "object"},
              description: "As Cloudflare answered, with an `errorCode` on any it couldn't add"
            }
          }
        }
      },
      %{
        name: "sfu_renegotiate",
        description:
          "For an app's code using a Cloudflare Realtime SFU session: the answer its end makes to the SFU's offer, when `sfu_tracks` says it must renegotiate now, as Cloudflare answers. Not for a person or an agent.",
        inputs: %{
          type: "object",
          properties: %{sessionId: session, sessionDescription: answer},
          required: ["sessionId", "sessionDescription"]
        },
        outputs: %{type: "object", description: "As Cloudflare answered"}
      },
      %{
        name: "sfu_close",
        description:
          "For an app's code using a Cloudflare Realtime SFU session: tracks closed, each by its `mid`, with the SDP offer its end makes where it has one, and `force` to close them without an SDP exchange. As Cloudflare answers. Not for a person or an agent.",
        inputs: %{
          type: "object",
          properties: %{
            sessionId: session,
            tracks: %{type: "array", items: closing, description: "The tracks to close"},
            sessionDescription: offer,
            force: %{type: "boolean", description: "Close without an SDP exchange"}
          },
          required: ["sessionId", "tracks"]
        },
        outputs: %{type: "object", description: "As Cloudflare answered"}
      }
    ]
  end

  @impl true
  def call(tool, _inputs, %Call{caller: nil})
      when tool in ~w(ice_servers sender sfu_session sfu_tracks sfu_renegotiate sfu_close),
      do: raise("WebRTC's #{tool} is for an app's code, which knows who may see what it streams")

  # As published (`server/checksums.json`), each build named by its path.
  def call("sender", _inputs, _call) do
    for {"server/bin/stream/" <> kind, build} <- JSON.decode!(OneCore.App.file(__MODULE__, "server/checksums.json")),
        into: %{},
        do: {kind, Map.take(build, ["url", "sha256"])}
  end

  def call("ice_servers", _inputs, _call) do
    request = %{
      "method" => "POST",
      "url" => "https://rtc.live.cloudflare.com/v1/turn/keys/{{key_id}}/credentials/generate-ice-servers",
      "headers" => %{"authorization" => "Bearer {{api_token}}", "content-type" => "application/json"},
      "body" => JSON.encode!(%{ttl: @ttl})
    }

    case fetch(request, @turn, "Live video") do
      %{"status" => 201, "body" => body} -> %{"iceServers" => turn(JSON.decode!(body)["iceServers"])}
      %{"status" => status, "body" => body} -> raise "Cloudflare refused the network's TURN key (#{status}), so live video can't connect.\n\n#{body}"
    end
  end

  def call("sfu_session", _inputs, _call), do: sfu("POST", "/sessions/new", %{}, "new session")

  def call("sfu_tracks", inputs, _call) do
    session = session!(inputs["sessionId"])

    sfu("POST", "/sessions/#{session}/tracks/new", sent(inputs, ~w(tracks sessionDescription)), "new tracks")
  end

  def call("sfu_renegotiate", inputs, _call) do
    session = session!(inputs["sessionId"])

    sfu("PUT", "/sessions/#{session}/renegotiate", sent(inputs, ~w(sessionDescription)), "renegotiation")
  end

  def call("sfu_close", inputs, _call) do
    session = session!(inputs["sessionId"])

    sfu(
      "PUT",
      "/sessions/#{session}/tracks/close",
      sent(inputs, ~w(tracks sessionDescription force)),
      "closing tracks"
    )
  end

  # Cloudflare Realtime's SFU, which a stream's app drives session by session, with its own key.
  defp sfu(method, path, body, what) do
    # Cloudflare's `sessions/new` takes no body, and refuses `{}` ("Body JSON validation error:
    # sessionDescription", 400): a session is made first, and its tracks' offer goes with `tracks/new`.
    request = %{
      "method" => method,
      "url" => "https://rtc.live.cloudflare.com/v1/apps/{{app_id}}" <> path,
      "headers" => %{"authorization" => "Bearer {{app_token}}", "content-type" => "application/json"}
    }

    request = if body == %{}, do: request, else: Map.put(request, "body", JSON.encode!(body))

    case fetch(request, @sfu, "Live voice") do
      %{"status" => status, "body" => body} when status in 200..299 ->
        answered(body)

      %{"status" => status, "body" => body} ->
        raise "Cloudflare refused the SFU's #{what} (#{status}), so live voice can't connect.\n\n#{body}"
    end
  end

  # What a tool sends: the fields it was given, the ones left out left out.
  defp sent(inputs, fields) do
    inputs |> Map.take(fields) |> Map.reject(fn {_field, value} -> is_nil(value) end)
  end

  # A session's id goes in a URL, so only what an id is.
  defp session!(session) do
    if is_binary(session) and session =~ ~r/\A[A-Za-z0-9_-]+\z/,
      do: session,
      else: raise("An SFU session's id is letters, digits, dashes and underscores, as `sfu_session` answered.")
  end

  defp answered(""), do: %{}
  defp answered(body), do: JSON.decode!(body)

  # A request to Cloudflare with a key's fields, `{{field}}` in its URL and headers, from the server's environment.
  # Without them there's nothing to ask Cloudflare, and what a person reads says who can add them.
  defp fetch(request, key, what) do
    given = Map.new(key, fn {field, name} -> {field, System.get_env(name)} end)

    if missing = Enum.find_value(key, fn {field, name} -> if(!given[field], do: name) end) do
      raise "#{what} needs a Cloudflare key, and this server has no #{missing} in its environment, which the network's owners add to its servers' env file."
    end

    fill = fn text -> Regex.replace(~r/\{\{(\w+)\}\}/, text, fn _all, field -> given[field] end) end
    headers = for {name, value} <- request["headers"], do: {name, fill.(value)}
    method = request["method"] |> String.downcase() |> String.to_existing_atom()
    sent = Req.request!(method: method, url: fill.(request["url"]), headers: headers, body: request["body"], decode_body: false, retry: false)
    %{"status" => sent.status, "body" => sent.body}
  end

  # TURN over UDP, over TCP, and over TLS on 443 where only that gets out: each a way to the same relay, which an end
  # gathers through before it answers. The others' ports, and STUN, which is no use to a relay, are left out.
  defp turn(servers) do
    for server <- servers,
        urls = Enum.filter(List.wrap(server["urls"]), &(&1 =~ ~r/^turn:.*:3478\?transport=(udp|tcp)$|^turns:.*:443\?transport=tcp$/)),
        urls != [],
        do: Map.put(server, "urls", urls)
  end
end
