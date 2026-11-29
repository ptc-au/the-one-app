// The Scan Code half of a code's two halves, as Show Code is the other: a tile the size of a code that opens the device's
// scanner (`scanCode`), and says what's wrong where the camera is refused, there is none, or what it read isn't a code
// its app wants. Written once on the drawing primitives (#primitives), the same on the sign-in page, in Add a Device and
// wherever a device's key is asked for.
import { createSignal, Show } from "solid-js"
import type { JSX } from "@solidjs/web"
import { Text, View } from "#primitives"
import { canScanCode, client, scanCode, touch } from "#bridge"
import { Button, Icon, type IconName } from "./button.tsx"
import { Tabs } from "./tabs.tsx"
import { styles } from "../styles.ts"
import { tokens } from "../tokens.ts"

const look = styles({
  tile: {
    alignSelf: "center",
    width: tokens.length.qrCode,
    minHeight: tokens.length.qrCode,
    paddingBlock: tokens.grid[4],
    paddingInline: tokens.grid[3],
    borderRadius: tokens.radius.large,
    backgroundColor: tokens.colour.quinaryLabel,
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.grid[2],
    textAlign: "center",
  },
  symbol: { color: tokens.colour.secondaryLabel },
  problem: { color: tokens.colour.orange },
  heading: { font: tokens.type.headline },
  grey: { color: tokens.colour.secondaryLabel, font: tokens.type.small },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: tokens.grid[2], justifyContent: "center" },
  tabs: { alignSelf: "stretch" },
  content: { flexDirection: "row", justifyContent: "center" },
})

/** What a code that isn't wanted says: an icon, what's wrong, and why. */
export type CodeProblem = { icon: IconName; heading: string; text: string }

/** A host's errors, as `scanCode` throws them. */
const REFUSED = -32001
const NONE = -32002

/// `<ScanCode onScan={(text) => text.startsWith(prefix) ? open(text) : { icon: "qr-code", heading: "This isn't a sign-in code", text: "…" }} auto />`:
/// a tile that opens the device's code scanner (`scanCode`, as it's pressed, or as it's shown with `auto`) and tells
/// `onScan` the text of the code it read. `onScan` answers a problem where it isn't a code its app wants, said in the
/// tile with Scan Again; and the camera refused or none are said there too, with how to fix it.
export function ScanCode(props: { onScan: (text: string) => CodeProblem | void | Promise<CodeProblem | void>; auto?: boolean }) {
  const [problem, setProblem] = createSignal<(CodeProblem & { settings?: boolean }) | undefined>()
  const [scanning, setScanning] = createSignal(false)
  const scan = async () => {
    setProblem(undefined)
    setScanning(true)
    try {
      const text = await scanCode()
      if (text !== undefined) setProblem((await props.onScan(text)) || undefined)
    } catch (error) {
      const code = (error as { code?: number }).code
      setProblem(
        code === REFUSED
          ? { icon: "camera-slash", heading: "Camera access is off", text: touch() ? "Allow the camera in Settings, then try again." : "Allow this page to use the camera, then try again.", settings: touch() }
          : code === NONE
            ? { icon: "camera-slash", heading: "No camera", text: "This device has none. Use Show Code instead." }
            : { icon: "warning-circle", heading: "The camera didn't open", text: (error as Error).message },
      )
    } finally {
      setScanning(false)
    }
  }
  if (props.auto) queueMicrotask(scan)
  return (
    <View role="group" aria-label="Scan a code with the camera" style={look.tile}>
      <Show
        when={problem()}
        fallback={
          <>
            <View style={look.symbol}>
              <Icon name="camera" />
            </View>
            <Button variant="outline" disabled={scanning()} onPress={scan}>
              Scan Code
            </Button>
          </>
        }
      >
        {(shown) => (
          <>
            <View style={look.problem}>
              <Icon name={shown().icon} />
            </View>
            <Text style={look.heading}>{shown().heading}</Text>
            <Text style={look.grey}>{shown().text}</Text>
            <View style={look.actions}>
              <Show when={shown().settings}>
                <Button variant="secondary" onPress={() => void client({ settings: "app" }).catch(() => {})}>
                  Open Settings
                </Button>
              </Show>
              <Button variant="secondary" onPress={scan}>
                {shown().icon === "camera-slash" ? "Try Again" : "Scan Again"}
              </Button>
            </View>
          </>
        )}
      </Show>
    </View>
  )
}

/// `<CodeTabs show={<ShowCode />} onScan={open} />`: a code's two halves, Show Code and Scan Code, in one segmented control, as
/// Discord's and Steam's sign-in pages have it: Show Code first on a computer and Scan Code first on a phone, which opens
/// its camera as it's chosen. A device with no camera (`canScanCode`) has no Scan Code, and no control, only `show`.
export function CodeTabs(props: { show: JSX.Element; onScan: (text: string) => CodeProblem | void | Promise<CodeProblem | void> }) {
  const show = () => <Tabs.Trigger value="show">Show Code</Tabs.Trigger>
  const scan = () => <Tabs.Trigger value="scan">Scan Code</Tabs.Trigger>
  return (
    <Show when={canScanCode()} fallback={props.show}>
      <View style={look.tabs}>
        <Tabs.Root defaultValue={touch() ? "scan" : "show"}>
          <View style={look.content}>
            <Tabs.List>
              {touch() ? scan() : show()}
              {touch() ? show() : scan()}
              <Tabs.Indicator />
            </Tabs.List>
          </View>
          <Tabs.Content value="show">{props.show}</Tabs.Content>
          <Tabs.Content value="scan">
            <ScanCode onScan={props.onScan} auto />
          </Tabs.Content>
        </Tabs.Root>
      </View>
    </Show>
  )
}
