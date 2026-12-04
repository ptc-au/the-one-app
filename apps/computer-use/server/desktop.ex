defmodule ComputerUse.Desktop do
  @moduledoc """
  A computer's own screen, as Computer Use's: each Mac, Linux or Windows desktop of the caller's where the One App is
  open is a screen, called what the computer is called, which an agent sees and uses as its person would, while they
  watch. It's the computer's person's: only they use it (`OneCore.Devices`).

  The app runs Cua Driver (github.com/trycua/cua, MIT) on it, over MCP's stdio transport (`computer_use_client`), and
  each action is one of its tools, asked of the computer as `computer-use_cua`: called either with the whole display
  as its target (`scope: desktop`) and the person's own pointer and keyboard (`delivery_mode: foreground`), as a person
  uses them, or aimed at one window (`pid`, `window_id`) or one of its elements (`element_token`), which Cua Driver does
  in the background: the window stays where it is, behind whatever the person has in front, and their pointer and
  keyboard stay theirs. Cua Driver counts a session's later x and y by its last screenshot, so the display's pictures
  (`shots`), actions on the display in its own pixels (`display`) and on one window (`window`) are sessions of their own.

  macOS lets a program see the screen only with Screen Recording and use the mouse and keyboard only with
  Accessibility, and asks for and keeps them in the name of the program responsible, which for Cua Driver is the One
  App that runs it.
  """
  alias OneCore.Devices

  # Where in System Settings → Privacy & Security each permission is turned on, the link that opens it there, and
  # what it's for.
  @panes %{"Screen Recording" => "Screen & System Audio Recording", "Accessibility" => "Accessibility"}
  @links %{
    "Screen Recording" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    "Accessibility" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
  }
  @uses %{"Screen Recording" => "see this Mac's screen", "Accessibility" => "use this Mac's mouse and keyboard"}
  @needed %{"screenshot" => "Screen Recording", "windows" => "Screen Recording"}

  @doc """
  The caller's computers with the One App open, each a screen as Computer Use lists them, with its device's key as
  `desktop`, and why each that couldn't say its own couldn't, by its name, all asked at once (`OneCore.Asks.each/3`).
  """
  def screens(call) do
    {answers, failed} = OneCore.Asks.each(named(call), &status(call, &1))

    screens =
      for {%{"name" => name} = screen, status} <- answers do
        Map.merge(screen, %{
          "description" =>
            "#{name}'s own screen, as its person sees it" <>
              if(status["missing"] == [], do: "", else: "; macOS doesn't allow #{Enum.join(status["missing"], " or ")} for Computer Use for the One App yet"),
          "width" => status["width"],
          "height" => status["height"]
        })
      end

    {screens, Map.new(failed, fn {screen, why} -> {screen["name"], why} end)}
  end

  @doc """
  The caller's computers with the One App open, each by its `name` with its device's key as `desktop`, and its `os`:
  what an action finds its screen by.
  """
  def named(call) do
    for %{"desktop" => true} = device <- Devices.mine(call, "computer-use"),
        do: %{"name" => device.name, "desktop" => device.key, "os" => device.os}
  end

  @doc """
  Does a Computer Use action on `desktop`'s screen, one of the caller's computers by its device's key: a screenshot as
  a blob, `windows` and `elements` as Cua Driver answers them, anything else answered with what it did.
  """
  def use(call, desktop, "stream", inputs) do
    device = device!(call, desktop)
    ice_servers = OneCore.Call.tool(call, "webrtc", "ice_servers", %{})

    case inputs["offer"] do
      nil ->
        ice_servers

      offer ->
        request = Map.merge(ice_servers, %{"offer" => offer, "sender" => OneCore.Call.tool(call, "webrtc", "sender", %{})})
        %{"answer" => Devices.ask!(call, device, "computer-use", "stream", request)["answer"]}
    end
  end

  def use(call, desktop, action, inputs) do
    device = device!(call, desktop)

    case action do
      "screenshot" ->
        {:blob, "image/png", Base.decode64!(screenshot(call, device, inputs))}

      "windows" ->
        allowed!(call, device, "windows")
        cua(call, device, "window", "list_windows", inputs)["structuredContent"]

      "elements" ->
        allowed!(call, device, "elements")
        cua(call, device, "window", "get_window_state", Map.put(inputs, "include_screenshot", false))["structuredContent"]

      _ ->
        done = did(action, inputs)
        Map.put(act(call, device, action, inputs), "done", done)
    end
  end

  # The caller's computer whose device's key is `desktop`, as `Devices.ask!/5` takes it.
  defp device!(call, desktop) do
    case Enum.find(named(call), &(&1["desktop"] == desktop)) do
      %{"name" => name, "os" => os} -> %{key: desktop, name: name, os: os}
      nil -> raise OneCore.Call.Refused, "That computer isn't one of yours with the One App open."
    end
  end

  defp did("click", %{"element_token" => token} = inputs), do: "Clicked #{inputs["button"] || "left"} on #{token}"
  defp did("click", %{"x" => x, "y" => y} = inputs), do: "Clicked #{inputs["button"] || "left"} at #{x}, #{y}#{window(inputs)}"
  defp did("double_click", %{"element_token" => token}), do: "Double-clicked on #{token}"
  defp did("double_click", %{"x" => x, "y" => y} = inputs), do: "Double-clicked at #{x}, #{y}#{window(inputs)}"
  defp did("move", %{"x" => x, "y" => y}), do: "Moved to #{x}, #{y}"
  defp did("drag", %{"path" => path} = inputs), do: "Dragged through #{length(path)} points#{window(inputs)}"
  defp did("scroll", %{"direction" => direction} = inputs), do: "Scrolled #{direction} #{inputs["amount"] || 5}#{window(inputs)}"
  defp did("type", %{"text" => text} = inputs), do: "Typed #{String.length(text)} characters#{window(inputs)}"
  defp did("key", %{"keys" => keys} = inputs), do: "Pressed #{keys}#{window(inputs)}"
  defp did("set_value", %{"element_token" => token, "value" => _}), do: "Set the value of #{token}"
  defp did(action, _inputs), do: raise(OneCore.Call.Refused, "#{action} needs more: Computer Use's tools say what each action takes")

  defp window(%{"element_token" => token}), do: " into #{token}"
  defp window(%{"window_id" => id}), do: " in window #{id}"
  defp window(%{"pid" => pid}), do: " in #{pid}'s window"
  defp window(_inputs), do: ""

  defp act(call, device, action, inputs) do
    allowed!(call, device, action)
    desktop? = not Enum.any?(~w(pid window_id element_token), &Map.has_key?(inputs, &1))

    {send, target, at} =
      if desktop? do
        # As a person does it: anywhere on the display, with their own pointer and keyboard.
        frame = frame(call, device)
        picture = picture(frame)
        {&cua(call, device, "display", &1, &2), %{"scope" => "desktop", "delivery_mode" => "foreground"}, &at(&1, frame, picture)}
      else
        # Aimed at a window or an element, in the background: x and y are pixels of that window's own screenshot,
        # which Cua Driver counts itself.
        {&cua(call, device, "window", &1, &2), Map.take(inputs, ~w(pid window_id element_token)), &Map.take(&1, ~w(x y))}
      end

    result =
      case action do
        "click" ->
          send.("click", Map.merge(target, %{"button" => inputs["button"] || "left"}) |> Map.merge(at.(inputs)))

        # Cua Driver's own double-click is aimed at a window or an element; on the display it's a click of two.
        "double_click" when desktop? ->
          send.("click", Map.merge(target, %{"count" => 2}) |> Map.merge(at.(inputs)))

        "double_click" ->
          send.("double_click", Map.merge(target, at.(inputs)))

        "move" ->
          if not desktop?, do: raise(OneCore.Call.Refused, "`move` moves the person's own pointer, which actions aimed at a window leave alone: it takes no window")
          send.("move_cursor", Map.merge(target, at.(inputs)))

        "drag" ->
          # Cua Driver drags in a straight line, from a point to a point.
          case Enum.map(inputs["path"] || [], at) do
            [from, to] ->
              send.("drag", Map.merge(target, %{"from_x" => from["x"], "from_y" => from["y"], "to_x" => to["x"], "to_y" => to["y"]}))

            _ ->
              raise OneCore.Call.Refused, "On a computer's own screen a drag is a straight line: give its path as two points, where it starts and where it ends"
          end

        "scroll" ->
          send.("scroll", Map.merge(target, %{"direction" => inputs["direction"], "amount" => inputs["amount"] || 5}) |> Map.merge(at.(inputs)))

        "type" ->
          send.("type_text", Map.put(target, "text", inputs["text"] || ""))

        "key" ->
          presses =
            for combo <- String.split(inputs["keys"] || "", " ", trim: true) do
              case keys(combo, device.os == "macos") do
                [key] -> send.("press_key", Map.put(target, "key", key))
                keys -> send.("hotkey", Map.put(target, "keys", keys))
              end
            end

          List.last(presses, %{})

        "set_value" ->
          if not Map.has_key?(target, "element_token"), do: raise(OneCore.Call.Refused, "set_value sets an element's value: give its element_token, from `elements`")
          send.("set_value", Map.put(target, "value", inputs["value"] || ""))

        _ ->
          raise OneCore.Call.Refused, "There's no action #{action}"
      end

    Map.take(result["structuredContent"] || %{}, ~w(effect escalation))
  end

  # The display's whole size in pixels, as Cua Driver's desktop actions count them. It gives a Mac's in points, with
  # their scale, and Windows' in pixels already, with its scale beside them: a Surface at 200% says 2736×1824 and 2.
  defp frame(call, device) do
    %{"width" => width, "height" => height} = size = cua(call, device, "display", "get_screen_size", %{})["structuredContent"]
    scale = if device.os == "macos", do: size["scale_factor"] || 1, else: 1
    {round(width * scale), round(height * scale)}
  end

  # The size of the picture of a display: no bigger than a model is shown a picture whole, up to 1568 pixels on its
  # long side and about 1.15 megapixels (Anthropic's vision limits). A bigger one is shrunk before it's seen, and the x
  # and y it answers then miss. So the display is scaled down to fit, never up.
  defp picture({width, height}) do
    scale = Enum.min([1, 1568 / max(width, height), :math.sqrt(1_150_000 / (width * height))])
    {round(width * scale), round(height * scale)}
  end

  # A pixel of the picture, as the middle of the pixels of the display it stands for.
  defp at(%{"x" => x, "y" => y}, {width, height}, {across, down}) when x >= 0 and y >= 0 and x < across and y < down,
    do: %{"x" => (x + 0.5) * width / across, "y" => (y + 0.5) * height / down}

  defp at(%{"x" => x, "y" => y}, _frame, {across, down}), do: raise(OneCore.Call.Refused, "#{x}, #{y} is off the screen, which is #{across}×#{down}")
  defp at(_point, _frame, _picture), do: raise(OneCore.Call.Refused, "give x and y")

  # A press, such as `ctrl+shift+t`, as xdotool names its keys, as the keys Cua Driver names: its modifiers, then its
  # key. On a Mac `ctrl` with a letter, digit or punctuation is ⌘, as a shortcut written for Linux or Windows means
  # there (ctrl+c copies), and with anything else ⌃ (ctrl+Tab); `control` is always ⌃, and `super`, `cmd` and `meta` ⌘.
  defp keys(combo, mac?) do
    names = String.split(combo, "+")
    key = key(List.last(names))
    character? = String.length(key) == 1

    modifiers =
      for name <- Enum.drop(names, -1) do
        case String.downcase(name) do
          ctrl when ctrl in ~w(ctrl control_l control_r) -> if(mac? and character?, do: "cmd", else: "ctrl")
          "control" -> "ctrl"
          super when super in ~w(super super_l super_r meta meta_l meta_r cmd command) -> if(mac?, do: "cmd", else: "super")
          alt when alt in ~w(alt alt_l alt_r option) -> "alt"
          shift when shift in ~w(shift shift_l shift_r) -> "shift"
          other -> raise OneCore.Call.Refused, "There's no modifier called #{other}: ctrl, shift, alt, super (cmd) or control"
        end
      end

    modifiers ++ [key]
  end

  @named %{
    "return" => "return", "kp_enter" => "enter", "enter" => "enter", "tab" => "tab", "space" => "space",
    "backspace" => "backspace", "delete" => "delete", "escape" => "escape", "esc" => "escape", "home" => "home",
    "end" => "end", "prior" => "pageup", "page_up" => "pageup", "pageup" => "pageup", "next" => "pagedown",
    "page_down" => "pagedown", "pagedown" => "pagedown", "left" => "left", "right" => "right", "up" => "up",
    "down" => "down", "insert" => "insert", "minus" => "-", "equal" => "=", "plus" => "+", "bracketleft" => "[",
    "bracketright" => "]", "braceleft" => "{", "braceright" => "}", "backslash" => "\\", "bar" => "|",
    "semicolon" => ";", "colon" => ":", "apostrophe" => "'", "quotedbl" => "\"", "comma" => ",", "less" => "<",
    "period" => ".", "greater" => ">", "slash" => "/", "question" => "?", "grave" => "`", "asciitilde" => "~",
    "exclam" => "!", "at" => "@", "numbersign" => "#", "dollar" => "$", "percent" => "%", "asciicircum" => "^",
    "ampersand" => "&", "asterisk" => "*", "parenleft" => "(", "parenright" => ")", "underscore" => "_"
  }

  # A key by its name: as xdotool names it, or a character, whose case matters only for a letter.
  defp key(name) do
    cond do
      String.length(name) == 1 -> name
      @named[String.downcase(name)] -> @named[String.downcase(name)]
      String.downcase(name) =~ ~r/^f([1-9]|1[0-2])$/ -> String.downcase(name)
      true -> raise OneCore.Call.Refused, "There's no key called #{name}: name keys as xdotool does (Return, ctrl+l, BackSpace, F5)"
    end
  end

  # The screen's picture's size, and which of macOS's permissions the app lacks on a Mac, asking macOS for none.
  defp status(call, %{"desktop" => key, "name" => name, "os" => os}) do
    device = %{key: key, name: name, os: os}
    {width, height} = picture(frame(call, device))
    %{"width" => width, "height" => height, "missing" => missing(call, device)}
  end

  defp missing(call, device) do
    if device.os == "macos" do
      allowed = cua(call, device, "display", "check_permissions", %{})["structuredContent"] || %{}
      for {key, permission} <- [{"screen_recording", "Screen Recording"}, {"accessibility", "Accessibility"}], allowed[key] == false, do: permission
    else
      []
    end
  end

  # A PNG of the screen, or of one window of it (`pid` and `window_id`), in base64, scaled down to what a model sees
  # whole. A window's is taken in the background, as it is behind whatever is in front of it, and its pixels are what
  # actions aimed at it count.
  defp screenshot(call, device, inputs) do
    allowed!(call, device, "screenshot")

    result =
      if Map.has_key?(inputs, "pid") or Map.has_key?(inputs, "window_id") do
        # No more than about 1.15 megapixels whatever the window's shape, as `picture/1` does for the display.
        cua(call, device, "window", "get_window_state", Map.merge(inputs, %{"include_accessibility_tree" => false, "max_image_dimension" => 1072}))
      else
        {width, height} = picture(frame(call, device))
        cua(call, device, "shots", "get_desktop_state", %{"max_image_dimension" => max(width, height)})
      end

    # A window it can't picture (a minimized one, on Windows) it says why of.
    Enum.find_value(result["content"], &(&1["type"] == "image" && &1["data"])) || raise "Cua Driver gave no picture: #{text(result)}"
  end

  # What a Mac's person must allow first for an action, said for them, opening System Settings where it's turned on.
  # A permission turned on after Cua Driver started is read by it once it starts again, so its sessions start again.
  defp allowed!(call, device, action) do
    permission = @needed[action] || "Accessibility"

    cond do
      permission in missing(call, device) ->
        where = "System Settings → Privacy & Security → #{@panes[permission]} (#{@links[permission]})"
        opened = Devices.ask(device.key, "computer-use", "settings", %{link: @links[permission]}, (OneCore.Call.client(call) || %{})["signed"])
        for session <- ~w(shots display window), do: cua(call, device, session, "check_permissions", %{}, true)

        how =
          if match?({:ok, %{}}, opened) and not match?({:ok, %{"error" => _}}, opened),
            do: "#{where} is open on the Mac: they turn on Computer Use for the One App there, then try again.",
            else: "On the Mac, they open #{where} and turn on Computer Use for the One App, then try again."

        raise OneCore.Call.Refused, "macOS doesn't let Computer Use #{@uses[permission]} yet, and only the Mac's person can allow it. " <> how

      action == "type" and device.os == "macos" and Devices.ask!(call, device, "computer-use", "secure_input", %{}) == true ->
        raise OneCore.Call.Refused, "A password field has the focus on the Mac. Its person types passwords and codes themselves."

      true ->
        :ok
    end
  end

  # Calls Cua Driver's `tool` on the computer, in the session named (the moduledoc), started again first if `restart`.
  defp cua(call, device, session, tool, arguments, restart \\ false) do
    result = Devices.ask!(call, device, "computer-use", "cua", %{session: session, tool: tool, arguments: arguments, restart: restart})
    if result["isError"] == true, do: raise(text(result)), else: result
  end

  defp text(result), do: Enum.map_join(result["content"] || [], "\n", &(&1["text"] || "")) |> String.trim()
end
