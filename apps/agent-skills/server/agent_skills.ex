defmodule AgentSkills do
  @moduledoc """
  Agent Skills: the network's skills, where agent tools read them. `files` says what each device writes into its
  home folder (`core/client/src/agent_files.rs`, in `one` on the device), which reads it as the network says it changed
  (`notifications/one/changed`), so an app deployed, updated or removed is there as soon as that's said.

  Each skill with its own folder in `skill://` is a folder here, with all its files and the skills beneath it, named
  `<network>-<its first part>`: an app's by the name it goes by, One Core's by its own. The network's name is
  its address in kebab case, so two networks' skills sit side by side. One named for the network alone lists them.
  """
  @behaviour OneCore.App

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.32.47"}

  @impl true
  def tools do
    [
      %{
        name: "files",
        read_only: true,
        background: true,
        description:
          "The skills each device writes where its agent tools read them: each skill's folder, named for the network and the app, with its files. A device reads them again as the network says they changed. `have`, the `hash` of what a device has, is answered only what's changed, as devices that asked every minute did.",
        inputs: %{
          type: "object",
          properties: %{have: %{type: "string", description: "the hash of the skills the device has"}}
        },
        outputs: %{
          type: "object",
          properties: %{
            hash: %{type: "string"},
            marker: %{type: "string", description: "What each folder's `.agent-skills` file says, which marks it as written by this"},
            skills: %{
              type: "object",
              additionalProperties: %{type: "object", additionalProperties: %{type: "string"}},
              description: "Each folder's files' text by their paths. Absent where `have` is the hash"
            }
          },
          required: ["hash"]
        }
      }
    ]
  end

  @impl true
  def call("files", inputs, call) do
    case network() do
      {:ok, network} ->
        {hash, skills} = files(call.subject, network)

        if inputs["have"] == hash,
          do: %{hash: hash},
          else: %{hash: hash, marker: marker(network), skills: skills}

      {:error, why} ->
        raise OneCore.Call.Refused, why
    end
  end

  # The skills `who` sees, as folders, and the hash of them, read again only when what's listed changes.
  defp files(who, network) do
    listed = OneCore.Skills.list(who)

    case :persistent_term.get({__MODULE__, who}, nil) do
      {^listed, found} ->
        found

      _changed ->
        skills = skills(who, network, listed)
        found = {Base.encode16(:crypto.hash(:sha256, :erlang.term_to_binary(skills, [:deterministic])), case: :lower), skills}
        :persistent_term.put({__MODULE__, who}, {listed, found})
        found
    end
  end

  defp network do
    case Application.get_env(:one_core, :address) do
      nil ->
        {:error, "this network has no address, which its skills are named by"}

      address ->
        host = URI.parse(address).host
        {:ok, %{address: host, name: kebab(host)}}
    end
  end

  # What each folder's `.agent-skills` says.
  defp marker(network) do
    "Agent Skills writes this skill for #{network.address}, from what its app says, and keeps it current. Delete this file to take the folder over.\n"
  end

  # Each skill's folder name and its files by their paths in it.
  defp skills(who, network, listed) do
    paths = for %{uri: uri} <- listed, do: path(uri)

    skills =
      for %{uri: skill, resources: resources} <- listed, %{uri: uri} <- resources, reduce: %{} do
        skills ->
          # A skill beneath another goes in that one's folder, where its files say it is.
          path = path(skill)

          top =
            Enum.min_by(
              for(p <- paths, p == path or String.starts_with?(path, p <> "/skills/"), do: p),
              &byte_size/1
            )

          folder = network.name <> "-" <> kebab(hd(String.split(top, "/")))
          file = String.replace_prefix(uri, "skill://#{top}/", "")

          case OneCore.Skills.text(who, uri) do
            {:ok, text} when is_binary(text) ->
              Map.update(skills, folder, %{file => text}, &Map.put(&1, file, text))

            _absent ->
              skills
          end
      end

    skills = for {folder, files} <- skills, into: %{}, do: {folder, named(files, folder)}
    Map.put(skills, network.name, root(network, skills))
  end

  # A skill's path in `skill://`, from its SKILL.md's address.
  defp path(uri), do: uri |> String.replace_prefix("skill://", "") |> String.replace_suffix("/SKILL.md", "")

  # An agent tool finds a skill by its folder, whose name its SKILL.md's frontmatter says.
  defp named(%{"SKILL.md" => text} = files, folder),
    do: %{files | "SKILL.md" => Regex.replace(~r/\A(---\r?\n(?:.*\r?\n)*?)name:[^\r\n]*/, text, "\\1name: #{folder}")}

  defp named(files, _folder), do: files

  defp root(network, skills) do
    listed =
      for {folder, %{"SKILL.md" => text}} <- Enum.sort(skills),
          do: "- `#{folder}`: #{description(text)}"

    %{
      "SKILL.md" => """
      ---
      name: #{network.name}
      description: #{JSON.encode!("Read before using the network of the One App at #{network.address}, by its MCP tools (<app>_<tool>) or the `one` command, and whenever the user mentions the One App or wants something done with what they keep there: their email, messages, calendar, files, devices, keys and more. It lists a skill for each of its apps.")}
      ---

      # #{network.address}

      This is a network of the One App: what one user, family or workplace keeps and makes, which you use as whoever you
      act for. Its tools are its apps', each the MCP tool `<app>_<tool>` and the command `one <app> <tool>`
      (`--help` says what it takes), and One Core's own, which add and remove apps, servers and services.

      Read an app's skill before using its tools. Each is a skill here:

      #{Enum.join(listed, "\n")}
      """
    }
  end

  defp description(text) do
    with [_, yaml] <- Regex.run(~r/\A---\r?\n(.*?)\r?\n---/s, text),
         {:ok, %{"description" => description}} <- YamlElixir.read_from_string(yaml),
         do: description,
         else: (_ -> "")
  end

  defp kebab(text), do: text |> String.downcase() |> String.replace(~r/[^a-z0-9]+/, "-") |> String.trim("-")
end
