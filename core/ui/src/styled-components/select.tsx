// One of several, from a menu that opens from it: written once on the drawing primitives (#primitives), the same
// on the DOM and on a native host, its menu drawn as the device's own pop-up menus are.
import { For, Show } from "solid-js"
import type { JSX } from "@solidjs/web"
import { Portal, Pressable, ScrollView, Text, View } from "#primitives"
import { os, touch } from "#bridge"
import type { Located } from "../types/ui.d.ts"
import { createSelect, type SelectProps } from "../headless-components/select.ts"
import { Icon } from "./button.tsx"
import { Row } from "./list.tsx"
import { useField } from "../headless-components/field.ts"
import { styles } from "../styles.ts"
import { tokens } from "../tokens.ts"

/** Whose pop-up menu it's drawn as: a Mac's on a computer and the web, an iPhone's pop-up button's under a finger, or
 * Android's dropdown menu on Android. */
type Kind = "computer" | "ios" | "android"
const kind = (): Kind => (!touch() ? "computer" : os() === "Android" ? "android" : "ios")

const look = styles({
  select: { minWidth: 0 },
  face: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.grid[2],
    width: "100%",
    minWidth: 0,
    height: tokens.length.control,
    paddingInline: tokens.grid[3],
    borderRadius: tokens.radius.medium,
    font: tokens.type.field,
    color: tokens.colour.label,
    textAlign: "start",
    cursor: "pointer",
    userSelect: "none",
    backgroundColor: tokens.colour.field,
    boxShadow: { default: tokens.shadow.field, focused: tokens.shadow.focus },
    transitionProperty: ["boxShadow"],
    transition: tokens.motion.quick,
  },
  wrong: { boxShadow: { default: tokens.shadow.wrongEdge, focused: tokens.shadow.wrongFocus } },
  off: { opacity: 0.5, cursor: "default" },
  chosen: { flexGrow: 1, flexShrink: 1, minWidth: 0, lineClamp: 1 },
  placeholder: { color: tokens.colour.secondaryLabel },
  caret: { flexShrink: 0, color: tokens.colour.secondaryLabel },
  catcher: { position: "absolute", top: 0, bottom: 0, start: 0, end: 0, pointerEvents: "auto" },
  // Under its face or above it, once it's measured, as wide as its face on a computer and Android, and as its words
  // on an iPhone, as a pop-up button's menu is.
  placed: (top: number, left: number) => ({ top, left, pointerEvents: "auto" }),
  measuring: { top: 0, left: 0, opacity: 0 },
  wide: (width: number) => ({ width }),
  tall: (maxHeight: number) => ({ maxHeight }),
  list: {
    position: "absolute",
    minWidth: tokens.length.menu,
    overflow: "hidden",
    color: tokens.colour.label,
    backgroundColor: tokens.colour.panel,
    backdropFilter: tokens.material.glass,
    boxShadow: tokens.shadow.window,
    opacity: { default: 1, entering: 0 },
    scale: { default: 1, entering: 0.95 },
    transitionProperty: ["opacity", "scale"],
    transition: tokens.motion.quick,
  },
  computerList: { padding: tokens.grid[1], borderRadius: tokens.radius.medium },
  // An iPhone's: rounder and larger, a line between its items, as UIMenu's.
  iosList: { maxWidth: tokens.length.column, borderRadius: tokens.radius.large },
  // Android's: a little round, its items taller, as Material 3's menu.
  androidList: { paddingBlock: tokens.grid[2], borderRadius: tokens.radius.small },
  item: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2], textAlign: "start", cursor: "pointer", userSelect: "none" },
  computerItem: { minHeight: tokens.grid[8], paddingInline: tokens.grid[2], borderRadius: tokens.radius.small, font: tokens.type.medium, backgroundColor: { hover: tokens.colour.quinaryLabel } },
  iosItem: { minHeight: tokens.length.control, paddingStart: tokens.grid[3], paddingEnd: tokens.grid[4], font: tokens.type.large, backgroundColor: { pressed: tokens.colour.quinaryLabel } },
  androidItem: { minHeight: tokens.grid[12], paddingInline: tokens.grid[4], font: tokens.type.large, backgroundColor: { pressed: tokens.colour.quinaryLabel } },
  // Under a pointer, or the keyboard's; on Android, the one chosen too, as its menus fill it.
  highlighted: { backgroundColor: tokens.colour.quinaryLabel },
  itemOff: { opacity: 0.5, cursor: "default" },
  itemText: { flexGrow: 1, flexShrink: 1, minWidth: 0, lineClamp: 1 },
  // The tick's place, before the words on a Mac and an iPhone, so every item's words line up.
  tick: { flexShrink: 0, width: tokens.grid[4], alignItems: "center" },
  iosTick: { width: tokens.grid[5] },
  hidden: { opacity: 0 },
  // A group's heading, small and grey, as a menu's section titles are.
  group: { paddingInline: tokens.grid[4], paddingTop: tokens.grid[2], paddingBottom: tokens.grid[1], font: tokens.type.small, color: tokens.colour.secondaryLabel, userSelect: "none" },
  computerGroup: { paddingInline: tokens.grid[2] },
  line: { height: tokens.length.hairline, backgroundColor: tokens.colour.quinaryLabel },
  computerLine: { marginBlock: tokens.grid[1], marginInline: tokens.grid[2] },
  // Before an iPhone menu's last group, a band, as UIMenu's between its sections.
  band: { height: tokens.grid[2], backgroundColor: tokens.colour.quinaryLabel },
  androidLine: { marginBlock: tokens.grid[2] },
})

/// `<Field label="Category"><Select.Root items={[{ value: "meals", label: "Meals" }, ...]} value={category()} onValueChange={setCategory} /></Field>`:
/// one of a few, from `items` (one `disabled: true` can't be chosen, and those with a `group` are under its heading), in a menu that opens from it, as React Native's
/// `Picker` has them: `value` and `onValueChange`, told the value chosen, and `placeholder` until something's chosen;
/// with none the first is chosen, as a `<select>` does. `action={{ label: "Add a Card…", onAction: add }}` ends the
/// menu, after a line, with something to do instead. Its menu is the device's own kind, drawn by us: a Mac's pop-up
/// menu on a computer and the web, an iPhone's pop-up button menu, Android's dropdown menu, with what's chosen ticked;
/// it opens under it, or above it where there isn't room, and scrolls where it's longer than the room. The arrow keys
/// choose, and Escape and a press elsewhere close it.
/// `<List><Select.Row start={<Icon name="bank" />} heading="Payment Destination" items={...} value={...} onValueChange={...} /></List>`:
/// the same, as a row of a list, as iOS's Settings has one: its heading, what's chosen under it, and the menu opening
/// under the row.
export const Select = { Root: SelectRoot, Row: SelectRow }

/** Its mark: Apple's up-and-down chevrons on Apple's devices and computers, Material's triangle on Android. */
const Caret = () => (
  <View style={look.caret}>
    <Icon name={kind() === "android" ? "caret-down-fill" : "caret-up-down"} />
  </View>
)

function SelectRoot(props: SelectProps) {
  const field = useField()
  const select = createSelect(props, { disabled: () => !!field?.disabled() })
  return (
    <View style={look.select}>
      <Pressable
        {...select.face()}
        aria-label={props["aria-label"] ?? field?.label()}
        aria-description={field?.message()}
        aria-invalid={field?.invalid() ? "true" : undefined}
        onPress={(event: Located) => select.toggle(event)}
        style={[look.face, field?.invalid() && look.wrong, select.off() && look.off]}
      >
        <Text style={[look.chosen, !select.text() && look.placeholder]}>{select.text() || props.placeholder || " "}</Text>
        <Caret />
      </Pressable>
      <Opened select={select} action={props.action} />
    </View>
  )
}

function SelectRow(props: SelectProps & { heading: JSX.Element; start?: JSX.Element }) {
  // An iPhone's pop-up menu opens at a row's end, under where its mark is.
  const select = createSelect(props, { disabled: () => false }, { align: () => (kind() === "ios" ? "end" : "start") })
  return (
    <View onKeyDown={select.face().onKeyDown}>
      <Row start={props.start} heading={props.heading} text={select.text() || props.placeholder} chevron={false} end={<Caret />} onPress={(event) => event && select.toggle(event)} />
      <Opened select={select} action={props.action} />
    </View>
  )
}

/** Its menu, open: over the page, under or above what opened it. */
function Opened(props: { select: ReturnType<typeof createSelect>; action?: SelectProps["action"] }) {
  const select = props.select
  const k = kind
  return (
    <Show when={select.at()}>
      {(face) => (
        <Portal>
          <Pressable {...select.outside()} style={look.catcher} />
          <View
            {...select.list()}
            style={[
              look.list,
              k() === "computer" && look.computerList,
              k() === "ios" && look.iosList,
              k() === "android" && look.androidList,
              k() !== "ios" && look.wide(face().width),
              select.placed() ? look.placed(select.placed()!.y, select.placed()!.x) : look.measuring,
            ]}
          >
            <ScrollView style={look.tall(select.room())}>
              <For each={select.items()}>
                {(item, i) => (
                  <>
                    <Show when={item.group && item.group !== select.items()[i() - 1]?.group}>
                      <Show when={i() > 0}>
                        <View style={[k() === "ios" ? look.band : look.line, k() === "computer" && look.computerLine, k() === "android" && look.androidLine]} />
                      </Show>
                      <Text aria-hidden="true" style={[look.group, k() === "computer" && look.computerGroup]}>{item.group}</Text>
                    </Show>
                    <Show when={k() === "ios" && i() > 0 && (!item.group || item.group === select.items()[i() - 1]?.group)}>
                      <View style={look.line} />
                    </Show>
                    <Pressable
                      {...select.option(item, i)}
                      style={[
                        look.item,
                        k() === "computer" && look.computerItem,
                        k() === "ios" && look.iosItem,
                        k() === "android" && look.androidItem,
                        ((k() === "computer" && i() === select.highlighted()) || (k() === "android" && select.chosen() === select.value(item))) && look.highlighted,
                        select.itemOff(item) && look.itemOff,
                      ]}
                    >
                      <Show when={k() !== "android"}>
                        <View style={[look.tick, k() === "ios" && look.iosTick, select.chosen() !== select.value(item) && look.hidden]}>
                          <Icon name="check" />
                        </View>
                      </Show>
                      <Text style={look.itemText}>{select.label(item)}</Text>
                      <Show when={k() === "android" && select.chosen() === select.value(item)}>
                        <Icon name="check" />
                      </Show>
                    </Pressable>
                  </>
                )}
              </For>
              <Show when={props.action}>
                {(action) => (
                  <>
                    <View style={[k() === "ios" ? look.band : look.line, k() === "computer" && look.computerLine, k() === "android" && look.androidLine]} />
                    <Pressable
                      {...select.action()}
                      style={[
                        look.item,
                        k() === "computer" && look.computerItem,
                        k() === "ios" && look.iosItem,
                        k() === "android" && look.androidItem,
                        k() === "computer" && select.highlighted() === select.items().length && look.highlighted,
                      ]}
                    >
                      <Show when={k() === "android" && action().icon}>{(icon) => <Icon name={icon()} />}</Show>
                      <Show when={k() !== "android"}>
                        <View style={[look.tick, k() === "ios" && look.iosTick]} />
                      </Show>
                      <Text style={look.itemText}>{action().label}</Text>
                      <Show when={k() === "ios" && action().icon}>{(icon) => <Icon name={icon()} />}</Show>
                    </Pressable>
                  </>
                )}
              </Show>
            </ScrollView>
          </View>
        </Portal>
      )}
    </Show>
  )
}
