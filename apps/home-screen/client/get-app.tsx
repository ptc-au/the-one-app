// Get the App: onboarding's second step, after Welcome, in a browser only (`client().web`), where the app isn't the app
// yet. On a computer, two cards: this computer's own download (the network's installer for its system, the others small
// under it) and the person's phone, where Show Code makes a QR code that signs the phone's browser in as them
// (`sign-in_phone_code`) and opens the download page there, one use, two minutes, and a fresh one when it ends. Once the phone has scanned it, its card says
// so, with Not You? Sign It Out, which signs out only that phone's browser. And while this step is open, a device of theirs
// that shows its code to be let in (the phone's installed app starting) is asked about here: Let It In, as Devices'
// does. On a phone, the same step is its own download (TestFlight or the APK) and where to open the computer's.
// Continue in the Browser goes on, which is the step's only way past it.
import { createMemo, createProjection, createSignal, For, onCleanup, refresh, Show } from "solid-js"
import { Button, call, changed, client, component, defineVars, Icon, Image, Loading, open, Pressable, safeArea, ScrollView, styles, Text, toast, tokens, type Element, View, visible } from "ui"
import { json } from "./owners.ts"
import { network as named } from "./welcome.tsx"

const own = defineVars({
  title: 24,
  titlePhone: 20,
  titleLeading: 28,
  titleLeadingPhone: 23,
  titleSpacing: -0.48,
  titleSpacingPhone: -0.4,
  lead: 13.5,
  leadLeading: 18.25,
  mark: 34,
  markPhone: 28,
  cardTitle: 15,
  cardLeading: 19.5,
  small: 12.5,
  smallLeading: 16.5,
  gap: 14,
})

const look = styles({
  screen: (width: number, height: number) => ({ width, height, alignItems: "center", justifyContent: "center" }),
  column: (width: number) => ({ width, flexDirection: "column", gap: tokens.grid[4] }),
  phone: (width: number, paddingTop: number, paddingBottom: number) => ({ width, alignSelf: "center", paddingTop, paddingBottom, paddingInline: tokens.grid[4], flexDirection: "column", gap: own.gap }),
  scroll: (width: number, height: number) => ({ width, height }),
  brand: { gap: tokens.grid[1] },
  brandPhone: { gap: tokens.grid[1.5], alignItems: "center" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2.5] },
  mark: { width: own.mark, height: own.mark },
  markPhone: { width: own.markPhone, height: own.markPhone },
  title: { fontSize: own.title, fontWeight: 700, lineHeight: own.titleLeading, letterSpacing: own.titleSpacing, color: tokens.colour.label },
  titlePhone: { fontSize: own.titlePhone, fontWeight: 700, lineHeight: own.titleLeadingPhone, letterSpacing: own.titleSpacingPhone, color: tokens.colour.label },
  lead: { fontSize: own.lead, lineHeight: own.leadLeading, color: tokens.colour.secondaryLabel },
  centred: { textAlign: "center" },
  cards: { flexDirection: "row", alignItems: "stretch", gap: tokens.grid[3] },
  stacked: { flexDirection: "column", gap: tokens.grid[3] },
  card: { flexGrow: 1, flexBasis: 0, flexDirection: "column", alignItems: "center", textAlign: "center", gap: tokens.grid[3], padding: tokens.grid[4], borderRadius: tokens.radius.large, backgroundColor: tokens.colour.background, borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel },
  cardTitle: { fontSize: own.cardTitle, fontWeight: 600, lineHeight: own.cardLeading, color: tokens.colour.label },
  small: { fontSize: own.small, lineHeight: own.smallLeading, color: tokens.colour.secondaryLabel },
  strong: { fontWeight: 600, color: tokens.colour.label },
  tile: { width: tokens.length.qrCode, height: tokens.length.qrCode, alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.large, borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, backgroundColor: tokens.colour.quinaryLabel, color: tokens.colour.secondaryLabel },
  download: { width: tokens.length.qrCode },
  others: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center", columnGap: tokens.grid[2], rowGap: tokens.grid[1] },
  other: { cursor: "pointer", color: { default: tokens.colour.secondaryLabel, hover: tokens.colour.label } },
  otherText: { fontSize: own.small, lineHeight: own.smallLeading, color: tokens.colour.secondaryLabel },
  grows: { flexGrow: 1 },
  wanting: { alignSelf: "stretch", flexDirection: "row", alignItems: "center", gap: tokens.grid[3], padding: tokens.grid[3], borderRadius: tokens.radius.medium, backgroundColor: tokens.colour.orangeTint },
  words: { flexShrink: 1, flexGrow: 1, gap: tokens.grid[0.5] },
  shown: { fontFamily: tokens.font.mono, fontWeight: 600, color: tokens.colour.label },
  stretch: { alignSelf: "stretch" },
})

/** What `downloads_list` says (`apps/downloads`): the network's installers, each by its system, and its TestFlight link. */
type Listed = { installers: { platform: string; name: string }[]; testflight: string | null; failed?: boolean }

/** What this step offers, from the Downloads app, or that it can't be asked, so the step isn't in their way. */
export const offered = createProjection(() =>
  json<Listed>("downloads_list").catch((): Listed => ({ installers: [], testflight: null, failed: true })),
)

/** The computers there are an installer for, and what each is called; a browser's own system is its first. */
const COMPUTERS = [
  ["mac", "Mac"],
  ["mac-intel", "Mac (Intel)"],
  ["windows", "Windows"],
  ["linux", "Linux"],
] as const
/** What a browser's own computer is called, and which installer it's offered first, by its system (`client().os`). */
const THIS: Record<string, { called: string; platform: string }> = {
  macos: { called: "This Mac", platform: "mac" },
  windows: { called: "This PC", platform: "windows" },
  linux: { called: "This computer", platform: "linux" },
}
/** What TestFlight opens where the network has no public link: its app, for whoever it invited. */
const OPEN_TESTFLIGHT = "itms-beta://"

/** A device that's showing its code and waiting to be let in (`sign-in_waiting`). */
type Waiting = { device: string; name: string; command: string | null; link: string }

/** How often the phone's and a waiting device's state is asked again while this step is open: neither says when it comes. */
const ASKED_AGAIN = 3000

/** A code as the device shows it, in two halves: WDJB-MJHT. */
const halves = (code: string) => code.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().replace(/(.{4})(?=.)/g, "$1-")

/// Get the App, `width` by `height`. `onContinue` goes on to the next step, or the Home Screen.
export function GetApp(props: { width: number; height: number; onContinue: () => void; progress?: Element }) {
  const here = createMemo(() => client())
  const waiting = createProjection(() => json<{ waiting: Waiting[] }>("sign-in_waiting").catch(() => ({ waiting: [] })))
  const again = () => refresh(waiting)
  onCleanup(changed(again))
  const asking = setInterval(() => visible() && again(), ASKED_AGAIN)
  onCleanup(() => clearInterval(asking))

  const name = () => named().name
  const address = () => here().network ?? ""
  const link = (platform: string) => {
    const found = offered.installers.find((installer) => installer.platform === platform)
    return found && `${address()}/download/${encodeURIComponent(found.name)}`
  }
  const system = () => here().os
  const onPhone = () => system() === "ios" || system() === "ipados" || system() === "android"
  const wide = () => props.width >= 600

  // The code that signs the phone in: the sign-in app's Show Code, as Add a Device draws it.
  const ShowCode = createMemo(() => component("sign-in", "show-code").then((module) => module.default))

  // A device of theirs asking to be let in, that isn't a terminal's: the phone's own app starting.
  const asked = () => waiting.waiting.find((device) => !device.command)
  const [letting, setLetting] = createSignal(false)
  const letIn = async (device: Waiting) => {
    setLetting(true)
    try {
      await call("sign-in_approve", { code: new URL(device.link).searchParams.get("user_code")! })
      again()
    } catch (error) {
      toast(error as Error)
    } finally {
      setLetting(false)
    }
  }

  const Brand = (brand: { phone?: boolean }) => (
    <View style={brand.phone ? look.brandPhone : look.brand}>
      <View style={look.titleRow}>
        <Image src={named().light} srcDark={named().dark} alt="" style={brand.phone ? look.markPhone : look.mark} />
        <Text role="heading" aria-level={1} style={brand.phone ? look.titlePhone : look.title}>
          Get {name()}
        </Text>
      </View>
      <Text style={[look.lead, brand.phone && look.centred]}>{onPhone() ? `On this ${system() === "ipados" ? "iPad" : "phone"} and your computer.` : "On this computer and your phone, signed in as you."}</Text>
    </View>
  )

  const Card = (card: { title: string; children: Element }) => (
    <View role="group" aria-label={card.title} style={look.card}>
      <Text style={look.cardTitle}>{card.title}</Text>
      {card.children}
    </View>
  )

  // This computer: its own installer, and the other systems' small under it.
  const Computer = () => {
    const this_ = () => THIS[system() ?? ""]
    const first = () => this_() && link(this_().platform)
    const others = () => COMPUTERS.filter(([platform]) => platform !== this_()?.platform).flatMap(([platform, label]) => (link(platform) ? [{ label, link: link(platform)! }] : []))
    return (
      <Card title={this_()?.called ?? "This computer"}>
        <View style={look.tile}>
          <Icon name="laptop" glyph />
        </View>
        <Show when={first()} fallback={<Text style={look.small}>{this_() ? "Isn't offered here yet." : "Download it for:"}</Text>}>
          {(download) => (
            <View style={look.download}>
              <Button onPress={() => open(download())} style={look.stretch}>
                <Icon name="download-simple" along />
                Download
              </Button>
            </View>
          )}
        </Show>
        <View style={look.others}>
          <For each={others()}>
            {(other, index) => (
              <>
                <Show when={index() > 0}>
                  <Text style={look.otherText}>·</Text>
                </Show>
                <Pressable role="link" onPress={() => open(other.link)} style={look.other}>
                  <Text style={look.otherText}>{other.label}</Text>
                </Pressable>
              </>
            )}
          </For>
        </View>
      </Card>
    )
  }

  // Your phone: Show Code, hidden until it's pressed; then its code; then that it's signed in.
  const Phone = () => (
    <Card title="Your phone">
      <Loading>
        <Show when={ShowCode()} keyed>
          {(Shown) => <Shown scanner="your phone" to="/download" />}
        </Show>
      </Loading>
    </Card>
  )

  const Wanting = () => (
    <Show when={asked()}>
      {(device) => (
        <View style={look.wanting}>
          <View style={look.words}>
            <Text style={look.cardTitle}>Your {device().name} wants to sign in</Text>
            <Text style={look.small}>
              Does it show <Text style={look.shown}>{halves(new URL(device().link).searchParams.get("user_code") ?? "")}</Text>?
            </Text>
          </View>
          <Button loading={letting()} onPress={() => letIn(device())}>
            Let It In
          </Button>
        </View>
      )}
    </Show>
  )

  // This phone's own: the iPhone's TestFlight, or the APK.
  const ThisPhone = () => {
    const ios = () => system() === "ios" || system() === "ipados"
    const apple = () => (system() === "ipados" ? "iPad" : "iPhone")
    const get = () => (ios() ? (offered.testflight ?? OPEN_TESTFLIGHT) : link("android"))
    return (
      <Card title={ios() ? `This ${apple()}` : "This Android phone"}>
        <Show when={get()} fallback={<Text style={look.small}>Isn't offered here yet.</Text>}>
          {(to) => (
            <>
              <Button shape="capsule" onPress={() => open(to())}>
                <Icon name="download-simple" along />
                {ios() ? `Get it on ${apple()}` : "Get it on Android"}
              </Button>
              <Text style={look.small}>{ios() ? "Through Apple's TestFlight." : "Open the file once it downloads."}</Text>
            </>
          )}
        </Show>
      </Card>
    )
  }

  const Computers = () => (
    <Card title="Your computer">
      <Text style={look.small}>
        Open <Text style={look.strong}>{address().replace(/^https?:\/\//, "")}/download</Text> on it.
      </Text>
    </Card>
  )

  const Continue = (go: { phone?: boolean }) => (
    <Button variant="secondary" shape={go.phone ? "capsule" : undefined} onPress={props.onContinue} style={look.stretch}>
      Continue in the Browser
    </Button>
  )

  return (
    <View style={look.screen(props.width, props.height)}>
      <Show
        when={wide()}
        fallback={(() => {
          const width = Math.min(props.width, 480)
          return (
            <ScrollView style={look.scroll(props.width, props.height)}>
              <View style={look.phone(width, safeArea().top + 20, safeArea().bottom + 16)}>
                {props.progress}
                <Brand phone />
                <View style={look.stacked}>
                  <Show when={onPhone()} fallback={<><Computer /><Phone /></>}>
                    <ThisPhone />
                    <Computers />
                  </Show>
                </View>
                <Wanting />
                <Continue phone />
              </View>
            </ScrollView>
          )
        })()}
      >
        <View style={look.column(Math.min(props.width - 48, onPhone() ? 480 : 640))}>
          <Brand />
          <View style={look.cards}>
            <Show when={onPhone()} fallback={<><Computer /><Phone /></>}>
              <ThisPhone />
              <Computers />
            </Show>
          </View>
          <Wanting />
          <Continue />
        </View>
      </Show>
    </View>
  )
}
