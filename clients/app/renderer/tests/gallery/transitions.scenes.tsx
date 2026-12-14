import { createSignal, For, onCleanup, Show } from "solid-js"
import { Button, illustration, List, Row, Screen, Sheet, Split, styles, Tabs, Text, View, VirtualizedList, type Scenes } from "ui"

// The page transitions of an app, as a person meets them: a page pushed over its list and popped, by Back and by the
// edge swipe (finished and let go half-way), a detail beside its list, a page whose content comes after it, a sheet.

const look = styles({
  phone: illustration("a size or place fixed for the scene", { height: 844 }),
  window: illustration("a size or place fixed for the scene", { height: 560 }),
  card: illustration("a size or place fixed for the scene", { gap: 8 }),
  diffLine: illustration("a size or place fixed for the scene", { paddingInline: 8, flexDirection: "row" }),
  code: { whiteSpace: "nowrap" },
})

const devices = Array.from({ length: 40 }, (_, at) => `Device ${at + 1}`)

/// A list of devices, each opening its page over the list (a phone's stack), the page with a few rows under its bar.
const Stack = (props: { slow?: boolean }) => {
  const [open, setOpen] = createSignal<string>()
  const [loaded, setLoaded] = createSignal(!props.slow)
  const pick = (name: string) => {
    setLoaded(!props.slow)
    setOpen(name)
    if (props.slow) {
      const timer = setTimeout(() => setLoaded(true), 500)
      onCleanup(() => clearTimeout(timer))
    }
  }
  return (
    <View style={look.phone}>
      <Split
        open={!!open()}
        onClose={() => setOpen(undefined)}
        detail={
          <Screen heading={open() ?? ""} back>
            <Show when={loaded()} fallback={<Text>Loading…</Text>}>
              <List>
                <Row heading="Model" meta="MacBook Air" />
                <Row heading="System" meta="macOS 26" />
                <Row heading="Storage" meta="512 GB" />
                <Row heading="Battery" meta="82%" />
              </List>
              <Text>Its page, which came whole.</Text>
            </Show>
          </Screen>
        }
      >
        <Screen heading="Devices">
          <List>
            <For each={devices}>{(name) => <Row heading={name} onPress={() => pick(name)} />}</For>
          </List>
        </Screen>
      </Split>
    </View>
  )
}

/// A repo opened over the list of repos, its page a commit's diff of 40,000 lines, only those near the window drawn.
const Diff = () => {
  const [open, setOpen] = createSignal(false)
  const lines = Array.from({ length: 40000 }, (_, at) => ({ added: at % 3 === 0, text: `${at % 3 ? "-" : "+"}export const workspace${at} = query({ description: "The Workspaces a person has", args: object({ id: string() }) })` }))
  return (
    <View style={look.phone}>
      <Split
        open={open()}
        onClose={() => setOpen(false)}
        detail={
          <Screen heading="james.woollett/clickup" back>
            <VirtualizedList
              data={lines}
              estimatedItemSize={18}
              renderItem={(row) => (
                <View style={look.diffLine}>
                  <Text style={look.code}>{row.item.text}</Text>
                </View>
              )}
            />
          </Screen>
        }
      >
        <Screen heading="Repos">
          <List>
            <For each={devices.slice(0, 8)}>{(name) => <Row heading={name} onPress={() => setOpen(true)} />}</For>
          </List>
        </Screen>
      </Split>
    </View>
  )
}

/// Two levels, as Settings opens Vault and Vault opens an item: the second page is itself a list that opens a page over it.
const Deep = () => {
  const [one, setOne] = createSignal(false)
  const [two, setTwo] = createSignal(false)
  return (
    <View style={look.phone}>
      <Split
        open={one()}
        onClose={() => setOne(false)}
        detail={
          <Split open={two()} onClose={() => setTwo(false)} detail={<Screen heading="Item" back><Text>Its page.</Text></Screen>}>
            <Screen heading="Vault" back onBack={() => setOne(false)}>
              <List>
                <For each={devices.slice(0, 6)}>{(name) => <Row heading={name} onPress={() => setTwo(true)} />}</For>
              </List>
            </Screen>
          </Split>
        }
      >
        <Screen heading="Settings">
          <List>
            <Row heading="Vault" onPress={() => setOne(true)} />
            <Row heading="Devices" onPress={() => setOne(true)} />
          </List>
        </Screen>
      </Split>
    </View>
  )
}

/// A wide window: a list with its detail beside it, which each row changes.
const Beside = () => {
  const [open, setOpen] = createSignal<string>()
  return (
    <View style={look.window}>
      <Split
        open={!!open()}
        onClose={() => setOpen(undefined)}
        pick="Pick a device to see it."
        detail={
          <Screen heading={open() ?? ""}>
            <List>
              <Row heading="Model" meta="MacBook Air" />
              <Row heading="System" meta="macOS 26" />
            </List>
          </Screen>
        }
      >
        <Screen heading="Devices">
          <List>
            <For each={devices.slice(0, 6)}>{(name) => <Row heading={name} onPress={() => setOpen(name)} />}</For>
          </List>
        </Screen>
      </Split>
    </View>
  )
}

/// A page with a sheet over it, opened and closed.
const Sheeted = () => {
  const [open, setOpen] = createSignal(false)
  return (
    <View style={look.phone}>
      <Screen heading="Notes">
        <Button onPress={() => setOpen(true)}>New Note</Button>
        <List>
          <For each={devices.slice(0, 12)}>{(name) => <Row heading={name} />}</For>
        </List>
      </Screen>
      <Sheet heading="New Note" open={open()} onClose={() => setOpen(false)}>
        <Text>A sheet over its page.</Text>
        <Button onPress={() => setOpen(false)}>Done</Button>
      </Sheet>
    </View>
  )
}

const views = () => (
  <Tabs.Root defaultValue="code">
    <Tabs.List>
      <Tabs.Trigger value="code">Code</Tabs.Trigger>
      <Tabs.Trigger value="history">History</Tabs.Trigger>
      <Tabs.Indicator />
    </Tabs.List>
    <Tabs.Content value="code"><Text>Three files, last changed an hour ago.</Text></Tabs.Content>
    <Tabs.Content value="history"><Text>Twelve commits on main.</Text></Tabs.Content>
  </Tabs.Root>
)

const phone = { touch: true, layout: "fullscreen" as const, safeArea: [47, 0, 34, 0] as [number, number, number, number] }
const pushed = [{ role: "button", name: "Device 2" }, { wait: 1000 }]
const page = { role: "heading", name: "Device 2" }
const press = { moves: [{ ms: 90 }] }

export default {
  "Transitions/A page pushed and popped on a phone": {
    ...phone,
    render: () => <Stack />,
    motions: {
      "Push": { from: { role: "button", name: "Device 2" }, gesture: press, follow: page },
      "The list under it goes one way as it comes in": { from: { role: "button", name: "Device 2" }, gesture: press, follow: { text: "Device 3", nth: 0 }, onward: true },
      "Push with less motion": { from: { role: "button", name: "Device 2" }, gesture: press, reducedMotion: true, follow: page },
      "Back by its button": { before: pushed, from: { role: "button", name: "Back" }, gesture: press, follow: page },
      "Back by its button with less motion": { before: pushed, from: { role: "button", name: "Back" }, gesture: press, reducedMotion: true, follow: page },
      "Back by the edge swipe": { before: pushed, from: { x: 4, y: 400 }, gesture: { swipe: [330, 0], speed: 700 }, follow: { role: "button", name: "Back" } },
      "Back by a quick flick from the edge": { before: pushed, from: { x: 4, y: 400 }, gesture: { fling: [180, 0] }, follow: page },
      "Edge swipe let go a third across, held still, it stays": { before: pushed, from: { x: 4, y: 400 }, gesture: { moves: [{ dx: 130, ms: 500 }, { ms: 200 }], lift: true }, follow: page },
      "Edge swipe let go past half, held still, it goes": { before: pushed, from: { x: 4, y: 400 }, gesture: { moves: [{ dx: 230, ms: 500 }, { ms: 200 }], lift: true }, follow: page },
      "Back by a short quick flick from the edge": { before: pushed, from: { x: 4, y: 400 }, gesture: { fling: [60, 0] }, follow: page },
      "Back pressed while it is still coming in": { before: [{ role: "button", name: "Device 2" }, { wait: 100 }], from: { role: "button", name: "Back" }, gesture: press, follow: page },
      "Pushed again while it is going out": { before: [...pushed, { role: "button", name: "Back" }, { wait: 100 }], from: { role: "button", name: "Device 3" }, gesture: press, follow: { role: "heading", name: "Device 3" } },
      "Edge swipe pulled back, then let go": { before: pushed, from: { x: 4, y: 400 }, gesture: { moves: [{ dx: 250, ms: 400 }, { dx: -200, ms: 300 }, { ms: 100 }], lift: true }, follow: page },
    },
    checks: {
      "Pushed, then back by its button, nothing is left drawn going": [...pushed, { expect: { shown: page } }, { role: "button", name: "Back" }, { wait: 1000 }, { expect: { shown: { role: "heading", name: "Devices" } } }],
    },
  },
  "Transitions/A long diff pushed over its list": {
    ...phone,
    render: () => <Diff />,
    motions: {
      "Push": { from: { role: "button", name: "Device 1" }, gesture: press, follow: { role: "heading", name: "james.woollett/clickup" } },
    },
  },
  "Transitions/A page pushed two deep": {
    ...phone,
    render: () => <Deep />,
    motions: {
      "Open Vault": { from: { role: "button", name: "Vault" }, gesture: press, follow: { role: "heading", name: "Vault" } },
      "Open an item in it": { before: [{ role: "button", name: "Vault" }, { wait: 1000 }], from: { role: "button", name: "Device 2" }, gesture: press, follow: { role: "heading", name: "Item" } },
      "Back from the item by the edge swipe": { before: [{ role: "button", name: "Vault" }, { wait: 1000 }, { role: "button", name: "Device 2" }, { wait: 1000 }], from: { x: 4, y: 400 }, gesture: { swipe: [330, 0], speed: 700 }, follow: { role: "button", name: "Back" } },
    },
  },
  "Transitions/A page whose content comes after it": {
    ...phone,
    render: () => <Stack slow />,
    motions: { "Push": { from: { role: "button", name: "Device 2" }, gesture: press, follow: page } },
  },
  "Transitions/A detail beside its list": {
    size: [1000, 560],
    render: () => <Beside />,
    motions: {
      "Open Device 1": { from: { role: "button", name: "Device 1" }, gesture: press, follow: { role: "heading", name: "Device 1" } },
      "Change to Device 2": { before: [{ role: "button", name: "Device 1" }, { wait: 1000 }], from: { role: "button", name: "Device 2" }, gesture: press, follow: { role: "heading", name: "Device 2" } },
    },
  },
  "Transitions/A sheet opened and closed": {
    ...phone,
    render: () => <Sheeted />,
    motions: {
      "Open": { from: { role: "button", name: "New Note" }, gesture: press, follow: { role: "dialog", name: "New Note" } },
      "Close by Done": { before: [{ role: "button", name: "New Note" }, { wait: 1000 }], from: { role: "button", name: "Done" }, gesture: press, follow: { role: "dialog", name: "New Note" } },
      "Open with less motion": { from: { role: "button", name: "New Note" }, gesture: press, reducedMotion: true, follow: { role: "dialog", name: "New Note" } },
    },
  },
  "Transitions/Tabs switched": {
    render: views,
    motions: { "History chosen": { from: { role: "tab", name: "History" }, gesture: press, follow: { role: "tab", name: "History" } } },
  },
} satisfies Scenes
