// The one screen someone signs in on, written once on the drawing primitives (#primitives): the same where the
// network's sign-in pages show it in a browser, and in the app's own window before it's in.
import { children, createSignal, Show } from "solid-js"
import type { JSX } from "@solidjs/web"
import { Image, Text, View } from "#primitives"
import { copy } from "#bridge"
import { Button, Icon, Spinner } from "./button.tsx"
import { styles } from "../styles.ts"
import { tokens } from "../tokens.ts"

const look = styles({
  // In the middle of the window, which it's the whole of.
  screen: {
    flexGrow: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.grid[6],
    paddingTop: tokens.length.safeTop,
    paddingBottom: tokens.length.safeBottom,
    paddingInline: tokens.length.gutter,
    textAlign: "center",
  },
  part: { maxWidth: tokens.length.narrow, gap: tokens.grid[1], alignItems: "center" },
  // What else it asks, as wide as it may be: a field has no width of its own.
  asks: { width: "100%", maxWidth: tokens.length.narrow, gap: tokens.grid[1], textAlign: "start" },
  mark: { width: tokens.length.mark, height: tokens.length.mark },
  heading: { font: tokens.type.largeTitle },
  grey: { color: tokens.colour.secondaryLabel },
  shown: { font: tokens.type.largeTitle, fontFamily: tokens.font.mono },
  // As wide as its part, so its words wrap there: Taffy (0.15.1) sizes a row of one line by everything in it, where a
  // browser fits it to the room it has, so a centred one ran past both sides of a phone (21 Nov).
  said: { alignSelf: "stretch", flexDirection: "row", gap: tokens.grid[2.5], alignItems: "flex-start", textAlign: "start" },
  problem: { color: tokens.colour.red },
  // A warning's symbol is orange, its words the label's: orange words fall short of 4.5:1 on light surfaces.
  warns: { color: tokens.colour.orange },
  symbol: { paddingTop: tokens.grid[0.5] },
  words: { flexShrink: 1 },
  status: { flexDirection: "row", gap: tokens.grid[2], alignItems: "center", color: tokens.colour.secondaryLabel },
  // As wide as its widest button, which the other is too.
  answers: { maxWidth: tokens.length.narrow, gap: tokens.grid[2] },
  // `stop` first, then the button, side by side.
  beside: { flexDirection: "row-reverse" },
  half: { flexGrow: 1 },
  // What's for someone new, under the ways in, a line between, as Apple's and Google's sign-in screens have "New to …?".
  first: { alignSelf: "center", width: "100%", maxWidth: tokens.length.narrow, alignItems: "center", gap: tokens.grid[1] },
  line: { alignSelf: "stretch", height: tokens.length.hairline, backgroundColor: tokens.colour.quinaryLabel, marginBottom: tokens.grid[3] },
})

/// A code's groups, two to a line at most: a code read off one screen and typed or checked on another breaks between
/// pairs of groups (no-break spaces inside a pair), as Apple shows a verification code, never three and a lone fourth.
const inPairs = (code: string) =>
  code
    .split(" ")
    .reduce<string[]>((pairs, group, at) => (at % 2 ? [...pairs.slice(0, -1), `${pairs.at(-1)}\u00a0${group}`] : [...pairs, group]), [])
    .join(" ")

/// `<SignIn mark={logo} heading="Sign in" button="Sign in" onSignIn={passkey} />`: the one screen someone signs in on,
/// wherever it's shown: the `mark` of whose it is (a picture's address, or what draws one), a `heading` and one
/// `button`. `onSignIn` asks them, and what it throws is shown above the button to try again, as a `problem` given
/// is. A `code` is shown big, under a grey `note` that says what to do with it, with Copy, as a phone's finger can't
/// select words drawn on the web's canvas. A `warning` says who will act as them
/// if they do, and stays until they have. `stop` is a second button, for saying no, which `onStop` does. `done` is
/// the one line that's left once they've answered. `status` is what's under way while there's nothing to press yet, a
/// spinner and one line where the buttons go; with `quiet` the button is one of two ways on while it's under way, an
/// outline, under the status, and not the one to press. With `beside`, `stop` goes beside the button, before it, as a
/// consent page's Cancel and Allow do. Return in a field it asks does what the button does. What else
/// it asks, such as a `Field` for their name, goes in it, above the button. `setup` is for someone new, under a line
/// and "First time?", a quiet button that `onSetup` does; `more` is one quiet button under it all, which `onMore` does.
export function SignIn(props: {
  mark?: string | JSX.Element
  markDark?: string
  setup?: JSX.Element
  onSetup?: () => unknown
  more?: JSX.Element
  onMore?: () => unknown
  heading?: JSX.Element
  button?: JSX.Element
  quiet?: boolean
  onSignIn?: () => unknown
  problem?: JSX.Element
  code?: JSX.Element
  note?: JSX.Element
  warning?: JSX.Element
  stop?: JSX.Element
  onStop?: () => unknown
  beside?: boolean
  done?: JSX.Element
  status?: JSX.Element
  children?: JSX.Element
}) {
  const [working, setWorking] = createSignal<"sign-in" | "stop">()
  const [problem, setProblem] = createSignal<string>()
  const [copied, setCopied] = createSignal(false)
  // What else it asks, made once, and nothing where each part of it is left out (`{asks && <Field>…}`).
  const asked = children(() => props.children)

  const respond = (which: "sign-in" | "stop", does: () => unknown) => async () => {
    if (working()) return
    setProblem()
    setWorking(which)
    try {
      await does()
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setWorking()
    }
  }

  return (
    <View
      role="main"
      style={look.screen}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !props.button || props.status || props.quiet || props.done) return
        event.preventDefault()
        respond("sign-in", () => props.onSignIn?.())()
      }}
    >
      {/* Drawn afresh as it changes, as a picture's address may give way to what draws one (a consent page's logos). */}
      <Show when={props.mark} keyed>
        {(mark) => (typeof mark === "string" ? <Image src={mark} srcDark={props.markDark} alt="" style={look.mark} /> : mark)}
      </Show>
      <Text role="heading" aria-level={1} style={look.heading}>
        {props.heading}
      </Text>
      <Answers />
      <Show when={props.setup && !props.done && !props.status}>
        <View style={look.first}>
          <View aria-hidden="true" style={look.line} />
          <Text style={look.grey}>First time?</Text>
          <Button variant="ghost" onPress={() => props.onSetup?.()}>
            {props.setup}
            <Icon name="arrow-right" along />
          </Button>
        </View>
      </Show>
      <Show when={props.more && !props.done && !props.status}>
        <Button variant="ghost" onPress={() => props.onMore?.()}>
          {props.more}
        </Button>
      </Show>
    </View>
  )

  /** What it says and asks, and its buttons, or the one line that's left once they've answered. */
  function Answers() {
    return (
      <Show
        when={!props.done}
        fallback={
          <View style={look.part}>
            <Text style={look.grey}>{props.done}</Text>
          </View>
        }
      >
        <Show when={props.code}>
          <View style={look.part}>
            <Text style={look.grey}>{props.note}</Text>
            <Text style={look.shown}>{inPairs(String(props.code))}</Text>
            <Button variant="ghost" onPress={() => copy(String(props.code)).then(() => setCopied(true))}>
              {copied() ? "Copied" : "Copy"}
            </Button>
          </View>
        </Show>
        <Show when={props.warning}>
          <View style={look.part}>
            <View style={look.said}>
              <View style={[look.symbol, look.warns]}>
                <Icon name="warning-circle" />
              </View>
              <Text style={look.words}>{props.warning}</Text>
            </View>
          </View>
        </Show>
        <Show when={asked.toArray().some(Boolean)}>
          <View style={look.asks}>{asked()}</View>
        </Show>
        <Show when={problem() ?? props.problem}>
          <View style={look.part}>
            <View role="alert" style={[look.said, look.problem]}>
              <View style={look.symbol}>
                <Icon name="warning-circle" />
              </View>
              <Text style={look.words}>{problem() ?? props.problem}</Text>
            </View>
          </View>
        </Show>
        <Show when={props.status}>
          <View role="status" style={look.status}>
            <Spinner />
            <Text>{props.status}</Text>
          </View>
        </Show>
        <Show when={props.button && (!props.status || props.quiet)}>
          <View style={[look.answers, props.beside && look.beside]}>
            <Button variant={props.quiet ? "outline" : "default"} loading={working() === "sign-in"} disabled={!!working()} style={props.beside ? look.half : undefined} onPress={respond("sign-in", () => props.onSignIn?.())}>
              {props.button}
            </Button>
            <Show when={props.stop}>
              <Button variant="outline" loading={working() === "stop"} disabled={!!working()} style={props.beside ? look.half : undefined} onPress={respond("stop", () => props.onStop?.())}>
                {props.stop}
              </Button>
            </Show>
          </View>
        </Show>
      </Show>
    )
  }
}
