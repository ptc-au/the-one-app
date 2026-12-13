// Set Up Your Passkey: onboarding's last step, only where its person has no key yet (`vault_security` says
// `not_set_up`). It says outright that Google was for joining and the passkey is how they get in from now on, and the
// only thing that opens their Vault (a passkey made on the sign-in page with Add Passkey's link, which goes on to make
// their key there, for one who joined with Google). Its button is Vault's own (accounts.tsx): this device asks for the
// key, then the network's sign-in page, in the device's browser, makes it, lets this device hold it and hands it to
// every server waiting for it, with one passkey. Coming back, the step says it's done and the button goes on. Later
// goes on without it: Vault in Settings still asks.
import { createEffect, createProjection, createSignal, isPending, onCleanup, refresh, Show } from "solid-js"
import { Button, call, changed, client, component, defineVars, Icon, Image, Pressable, safeArea, ScrollView, styles, Text, toast, tokens, type Element, View, visible } from "ui"
import { network } from "./welcome.tsx"

/** What `vault_security` says that this step needs. */
type Security = { readiness: "not_set_up" | "no_server" | "device_lacks_key" | "ready"; device: string | null }

const json = <T,>(tool: string, inputs?: object) => call(tool, inputs).then((text) => JSON.parse(text) as T)

/// Which the Vault step is for whoever's looking: Set Up where they've no key yet, or none (`undefined`), and where it
/// can't be asked, `null`: never in their way, even shown again.
export const vaultStep = () =>
  json<Security>("vault_security").then((security) => (security.readiness === "not_set_up" ? "set-up" : undefined), () => null)

/// How wide the heading's words go before they wrap, as the mockup's 34em.
const READABLE = 460

const own = defineVars({
  title: 24,
  titlePhone: 20,
  titleLeading: 28,
  titleLeadingPhone: 23,
  titleSpacing: -0.48,
  titleSpacingPhone: -0.4,
  mark: 34,
  markPhone: 28,
  text: 13.5,
  textLeading: 18.25,
  faq: 14,
  faqLeading: 19,
  faqText: 13.5,
  faqTextLeading: 19.5,
  nudge: 1,
  questionPad: 9,
  glyphRoom: 17,
  answerIndent: 27,
  phoneGap: 14,
})

const look = styles({
  screen: (width: number, height: number) => ({ width, height, alignItems: "center", justifyContent: "center" }),
  wide: (width: number) => ({ width, flexDirection: "column", gap: tokens.grid[4] }),
  columns: (height: number) => ({ height, flexDirection: "row", gap: tokens.grid[5] }),
  side: (width: number) => ({ width, flexDirection: "column", justifyContent: "space-between" }),
  /// Set Up Your Passkey's picture: the ways in, Google greyed as done, as a list on a grey panel.
  ways: (width: number, height: number) => ({ width, minHeight: height, justifyContent: "center", gap: tokens.grid[2.5], padding: tokens.grid[4], borderRadius: tokens.radius.large, backgroundColor: tokens.colour.quinaryLabel }),
  way: { flexDirection: "row", alignItems: "center", gap: tokens.grid[3], padding: tokens.grid[3], borderRadius: tokens.radius.medium, backgroundColor: tokens.colour.card },
  wayDone: { opacity: 0.55 },
  wayWords: { flexShrink: 1, gap: tokens.grid[0.5] },
  wayName: { font: tokens.type.headline },
  wayText: { font: tokens.type.small, color: tokens.colour.secondaryLabel },
  brand: (width: number) => ({ width, flexDirection: "column", alignItems: "flex-start", gap: tokens.grid[1], paddingStart: tokens.grid[0.5] }),
  brandPhone: { flexDirection: "column", alignItems: "center", gap: tokens.grid[1.5] },
  named: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2.5] },
  logo: { width: own.mark, height: own.mark },
  logoPhone: { width: own.markPhone, height: own.markPhone },
  title: { fontSize: own.title, fontWeight: 700, lineHeight: own.titleLeading, letterSpacing: own.titleSpacing, color: tokens.colour.label },
  titlePhone: { fontSize: own.titlePhone, fontWeight: 700, lineHeight: own.titleLeadingPhone, letterSpacing: own.titleSpacingPhone, color: tokens.colour.label },
  text: { fontSize: own.text, lineHeight: own.textLeading, color: tokens.colour.secondaryLabel },
  textPhone: { textAlign: "center" },
  body: { flexDirection: "column", gap: tokens.grid[3] },
  faq: { borderTopWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, paddingTop: tokens.grid[0.5] },
  question: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2.5], paddingBlock: own.questionPad, cursor: "pointer", color: { default: tokens.colour.secondaryLabel, hover: tokens.colour.label } },
  asked: { color: tokens.colour.label },
  caret: { width: own.glyphRoom, alignItems: "center", rotate: -90, transitionProperty: ["rotate"], transition: tokens.motion.settle },
  caretOpen: { rotate: 0 },
  questionText: { fontSize: own.faq, fontWeight: 500, lineHeight: own.faqLeading },
  answer: { marginStart: own.answerIndent, marginBottom: tokens.grid[1], fontSize: own.faqText, lineHeight: own.faqTextLeading, color: tokens.colour.secondaryLabel },
  tip: { flexDirection: "row", alignItems: "flex-start", gap: tokens.grid[2.5], color: tokens.colour.secondaryLabel },
  tipMark: { width: own.glyphRoom, alignItems: "center", paddingTop: own.nudge },
  tipText: { flexShrink: 1, fontSize: own.faq, lineHeight: own.faqLeading, color: tokens.colour.secondaryLabel },
  tipWords: { fontWeight: 550, color: tokens.colour.label },
  actions: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  actionsPhone: { flexDirection: "column", alignItems: "stretch", gap: tokens.grid[1] },
  grow: { flexGrow: 1 },
  stretch: { alignSelf: "stretch" },
  scroll: (width: number, height: number) => ({ width, height }),
  phone: (width: number, paddingTop: number, paddingBottom: number) => ({ width, alignSelf: "center", paddingTop, paddingBottom, paddingInline: tokens.grid[4], flexDirection: "column", gap: own.phoneGap }),
})

/// The step, in `width` by `height`. `onContinue` goes on, done or Later. `progress` is where it is among onboarding's
/// steps, over its title where it's narrow.
export function VaultStep(props: { width: number; height: number; onContinue: () => void; progress?: Element }) {
  const security = createProjection(() => json<Security>("vault_security"))
  const again = () => refresh(security)
  // The sign-in page stores what the passkey opened, which the server says has changed; coming back from the browser
  // shows the page again, which asks once more, where a change wasn't told.
  onCleanup(changed(again))
  createEffect(visible, (shown) => void (shown && again()), { defer: true })

  // Done once the Vault has its key, set up, and done it stays.
  const [done, setDone] = createSignal(false)
  createEffect(() => security.readiness !== "not_set_up", (now) => void (now && setDone(true)))
  const [open, setOpen] = createSignal(false)

  // How they signed in: with Google, which is the only sign-in that proves an email, or else with a passkey.
  const people = createProjection(() => json<{ people: { email: string | null }[] }>("sign-in_people"))
  const google = () => !!people.people[0]?.email

  // What the device keeps a passkey in and asks for it with, said only where that's the system's own: an Apple
  // device's iCloud Keychain, Windows Hello, Android's Google Password Manager.
  const [system, setSystem] = createSignal<string>()
  client().then(({ os, target }) => setSystem(os ?? target), () => {})
  const saved = () => {
    const on = system() ?? ""
    if (/^(ios|iphone)/.test(on)) return { where: "in iCloud Keychain", use: "Face ID" }
    if (/^mac/.test(on)) return { where: "in iCloud Keychain", use: "Touch ID" }
    if (/^windows/.test(on)) return { where: "with Windows Hello", use: "Windows Hello" }
    if (/^android/.test(on)) return { where: "in Google Password Manager", use: "your screen lock" }
    return { where: "on this device", use: "your passkey" }
  }
  const subtitle = () =>
    done()
      ? `Your passkey is saved ${saved().where}. Use ${saved().use} to sign in from now on.`
      : `${google() ? "Google got you in. " : ""}Your passkey is how you'll get in from now on, and the only thing that opens your Vault.`

  // Vault's own Unlock with Passkey (accounts.tsx): this device asks for the key, then the passkey makes it if there's
  // none, lets this device hold it and hands it to the servers waiting for it, in the phone's own passkey sheet or on
  // the sign-in page in the device's browser (`sign-in`'s `with-passkey`). Who's asking is read only once the passkey
  // is used, after the ask.
  const [starting, setStarting] = createSignal(false)
  const [asked, setAsked] = createSignal(false)
  const unlock = async () => {
    setStarting(true)
    try {
      const { device } = security
      // Someone who joined with Google has no passkey yet: Add Passkey's link makes one, and goes on to make their key
      // and let this device hold it (`unlock` in its link, `core/edge/sign-in/page/page.tsx`).
      const [passkeys, { addPasskey, unlockWithPasskey }] = await Promise.all([json<{ passkeys: unknown[] }>("sign-in_devices").then((mine) => mine.passkeys.length), component("sign-in", "with-passkey"), device && call("encryption_ask", {})])
      setAsked(true)
      await (passkeys ? unlockWithPasskey(device ? { device } : {}) : addPasskey({ unlock: device ?? "" }))
    } catch (error) {
      toast(error as Error)
    } finally {
      setStarting(false)
    }
  }
  // Setting it up, as its button says, while it opens the page, and once it's been opened, while what it did is asked
  // again, as it is the moment its person comes back and as the server says it changed, until it's done.
  const unlocking = () => !done() && (starting() || (asked() && isPending(() => security.readiness)))

  const wide = () => props.width >= 600

  const Brand = (brand: { phone?: boolean }) => (
    <View style={brand.phone ? look.brandPhone : look.brand(Math.min(props.width - 48, READABLE))}>
      <View style={look.named}>
        <Image src={network().light} srcDark={network().dark} alt="" style={brand.phone ? look.logoPhone : look.logo} />
        <Text role="heading" aria-level={1} style={brand.phone ? look.titlePhone : look.title}>
          {done() ? "You're All Set" : "Set Up Your Passkey"}
        </Text>
      </View>
      <Text style={[look.text, brand.phone && look.textPhone]}>{subtitle()}</Text>
    </View>
  )

  const Body = () => (
    <View style={look.body}>
      <Show when={!done()}>
        <View style={look.faq}>
          <Pressable role="button" aria-expanded={open() ? "true" : "false"} onPress={() => setOpen(!open())} style={[look.question, open() && look.asked]}>
            <View style={[look.caret, open() && look.caretOpen]}>
              <Icon name="caret-down" />
            </View>
            <Text style={look.questionText}>Why not keep using Google?</Text>
          </Pressable>
          <Show when={open()}>
            <Text style={look.answer}>
              Google proved you're one of us as you joined. From now on your passkey signs you in, with no password, and it alone opens your Vault: not even Google or the server can read what's inside.
            </Text>
          </Show>
        </View>
      </Show>
      <Show when={done()}>
        <View style={look.tip}>
          <View style={look.tipMark}>
            <Icon name="qr-code" />
          </View>
          <Text style={look.tipText}>
            On a new device? Choose <Text style={look.tipWords}>Sign in with a QR code</Text> and scan it with your phone.
          </Text>
        </View>
      </Show>
    </View>
  )

  const Actions = () => (
    <View style={wide() ? look.actions : look.actionsPhone}>
      <Show
        when={done()}
        fallback={
          <>
            <Show when={wide()}>
              <Button variant="ghost" onPress={props.onContinue}>Later</Button>
            </Show>
            <Button shape={wide() ? undefined : "capsule"} loading={unlocking()} onPress={unlock} style={wide() ? look.grow : look.stretch}>
              {unlocking() ? "Setting Up…" : "Set Up Passkey"}
            </Button>
            <Show when={!wide()}>
              <Button variant="ghost" shape="capsule" onPress={props.onContinue} style={look.stretch}>Later</Button>
            </Show>
          </>
        }
      >
        <Button shape={wide() ? undefined : "capsule"} onPress={props.onContinue} style={wide() ? look.grow : look.stretch}>
          <Icon name="check" /> Continue
        </Button>
      </Show>
    </View>
  )

  // Set Up Your Passkey's picture: Google greyed as done, then the passkey, then the phone that signs in anywhere else.
  const Way = (way: { icon: "check-circle" | "user" | "qr-code"; name: string; text: string; done?: boolean }) => (
    <View style={[look.way, way.done && look.wayDone]}>
      <Icon name={way.icon} />
      <View style={look.wayWords}>
        <Text style={look.wayName}>{way.name}</Text>
        <Text style={look.wayText}>{way.text}</Text>
      </View>
    </View>
  )
  const Ways = (size: { width: number; height: number }) => (
    <View style={look.ways(size.width, size.height)}>
      <Show when={google()}>
        <Way icon="check-circle" name="Google" text="Proved who you are, as you joined. Done." done />
      </Show>
      <Way icon="user" name="Your passkey" text="Signs you in and opens your Vault, from now on." />
      <Way icon="qr-code" name="Your phone" text="Scans a code to sign in anywhere else." />
    </View>
  )

  return (
    <View style={look.screen(props.width, props.height)}>
      <Show
        when={wide()}
        fallback={(() => {
          const width = Math.min(props.width, 480)
          const inner = width - 32
          return (
            <ScrollView style={look.scroll(props.width, props.height)}>
              <View style={look.phone(width, safeArea().top + 20, safeArea().bottom + 18)}>
                {props.progress}
                <Brand phone />
                <Ways width={inner} height={Math.round((inner * 3.4) / 4)} />
                <Body />
                <Actions />
              </View>
            </ScrollView>
          )
        })()}
      >
        {(() => {
          const width = Math.min(props.width - 48, 960)
          const side = Math.round((width - 20) / 2.2)
          // As tall as the mockup's picture, never under 330, and what's left of the window under the heading.
          const height = Math.max(260, Math.min(props.height - 148, Math.max(330, Math.round((width - 20 - side) * 0.62))))
          return (
            <View style={look.wide(width)}>
              <Brand />
              <View style={look.columns(height)}>
                <View style={look.side(side)}>
                  <Body />
                  <Actions />
                </View>
                <Ways width={width - 20 - side} height={height} />
              </View>
            </View>
          )
        })()}
      </Show>
    </View>
  )
}
