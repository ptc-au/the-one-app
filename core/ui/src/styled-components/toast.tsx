// A toast: what just happened, in up to three lines, at the foot of the window for a few seconds. Written once on the drawing
// primitives, the same on every host: a portal over the window (#primitives' `Portal`), drawn
// while there are toasts, so it's over whatever was open when the first came.
import { createRoot, createSignal, For, Show } from "solid-js"
import { keydown, viewport } from "#bridge"
import { anchored, createToaster, type Toast } from "../headless-components/toast.ts"
import { Portal, Text, View } from "#primitives"
import { Button } from "./button.tsx"
import { Sheet } from "./sheet.tsx"
import { Details } from "./states.tsx"
import { messages, readable, whole } from "../words.ts"
import { styles } from "../styles.ts"
import { pixels, tokens } from "../tokens.ts"

const look = styles({
  // Over the window's foot, clear of the home indicator and of what a screen anchors it above (a bottom bar, floating
  // actions), as Material's snackbar sits above a bottom app bar and its FAB. Only a toast takes a press: what's
  // around them goes to the screen.
  stack: {
    position: "absolute",
    start: 0,
    end: 0,
    bottom: tokens.length.safeBottom,
    padding: tokens.length.gutter,
    pointerEvents: "none",
  },
  above: (bottom: number) => ({ bottom }),
  list: { alignItems: "center", gap: tokens.grid[2] },
  // A pill on one line, as Raycast's toasts are, and a rounded card on more, as iOS's and Android's are: a radius over half
  // the tallest one line, which clamps to a pill. Its action is after a hairline.
  toast: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.grid[2],
    maxWidth: "100%",
    minHeight: tokens.length.pill,
    paddingStart: tokens.grid[3],
    paddingEnd: tokens.grid[1],
    borderRadius: tokens.radius.window,
    backgroundColor: tokens.colour.panel,
    backdropFilter: tokens.material.glass,
    color: tokens.colour.label,
    font: tokens.type.medium,
    boxShadow: tokens.shadow.window,
    pointerEvents: "auto",
    opacity: { default: 1, entering: 0, exiting: 0 },
    transitionProperty: ["opacity", "translateY", "translateX"],
    transition: tokens.motion.settle,
  },
  // Swiped away, it carries on the way it was going as it fades.
  away: (x: { default: number; exiting: number }, y: { default: number; entering: number; exiting: number }) => ({ translateX: x, translateY: y }),
  alone: { paddingEnd: tokens.grid[3] },
  rule: { width: tokens.length.hairline, alignSelf: "stretch", marginBlock: tokens.grid[2], backgroundColor: tokens.colour.quaternaryLabel },
  title: { flexShrink: 1, minWidth: 0, paddingBlock: tokens.grid[2], lineClamp: 3 },
})

let toaster: ReturnType<typeof createToaster> | undefined

/// `toast("Deleted", { action: { label: "Undo", run: restore } })`: what just happened, in up to three lines, at the foot
/// of the window for a few seconds (an error's longer), with one thing to do about it. What went well needs none: fine is silent.
/// It rests above a screen's bottom bar (`toolbar`, `floatingActions`), never over what it can press, and takes presses only
/// where it is. It's swiped away (down or aside, as Sonner's and Material's are), or by Escape, and waits while a mouse rests on it.
/// An error, as `call` throws it (`.catch(toast)`), or a tool's error as text, says what a person reads of it
/// (`readable`), and with no `action` of its own has Details, which shows the rest, to copy for an agent or for support.
export async function toast(text: string | Error, { action }: { action?: { label: string; run: () => void } } = {}): Promise<void> {
  const all = whole(text)
  if (all !== readable(all)) action ??= { label: messages.details, run: () => details(all) }
  if (!toaster) {
    const made = (toaster = createRoot(() => createToaster()))
    createRoot(() => (keydown((event) => event.key === "Escape" && made.dismissAll()), <Toaster toaster={made} />))
  }
  toaster.show(readable(all), action, all !== readable(all) || text instanceof Error)
}

function Toaster(props: { toaster: ReturnType<typeof createToaster> }) {
  return (
    <Show when={props.toaster.toasts().length}>
      <Portal>
        {/* Their own landmark, a list of them, each named by what it says, as upstream's are, which a screen reader
            moves to; each is read out as it comes (`announce`), not by its place in the page. */}
        <View role="region" aria-label={messages.notifications} style={[look.stack, anchored() > 0 && look.above(anchored())]}>
          <View role="list" style={look.list}>
            <For each={props.toaster.toasts()} keyed={(one) => one.id}>
              {(one) => <Item toaster={props.toaster} toast={one()} />}
            </For>
          </View>
        </View>
      </Portal>
    </Show>
  )
}

function Item(props: { toaster: ReturnType<typeof createToaster>; toast: Toast }) {
  const [away, setAway] = createSignal({ x: 0, y: 0 })
  return (
    <View
      {...props.toaster.item(props.toast.id, ({ x, y }) => setAway({ x: x * viewport().width, y: y * pixels(tokens.grid[16]) }))}
      role="listitem"
      aria-label={props.toast.title}
      style={[look.toast, !props.toast.action && look.alone, look.away({ default: 0, exiting: away().x }, { default: 0, entering: pixels(tokens.grid[4]), exiting: away().y })]}
    >
      <Text style={look.title}>{props.toast.title}</Text>
      <Show when={props.toast.action}>
        {(action) => (
          <>
            <View style={look.rule} />
            <Button variant="ghost" onPress={() => (props.toaster.dismiss(props.toast.id), action().run())}>
              {action().label}
            </Button>
          </>
        )}
      </Show>
    </View>
  )
}

let detail: ((text: string) => void) | undefined

/// Shows all of a tool's error in a sheet: what a person reads of it, then the rest and Copy. What a toast's Details
/// opens.
export function details(text: string): void {
  if (!detail) {
    const [shown, setShown] = createSignal<string>()
    const [open, setOpen] = createSignal(false)
    createRoot(() => (
      <Sheet heading={messages.details} open={open()} onClose={() => setOpen(false)}>
        <Show when={shown()}>
          {(text) => (
            <>
              <Text>{readable(text())}</Text>
              <Details text={text()} />
            </>
          )}
        </Show>
      </Sheet>
    ))
    detail = (text) => (setShown(text), setOpen(true))
  }
  detail(text)
}
