// What editing a Home Screen opens over it: the widget gallery, the sheet that says no, and + and Done.
import { createMemo, createSignal, For, refresh, Show, untrack } from "solid-js"
import { Button, call, Empty, Errored, Icon, Image, List, Loading, Pressable, Row, ScrollView, Sheet, Text, toast, type Rect, View } from "ui"
import { PILLS, TOP_ROW } from "./layout.ts"
import { type Held } from "./machine.ts"
import { type Entrypoint, type Size, type Widget as WidgetItem, src } from "./types.ts"
import { looks } from "./looks.ts"
import { home, state, room, laidPage } from "./store.ts"
import { answered, json, type Owner, and, runsFor, named } from "./owners.ts"
import { Card } from "./tiles.tsx"

const SIZES: Record<Size, string> = { "2x2": "Small", "4x2": "Medium", "4x4": "Large" }

/// How large a widget is drawn in the gallery: as large as on a phone's page (widget.tsx's), so its words are as
/// they'd be there, where a smaller one squeezed them. The row of sizes scrolls.
const PREVIEW: Record<Size, [number, number]> = { "2x2": [170, 170], "4x2": [352, 170], "4x4": [352, 352] }

/// The widget gallery: each widget the owner's apps have, and once one's picked, its sizes, each drawn as it would be,
/// with Add Widget, which places it first on the page shown.
export function Gallery(props: { owner: Owner }) {
  const [picked, setPicked] = createSignal<WidgetItem>()
  const [size, setSize] = createSignal<Size>()
  const close = () => (setPicked(), setSize(), home.send({ type: "dismiss" }))
  const add = () => {
    const widget = picked()!
    home.send({ type: "place", item: { ...widget, size: size() ?? widget.sizes[0] } })
    setPicked()
    setSize()
  }
  return (
    <Sheet heading={picked()?.name ?? "Widgets"} open={state().matches({ editing: "gallery" })} onClose={close}>
      <Show
        when={picked()}
        fallback={
          <Show when={props.owner.widgets.length} fallback={<Empty>No widgets yet.</Empty>}>
            <List each={props.owner.widgets} keyed={(widget) => widget.widget}>
              {(widget) => <Row heading={widget().name} start={widget().opens ? <Image src={src(widget().opens!.icon)} alt="" style={looks.widgetIcon} /> : undefined} onPress={() => (setPicked(widget()), setSize(widget().sizes[0]))} />}
            </List>
          </Show>
        }
      >
        {(widget) => (
          <View style={looks.sizes}>
            <ScrollView role="radiogroup" aria-label="Size" style={looks.sizesRow}>
              <For each={widget().sizes}>
                {(one) => (
                  <Pressable role="radio" aria-checked={size() === one ? "true" : "false"} aria-label={SIZES[one]} onPress={() => setSize(one)} style={[looks.sizeOption, size() === one && looks.sizeChosen]}>
                    <View style={[looks.preview, size() === one && looks.previewChosen, looks.sized(PREVIEW[one][0], PREVIEW[one][1])]}>
                      <Card item={{ ...widget(), size: one }} owner={props.owner} still />
                    </View>
                    <Text style={looks.sizeName}>{SIZES[one]}</Text>
                  </Pressable>
                )}
              </For>
            </ScrollView>
            <Button onPress={add}>Add Widget</Button>
          </View>
        )}
      </Show>
    </Sheet>
  )
}

/// What's carried and stacked on it, each as a person reads its name: an app from the App Library by its app's.
const carriedApps = (held: Held) => [held.item, ...(held.stack ?? [])].flatMap((item) => (item && !item.widget ? [{ item: item as Entrypoint, title: item === held.item ? (held.listed?.title ?? item.name) : item.name }] : []))

/// An app dropped where it can't go, on an owner whose pages are someone else's to change, or one it doesn't open for: a
/// sheet says so, and who can, or why, and it goes back. An app opens for whoever may see it, as sharing its repo
/// publishes it: it isn't added to anyone.
export function Refused(props: { owner: Owner; held: Held }) {
  const title = () => and(carriedApps(props.held).map(({ title }) => title))
  const unseen = () => carriedApps(props.held).filter(({ item }) => !runsFor(item, props.owner))
  const who = createMemo(async () => {
    if (props.owner.arranges || !props.owner.subject) return ""
    const [{ users }, { people }] = await Promise.all([
      json<{ users: string[] }>("permissions_users", { artifact: props.owner.subject, relation: "owner" }),
      json<{ people: { who: string; called?: string }[] }>("sign-in_everyone"),
    ])
    const called = (who: string) => people.find((person) => person.who === who)?.called ?? who.replace(/^users\//, "")
    return new Intl.ListFormat("en", { type: "disjunction" }).format(users.map(called))
  })
  const dismiss = () => state().matches({ editing: "refused" }) && home.send({ type: "dismiss" })
  const open = () => state().matches({ editing: "refused" })
  return (
    <Show
      when={props.owner.arranges}
      fallback={
        <Sheet heading={`You can't add apps for ${props.owner.name}`} open={open()} onClose={dismiss}>
          <View style={looks.ask}>
            <Errored heading="Can't show who can">
              <Loading fallback={<Text> </Text>}>
                <Text style={looks.askWhy}>{who() ? `Only ${who()} can. Ask them to add ${title()}.` : `Ask one of its owners to add ${title()}.`}</Text>
              </Loading>
            </Errored>
            <View style={looks.askButton}>
              <Button onPress={dismiss}>OK</Button>
            </View>
          </View>
        </Sheet>
      }
    >
      <Sheet heading={`${and(unseen().map(({ title }) => title))} ${unseen().length > 1 ? "don't" : "doesn't"} open for ${named(props.owner)}`} open={open()} onClose={dismiss}>
        <View style={looks.ask}>
          <Text style={looks.askWhy}>{`An app opens for whoever can see it. Once ${unseen().length > 1 ? "they're" : "it's"} shared with ${named(props.owner)}, ${unseen().length > 1 ? "they're" : "it's"} in ${props.owner.subject ? "their" : "your"} App Library.`}</Text>
          <View style={looks.askButton}>
            <Button onPress={dismiss}>OK</Button>
          </View>
        </View>
      </Sheet>
    </Show>
  )
}

/// While pages are edited, + and Done float at the top, either side of the owner pill, over the pages, which stay
/// where they are, as on a phone; in the launcher, in its footer's place, each in Liquid Glass. They fade in, and out
/// as editing ends.
export function EditBar(props: { going?: boolean; within?: Rect }) {
  // In the launcher, in the owner switcher's row at the top of its card.
  const top = () => props.within?.y ?? room().safe.top
  const height = () => (props.within ? PILLS : TOP_ROW)
  const width = () => props.within?.width ?? (room().wide ? Math.min(room().width - 2 * room().side, room().fit * (laidPage().width * room().scale + room().gap) - room().gap) : room().width)
  const left = () => props.within?.x ?? (room().width - width()) / 2
  return (
    <View style={[looks.editBar, looks.at(left(), top(), width(), height()), looks.editBarPad(props.within ? 10 : 16), looks.fadeIn, props.going && looks.gone]}>
      <View style={[looks.pill, looks.glass]}>
        <Button variant="ghost" size="icon" aria-label="Add Widget" onPress={() => state().matches({ editing: "still" }) && home.send({ type: "gallery" })}>
          <Icon name="plus" />
        </Button>
      </View>
      <View style={[looks.pill, looks.glass]}>
        <Button variant="ghost" onPress={() => home.send({ type: "done" })}>Done</Button>
      </View>
    </View>
  )
}
