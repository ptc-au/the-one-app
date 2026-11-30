// A select, with its state and no look: what's chosen, whether its list is open and where, and the one its keys are
// on. From Vercel's UI SDK (Apache-2.0) at ab55044caee66cc8228fa7ed3525088a1b7b5af7,
// packages/core/src/components/select/select-keyboard.ts and select-api.ts: the keyboard stays on its face (a
// combobox) and says which option it's on (`aria-activedescendant`); closed, the arrows choose the next one, as a
// Mac's pop-up button's do, and a letter the next that starts with it, as a `<select>`'s; open, the arrows, Home and
// End move through the options, skipping those that can't be chosen, and on to its action at the end, a letter to the
// next that starts with it, Enter and Space (a press of its face) choose, and Escape, Tab, the keyboard leaving, a press
// outside and the device's back close it. Its list opens under its face, lined up with its start or its end, flipped
// above where there isn't room, and as tall as the room on the side it opens, where it scrolls. On our host's layout
// (`onLayout`, `viewport()`).
import { createEffect, createSignal } from "solid-js"
import { direction, safeArea, viewport } from "#bridge"
import { createControllableSignal } from "../behavior-primitives/controllable.ts"
import { createDismissable } from "../behavior-primitives/dismissable.ts"
import { computePlacement } from "../behavior-primitives/placement.ts"
import { createTypeahead, isTypeaheadKey } from "../behavior-primitives/typeahead.ts"
import { pixels, tokens } from "../tokens.ts"
import type { Action, Keyed, Laid, Located, Rect } from "../types/ui.d.ts"

/** One of what a select chooses from: what it's chosen as, what it says, whether it can't be chosen, and the group
 * it's under, a small heading over the first of each, as a menu's sections are. */
export type Choice = { value: string; label: string; disabled?: boolean; group?: string }

/** A `Select.Root`'s props: what it chooses from (`items`), what's chosen (`value`), and what's told of a choice
 * (`onValueChange`), as React Native's `Picker` has them. */
export interface SelectProps {
  items: Choice[]
  value?: string
  defaultValue?: string
  placeholder?: string
  disabled?: boolean
  "aria-label"?: string
  onValueChange?: (value: string) => void
  /** Something to do instead of choosing, at the list's end after a line, as "Add a card…" ends a macOS pop-up's. */
  action?: Action
}

let selects = 0

/** `const select = createSelect(props, { disabled })`: one select's state, and the props of each of its parts. */
export function createSelect(props: SelectProps, field: { disabled: () => boolean }, place: { align: () => "start" | "end" } = { align: () => "start" }) {
  const id = `select-${++selects}`
  const items = () => props.items
  const value = (item: Choice) => item.value
  const label = (item: Choice) => item.label
  const itemOff = (item: Choice) => !!item.disabled
  const [own, setOwn] = createControllableSignal<string>({ value: () => props.value, defaultValue: () => props.defaultValue, onChange: (value) => props.onValueChange?.(value) })
  // With nothing chosen and nothing to say so, the first is, as a `<select>`'s is.
  const chosen = () => own() ?? (props.placeholder ? undefined : props.items[0]?.value)
  const off = () => !!props.disabled || field.disabled()
  // Where its face is drawn while its list is open, which the list opens from, and the list's size once measured.
  const [at, setAt] = createSignal<Rect>()
  const [size, setSize] = createSignal<{ width: number; height: number }>()
  const [highlighted, setHighlighted] = createSignal(0)
  const typeahead = createTypeahead()
  const close = () => setAt(undefined)
  const layer = createDismissable({ open: () => !!at(), onDismiss: close })
  createEffect(() => !!at(), () => void (setSize(undefined), typeahead.reset()))
  const index = () => items().findIndex((item) => value(item) === chosen())
  const choose = (item: Choice) => {
    if (itemOff(item)) return
    close()
    setOwn(value(item))
  }
  // Its action is the one after the last option, which the keys reach as they reach an option.
  const act = () => {
    close()
    props.action?.onAction()
  }
  const last = () => items().length + (props.action ? 1 : 0)
  const pick = (at: number) => (at === items().length ? act() : items()[at] && choose(items()[at]))
  const open = (face: Rect) => {
    if (off()) return
    setHighlighted(Math.max(0, index()))
    setAt({ x: face.x, y: face.y, width: face.width, height: face.height })
  }
  // The next that can be chosen, `by` one way or the other from `from`, or the first or the last.
  const step = (from: number, by: number, open = true) => {
    const all = items()
    for (let next = from + by; next >= 0 && next < (open ? last() : all.length); next += by) if (next === all.length || !itemOff(all[next])) return next
  }
  const margin = () => pixels(tokens.grid[2])
  const gap = () => pixels(tokens.grid[1])
  // The window inside its safe area, clear of a phone's status bar and home indicator.
  const visible = () => {
    const window = viewport()
    const safe = safeArea()
    return { x: safe.left, y: safe.top, width: window.width - safe.left - safe.right, height: window.height - safe.top - safe.bottom }
  }
  /** How tall its list may be: the room on the side of its face it opens, the larger, so a long one scrolls there. */
  const room = () => {
    const face = at()
    if (!face) return 0
    const { y, height } = visible()
    return Math.max(face.y - y, y + height - face.y - face.height) - gap() - margin()
  }
  const placed = () => {
    const face = at()
    const measured = size()
    if (!face || !measured) return
    return computePlacement(face, measured, visible(), { side: "bottom", align: place.align(), sideOffset: gap(), alignOffset: 0, collisionPadding: margin(), rtl: direction() === "rtl" })
  }
  const keyed = (event: Keyed) => {
    if (off()) return
    const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (by) {
      event.preventDefault()
      if (!at()) {
        const next = step(index(), by, false)
        if (next !== undefined) choose(items()[next])
      } else setHighlighted((now) => step(now, by) ?? now)
    } else if (at() && (event.key === "Home" || event.key === "End")) {
      event.preventDefault()
      const next = event.key === "Home" ? step(-1, 1) : step(last(), -1)
      if (next !== undefined) setHighlighted(next)
    } else if (at() && event.key === "Tab") close()
    else if (at() && layer.keydown(event)) return
    else if (isTypeaheadKey(event)) {
      const all = items()
      const found = typeahead(event.key, all.map((item) => (itemOff(item) ? "" : label(item))), at() ? highlighted() : index())
      if (found < 0) return
      event.preventDefault()
      if (at()) setHighlighted(found)
      else choose(all[found])
    }
  }
  const option = (index: number) => `${id}-${index}`
  return {
    items,
    value,
    label,
    itemOff,
    chosen,
    off,
    at,
    placed,
    room,
    highlighted,
    /** What its face says: the label of what's chosen. */
    text: () => items().find((item) => value(item) === chosen())?.label ?? "",
    choose,
    face: () => ({
      role: "combobox" as const,
      "aria-haspopup": "listbox" as const,
      "aria-controls": id,
      get "aria-expanded"() {
        return at() ? ("true" as const) : ("false" as const)
      },
      get "aria-activedescendant"() {
        return at() ? option(highlighted()) : undefined
      },
      get "aria-disabled"() {
        return off() ? ("true" as const) : undefined
      },
      onKeyDown: keyed,
      onBlur: close,
    }),
    /** Opens its list under its face; open, chooses the option it's on. Enter and Space press the face, as a
     * button's, which is how they open it and choose: a native host presses what has the keyboard on either, which a
     * `keydown`'s `preventDefault` comes too late to stop (renderer's `Screen::key`), so the face's keys leave them to
     * its press. While it's open, a pointer's press lands on what's around the list, so a press of the face is a key's. */
    toggle: (event: Located) => {
      if (!at()) return open(event.currentTarget.getBoundingClientRect())
      pick(highlighted())
    },
    outside: () => layer.outside,
    list: () => ({
      role: "listbox" as const,
      id,
      onLayout: (event: Laid) => {
        const { width, height } = event.currentTarget.getBoundingClientRect()
        setSize({ width, height })
      },
    }),
    option: (item: Choice, index: () => number) => ({
      role: "option" as const,
      get id() {
        return option(index())
      },
      get "aria-selected"() {
        return chosen() === value(item) ? ("true" as const) : ("false" as const)
      },
      get "aria-disabled"() {
        return itemOff(item) ? ("true" as const) : undefined
      },
      tabIndex: -1 as const,
      onPress: () => choose(item),
      onPointerEnter: () => setHighlighted(index()),
    }),
    /** Its action, after its options: a press, or Enter on it, does it and closes the list. */
    action: () => ({
      role: "option" as const,
      id: option(items().length),
      "aria-selected": "false" as const,
      tabIndex: -1 as const,
      onPress: act,
      onPointerEnter: () => setHighlighted(items().length),
    }),
  }
}
