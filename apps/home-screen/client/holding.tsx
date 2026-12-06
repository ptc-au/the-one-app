import { For, onSettled, Show, untrack } from "solid-js"
import { covers, haptic, Icon, type IconName, keydown, pinShortcut, Pressable, Text, toast, View, viewport } from "ui"
import { type Held } from "./machine.ts"
import { type Entrypoint, type Item, type Widget as WidgetItem } from "./types.ts"
import { corner } from "./layout.ts"
import { looks } from "./looks.ts"
import { home, state, pins, room, laidPage, windowWidth } from "./store.ts"
import { type Owner, owners, draft, addable, addToHome, removeFromHome, removableFrom, removeFromLibrary } from "./owners.ts"
import { AppIcon, Card, Tile } from "./tiles.tsx"

/// What a finger holds, lifted over the dimmed Home Screen, as a phone's is, with its menu beside it, which grows out of
/// it with a spring: Edit Home Screen and Remove App on a Home page; in the App Library, Add to Home Screen, onto any
/// Home Screen whoever holds it arranges where it opens, and Remove App for one added from the App Store, which takes
/// it out of the App Library it was added to. Moving the finger, or on a Home
/// page holding it a while longer, carries it into editing; anywhere else, Escape, a tap beside it or the device's own
/// back puts it down.
export function Holding(props: { owner: Owner; index: number; held: Held }) {
  const dismiss = () => state().matches("holding") && home.send({ type: "dismiss" })
  const edit = () => home.send({ type: "edit", editing: draft(props.owner, props.index) })
  const removing = () => {
    const [owner, index, held] = [props.owner, props.index, props.held]
    dismiss()
    removeFromHome(owner, index, held.page, held.index, held.item!)
  }
  const adding = (owner: Owner) => () => {
    dismiss()
    addToHome(owner, untrack(owners).indexOf(owner), props.held.item!)
  }
  onSettled(() => {
    haptic("medium")
    const shut = covers(dismiss)
    const keys = keydown((event) => event.key === "Escape" && dismiss())
    return () => (shut(), keys())
  })
  // Where it is in the window, which its menu is under, or over where there's no room under it.
  const held = props.held.rect ?? { x: 0, y: 0, width: 0, height: 0 }
  const scale = untrack(room).scale
  const [width, height] = [untrack(viewport).width, untrack(viewport).height]
  const below = held.y + held.height < height * 0.6
  const left = Math.max(12, Math.min(width - 252, held.x))
  const item = props.held.item
  const library = props.held.from === "library"
  // It's added from the App Library to any Home Screen whoever holds it may arrange where it opens: theirs, a group's
  // they edit, and everyone's if they own the network.
  const adds = library && item ? untrack(owners).filter((owner) => addable(item, owner)) : []
  // An app the device's own home screen opens by its link alone: one that opens for whoever opens it, not a group.
  const app = item && !item.widget ? (item as Entrypoint) : undefined
  const pinnable = pins() && !!app && !app.subject
  // One added to an App Library from the App Store, which whoever holds it may take out of it.
  const whose = library ? removableFrom(props.held.listed) : undefined
  const unlisting = () => {
    dismiss()
    removeFromLibrary(whose!, props.held.listed!)
  }
  const pinning = () => {
    dismiss()
    pinShortcut(app!.entrypoint).catch((error) => toast(error as Error))
  }
  // Its copy is laid out at a phone's size, drawn as much larger as the pages are, from its middle.
  const [copyWidth, copyHeight] = [held.width / scale, held.height / scale]
  const tile = untrack(laidPage).tile
  return (
    <View role="dialog" aria-label={`${(item ?? props.held.listed)?.name} held`} style={[looks.dialog, looks.heldLayer, looks.sized(windowWidth(), viewport().height)]}>
      {/* The Home Screen blurs through a veil under what's held, and its menu floats in glass, as a window does. */}
      <Pressable aria-hidden="true" onPress={dismiss} style={[looks.cover, looks.frosted, looks.fadeIn]} />
      <Show when={item ?? (props.held.listed as Item | undefined)}>
        {(item) => (
          <View aria-hidden="true" style={[looks.copy, looks.copyAt(held.x + (held.width - copyWidth) / 2, held.y + (held.height - copyHeight) / 2, copyWidth, copyHeight, scale)]}>
            <View style={looks.lifting}>
              <Show when={item().widget} fallback={library ? <AppIcon icon={(item() as Entrypoint).icon} style={[looks.iconImage(corner(copyWidth)), looks.square(copyWidth)]} /> : <Tile name={(item() as Entrypoint).name} icon={(item() as Entrypoint).icon} size={tile} scale={scale} />}>
                <Card item={item() as WidgetItem} owner={props.owner} still />
              </Show>
            </View>
          </View>
        )}
      </Show>
      <View
        role="menu"
        aria-label={(item ?? props.held.listed)?.name}
        style={[
          looks.menu,
          looks.popup(left, 240), looks.opens,
          below ? looks.top(held.y + held.height + 12) : looks.bottom(height - held.y + 12),
        ]}
      >
        <Show when={!library}>
          <HoldItem label="Edit Home Screen" icon="squares-four" onPress={edit} />
        </Show>
        {/* One Home Screen it can go on is Add to Home Screen; more are each by whose, under it. */}
        <Show when={adds.length > 1} fallback={<For each={adds}>{(owner) => <HoldItem label={owner.subject ? `Add to ${owner.name}'s Home Screen` : "Add to Home Screen"} icon="plus-circle" onPress={adding(owner)} />}</For>}>
          <View style={looks.menuNote}>
            <Text style={looks.note}>Add to Home Screen</Text>
          </View>
          <For each={adds}>{(owner) => <HoldItem label={owner.subject ? owner.name : "Yours"} icon="plus-circle" onPress={adding(owner)} />}</For>
        </Show>
        <Show when={pinnable}>
          <HoldItem label="Add to Android Home Screen" icon="device-mobile" onPress={pinning} />
        </Show>
        <Show when={whose}>
          <HoldItem label="Remove App" icon="minus-circle" destructive onPress={unlisting} />
        </Show>
        <Show when={!library && item}>
          <HoldItem label={item?.widget ? "Remove Widget" : "Remove App"} icon="minus-circle" destructive onPress={removing} />
        </Show>
      </View>
    </View>
  )
}

/// One of what can be done with what's held: its words and its icon.
function HoldItem(props: { label: string; icon: IconName; destructive?: boolean; onPress: () => void }) {
  return (
    <Pressable role="menuitem" onPress={props.onPress} style={[looks.holdItem, props.destructive && looks.destructive]}>
      <View style={looks.shrinks}>
        <Text>{props.label}</Text>
      </View>
      <Icon name={props.icon} />
    </Pressable>
  )
}
