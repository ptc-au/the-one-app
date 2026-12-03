// What's over the page, as a system's own: a sheet, up from the foot of a narrow window and in the middle of a wide
// one, and an alert, a question that stops everything until it's answered. Written once on the drawing
// primitives, the same on every host: each a `Modal` (#primitives) over the window.
import { children, createContext, createRoot, createSignal, Show, useContext } from "solid-js"
import type { JSX } from "@solidjs/web"
import { Modal, Pressable, ScrollView, Text, View } from "#primitives"
import type { Rect } from "../drawing-primitives/renderer.ts"
import { touch, viewport } from "#bridge"
import { Button, Icon } from "./button.tsx"
import { messages } from "../words.ts"
import { createMoved, Room, Within } from "./screen.tsx"
import { negative, styles } from "../styles.ts"
import { pixels, tokens } from "../tokens.ts"
import { createDialog, createPull, type DialogProps } from "../headless-components/dialog.ts"

/** Where a sheet is in the middle of the window, not at its foot: a window 40rem wide or more. */
const wide = () => viewport().width >= 640

/** An opacity by state. */
type Fade = { default: number; entering: number; exiting: number }

const look = styles({
  // Presented in a part of the window, it's drawn as a window is there: clipped to its rounded corners.
  context: (top: number, left: number, width: number, height: number) => ({ position: "absolute", top, left, width, height, overflow: "hidden", borderRadius: tokens.radius.window }),
  scrim: {
    position: "absolute", top: 0, bottom: 0, start: 0, end: 0, backgroundColor: tokens.colour.overlay, pointerEvents: "auto",
    transitionProperty: ["opacity"], transition: tokens.motion.travel,
  },
  // What's open as it comes into sight isn't `entering` (`createMoved`): it's drawn where it is.
  fades: (opacity: Fade) => ({ opacity }),
  place: { position: "absolute", top: 0, bottom: 0, start: 0, end: 0, alignItems: "stretch", justifyContent: "flex-end" },
  middle: { alignItems: "center", justifyContent: "center", padding: tokens.grid[4] },
  panel: {
    maxHeight: "92%", backgroundColor: tokens.colour.elevated, color: tokens.colour.label, boxShadow: tokens.shadow.window,
    borderTopStartRadius: tokens.radius.large, borderTopEndRadius: tokens.radius.large, pointerEvents: "auto", overflow: "hidden",
    // Up from the foot, it reaches the window's edge, and what's in it stays clear of the home indicator and the
    // keyboard, as an iPhone's sheet's does.
    paddingBottom: tokens.length.safeBottom,
    transitionProperty: ["translateY", "opacity", "scale"], transition: tokens.motion.travel,
  },
  rises: (translateY: { default: number; entering: number | "100%"; exiting: "100%" }) => ({ translateY }),
  floating: { width: "100%", maxWidth: tokens.length.sheet, borderRadius: tokens.radius.window, paddingBottom: 0, translateY: 0 },
  appears: (opacity: Fade, scale: { default: number; entering: number; exiting: number }) => ({ opacity, scale }),
  // On a computer, a panel of glass over the window, as Raycast's.
  glass: { backgroundColor: tokens.colour.panel, backdropFilter: tokens.material.glass },
  grabber: { alignSelf: "center", width: tokens.grid[10], height: tokens.length.grabber, marginTop: tokens.length.grabberGap, borderRadius: tokens.radius.full, backgroundColor: tokens.colour.quaternaryLabel },
  header: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2], paddingBlock: tokens.grid[2], paddingStart: tokens.length.gutter, paddingEnd: tokens.grid[2] },
  heading: { flexGrow: 1, minWidth: 0, font: tokens.type.large, fontWeight: tokens.weight.semibold, lineClamp: 2 },
  computerHeading: { font: tokens.type.barTitle, fontWeight: tokens.weight.semibold },
  centred: { textAlign: "center" },
  // It scrolls within the panel, as long as the panel lets it be: a flex item is otherwise never shorter than what's
  // in it.
  body: { minHeight: 0, gap: tokens.length.gutter, paddingTop: tokens.grid[1], paddingInline: tokens.length.gutter, paddingBottom: tokens.length.gutter },
  alert: { width: "100%", maxWidth: tokens.length.alert, gap: tokens.grid[2.5], paddingTop: tokens.grid[5], paddingInline: tokens.grid[4], paddingBottom: tokens.grid[4], borderRadius: tokens.radius.window },
  text: { color: tokens.colour.secondaryLabel },
  footer: { flexDirection: "row", flexWrap: "wrap-reverse", gap: tokens.grid[2], marginTop: tokens.grid[1.5] },
  half: { flexGrow: 1, flexBasis: "45%" },
})

/// `<PresentationContext value={() => card()}>…</PresentationContext>`: where in the window the sheets and alerts of
/// what's in it are presented, dimming only that, as UIKit's `definesPresentationContext` has a view controller's: a
/// panel's pane of glass, as a launcher's card is, whose page draws nothing outside its panes. The whole window
/// unless said.
export const PresentationContext = createContext<() => Rect | undefined>(() => undefined)

/// What a sheet and an alert share: shown over the window, or the part of it presented in (`PresentationContext`),
/// in a modal layer while `open`, with what's around it dimmed, drawn going as it closes; Escape, the device's back
/// and a press on what's around it close it, each calling `onClose`.
function Over(props: DialogProps & { children: (dialog: ReturnType<typeof createDialog>, moved: () => boolean) => JSX.Element }) {
  const dialog = createDialog(props)
  const within = useContext(PresentationContext)
  // One open as its page comes into sight (a link's, behind a `Loading`) is drawn open, not slid in.
  const moved = createMoved(() => props.open)
  const over = () => (
    <>
      <Pressable {...dialog.outside()} style={[look.scrim, look.fades({ default: 1, entering: moved() ? 0 : 1, exiting: 0 })]} />
      {props.children(dialog, moved)}
    </>
  )
  return (
    <Show when={props.open}>
      <Modal>
        <Within value={() => true}>
          <Show when={within()} fallback={over()}>
            {(part) => <View style={look.context(part().y, part().x, part().width, part().height)}>{over()}</View>}
          </Show>
        </Within>
      </Modal>
    </Show>
  )
}

/// `<Sheet heading="Add note" open={adding()} onClose={() => setAdding(false)}>...</Sheet>`: something to fill in
/// or look at, over the page: up from the foot of a narrow window, in the middle of a wide one, while `open`.
/// Escape, the device's back, a press outside and a pull down close it too: each calls `onClose`, which sets
/// `open` false. `autoFocus` on a field in it brings up a phone's keyboard as it opens.
export function Sheet(props: { heading?: JSX.Element; open?: boolean; onClose?: () => void; children?: JSX.Element }) {
  const pull = createPull({ enabled: () => !wide(), onClose: () => props.onClose?.() })
  return (
    <Over open={props.open} onClose={props.onClose}>
      {(dialog, moved) => (
        <View style={[look.place, wide() && look.middle]}>
          <View
            {...dialog.content("dialog")}
            aria-label={typeof props.heading === "string" ? props.heading : undefined}
            {...pull}
            style={[look.panel, look.rises({ default: 0, entering: moved() ? "100%" : 0, exiting: "100%" }), wide() && look.floating, wide() && look.appears({ default: 1, entering: moved() ? 0 : 1, exiting: 0 }, { default: 1, entering: moved() ? 0.97 : 1, exiting: 0.97 }), !touch() && look.glass]}
          >
            <Show when={!wide()}>
              <View aria-hidden="true" style={look.grabber} />
            </Show>
            <View role="banner" style={look.header}>
              <Text role="heading" aria-level={2} style={[look.heading, !touch() && look.computerHeading]}>
                {props.heading}
              </Text>
              <Button variant="ghost" size="icon" aria-label={messages.close} onPress={() => props.onClose?.()}>
                <Icon name="x" />
              </Button>
            </View>
            <ScrollView style={look.body}>
              <Room value={() => (wide() ? Math.min(viewport().width, pixels(tokens.length.sheet)) : viewport().width)}>{props.children}</Room>
            </ScrollView>
          </View>
        </View>
      )}
    </Over>
  )
}

/// `<Alert heading="Vault wants to use a key" text="Sent only to api.github.com." open={!!asking()} onClose={() => setAsking()} action={<><Button variant="outline" onPress={decline}>Don't Allow</Button><Button onPress={allow}>Allow</Button></>}>...</Alert>`:
/// a question that stops everything until it's answered, as a system's permission prompt does, in the middle of the
/// window while `open`: its `heading`, its grey `text`, what's chosen or typed for it, then its buttons (`action`),
/// sharing the row while two fit, and otherwise one over the other, the first below, as iOS lays them out. The first is
/// what does least (Cancel, Don't Allow), which has the keyboard as it opens, as WAI-ARIA's alertdialog pattern asks.
/// `confirm` asks a question with only Cancel and OK; this is for one that needs more. Escape and the device's back
/// close it too, which calls `onClose`, and the app sets `open` false.
export function Alert(props: { heading: JSX.Element; text?: JSX.Element; open?: boolean; onClose?: () => void; action?: JSX.Element; children?: JSX.Element }) {
  const actions = children(() => props.action)
  return (
    <Over open={props.open} onClose={props.onClose}>
      {(dialog, moved) => (
        <View style={[look.place, look.middle]}>
          <View
            {...dialog.content("alertdialog")}
            aria-label={typeof props.heading === "string" ? props.heading : undefined}
            style={[look.panel, look.floating, look.appears({ default: 1, entering: moved() ? 0 : 1, exiting: 0 }, { default: 1, entering: moved() ? 0.97 : 1, exiting: 0.97 }), !touch() && look.glass, look.alert]}
          >
            <Text role="heading" aria-level={2} style={[look.heading, !touch() && look.computerHeading, look.centred]}>
              {props.heading}
            </Text>
            <Show when={props.text}>
              <Text style={[look.text, look.centred]}>{props.text}</Text>
            </Show>
            <Room value={() => pixels(tokens.length.alert)}>{props.children}</Room>
            <Show when={props.action}>
              <View style={look.footer}>{actions.toArray().map((action) => <View style={look.half}>{action}</View>)}</View>
            </Show>
          </View>
        </View>
      )}
    </Over>
  )
}

/** What `confirm` asks. */
export interface Question {
  heading: string
  text?: string
  action?: string
  /** What the other button says, Cancel unless said: Don't Allow, for a permission. */
  cancel?: string
  destructive?: boolean
}

let ask: ((question: Question) => Promise<boolean>) | undefined

/// `await confirm({ heading: "Delete this note?", text: "It can't be brought back.", action: "Delete", destructive: true })`:
/// asks before doing what can't be undone. → whether `action` (OK unless said) was chosen; Cancel (or `cancel`), Escape
/// and a press outside are no.
export function confirm(question: Question): Promise<boolean> {
  if (!ask) {
    const [asked, setAsked] = createSignal<Question>()
    const [open, setOpen] = createSignal(false)
    let answer: (yes: boolean) => void = () => {}
    const answered = (yes: boolean) => (setOpen(false), answer(yes))
    createRoot(() => (
      <Alert
        heading={asked()?.heading}
        text={asked()?.text}
        open={open()}
        onClose={() => answered(false)}
        action={
          <>
            <Button variant="secondary" onPress={() => answered(false)}>
              {asked()?.cancel || messages.cancel}
            </Button>
            <Button variant={asked()?.destructive ? "destructive" : "default"} onPress={() => answered(true)}>
              {asked()?.action || messages.ok}
            </Button>
          </>
        }
      />
    ))
    ask = (question) => new Promise<boolean>((done) => ((answer = done), setAsked(question), setOpen(true)))
  }
  return ask(question)
}

