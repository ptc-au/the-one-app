import { createSignal } from "solid-js"
import { Badge, Button, Icon, illustration, List, ListStyle, plural, Row, type Scenes, Spinner, styles, Text, tokens, View } from "ui"

const look = styles({
  column: { gap: tokens.grid[2], alignItems: "flex-start" },
  moved: (translateX: number) => ({ translateX }),
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: tokens.grid[2] },
  row: { flexDirection: "row", gap: tokens.grid[2], alignItems: "center" },
  tags: illustration("a size or place fixed for the scene", { gap: tokens.grid[2], width: 360 }),
})

/// A button moved from where it's laid out, pressed where it's drawn: a press goes to what's on screen, as GPUI's
/// hitboxes are from what was painted, not to where its layout is.
const Moved = () => {
  const [pressed, setPressed] = createSignal(0)
  return (
    <View style={look.column}>
      <View style={look.moved(160)}>
        <Button onPress={() => setPressed(pressed() + 1)}>Moved</Button>
      </View>
      <Text>{`Pressed ${plural(pressed(), "time")}`}</Text>
    </View>
  )
}

/// Buttons, and how often each was pressed, as text.
const Counted = () => {
  const [count, setCount] = createSignal(0)
  return (
    <View style={look.column}>
      <Button onPress={() => setCount(count() + 1)}>Save</Button>
      <Button disabled onPress={() => setCount(count() + 100)}>Delete</Button>
      <Text>{`Pressed ${plural(count(), "time")}`}</Text>
    </View>
  )
}

/// Two buttons of the same words, each counting its own presses: which one a selector names, by its `nth`, is the one pressed.
const Alike = () => {
  const [first, setFirst] = createSignal(0)
  const [second, setSecond] = createSignal(0)
  return (
    <View style={look.column}>
      <Button onPress={() => setFirst(first() + 1)}>Add</Button>
      <Button onPress={() => setSecond(second() + 1)}>Add</Button>
      <Text>{`First ${first()}, second ${second()}`}</Text>
    </View>
  )
}

export default {
  // What people expect of a button, from the UI SDK's own tests (tests/specs/button.spec.ts at the commit button.ts
  // names).
  "Buttons/Pressed": {
    render: () => <Counted />,
    checks: {
      "A press presses it": ["Save", { expect: { text: "Pressed 1 time" } }],
      "Enter and Space press it": [{ key: "Tab" }, { key: "Enter" }, { key: " " }, { expect: { text: "Pressed 2 times" } }],
      "One that's off does nothing": [{ role: "button", name: "Delete" }, { expect: { text: "Pressed 0 times" } }],
      // Its pressed look is drawn on the frame the press comes in, as a Mac's buttons' is, not faded in, nor a refresh on.
      "Held down, it looks pressed at once": [{ down: "Save" }, { expect: { drawn: { of: { role: "button", name: "Save" }, opacity: 0.7 } }, within: 0 }, { up: true }, { expect: { text: "Pressed 1 time" } }],
    },
  },
  "Buttons/Alike": {
    render: () => <Alike />,
    checks: {
      "The one a selector counts to is pressed": [{ role: "button", name: "Add", nth: 1 }, { expect: { text: "First 0, second 1" } }],
    },
  },
  "Buttons/Variants": () => (
    <View style={look.wrap}>
      <Button>Default</Button>
      <Button variant="secondary">Secondary</Button>
      <Button variant="outline">Outline</Button>
      <Button variant="ghost">Ghost</Button>
      {/* @ts-expect-error a page can't write a red Button (lint:app); the gallery draws the library's own */}
      <Button variant="destructive">Delete</Button>
      <Button loading>Saving</Button>
      <Button disabled>Disabled</Button>
      <Button variant="outline" size="icon" aria-label="More">
        <Icon name="dots-three" />
      </Button>
    </View>
  ),
  "Buttons/Badges and spinner": () => (
    <View style={look.row}>
      <Badge>3</Badge>
      <Badge variant="secondary">New</Badge>
      <Badge variant="destructive">12</Badge>
      <Badge variant="outline">Beta</Badge>
      <Spinner />
    </View>
  ),
  // A tag that names a kind of thing, small words in a thin outline, in a row's heading as Claims' receipts have them: on a
  // row, the open row's grey and a card, each tone's words at 4.5:1.
  "Buttons/Tags": { size: [800, 600], touch: false, titleRow: true, render: () => (
    <View style={look.tags}>
      <View style={look.row}>
        <Badge tone="neutral">MFB/MMR</Badge>
        <Badge tone="purple">Strategy</Badge>
        <Badge tone="orange">Review</Badge>
      </View>
      <List>
        <Row heading="Bunnings" badge={<Badge tone="neutral">MFB/MMR</Badge>} text="Wed, 14 Oct" end={<Text>$42.50</Text>} />
        <Row heading="Qantas" badge={<><Badge tone="neutral">MFB/MMR</Badge><Badge tone="purple">Strategy</Badge></>} text="Sat, 10 Oct" end={<Text>$211.00</Text>} />
        <Row heading="Coles" badge={<><Badge tone="neutral">MFB/MMR</Badge><Badge tone="purple">Strategy</Badge><Badge tone="orange">Review</Badge></>} text="Open" current onPress={() => {}} />
      </List>
      <ListStyle value="insetGrouped">
        <List>
          <Row heading="On a card" badge={<><Badge tone="neutral">MFB/MMR</Badge><Badge tone="purple">Strategy</Badge><Badge tone="orange">Review</Badge></>} />
        </List>
      </ListStyle>
    </View>
  ) },
  "Buttons/Pressed where it's drawn": { render: () => <Moved />, taps: [{ role: "button", name: "Moved" }] },
} satisfies Scenes
