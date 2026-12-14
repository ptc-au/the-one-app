import { createSignal } from "solid-js"
import { illustration, styles, Pressable, Text, tokens, View, type Scenes } from "ui"

// What a finger's tap is, as a phone's system decides it, on a page that counts what it was given: a tap lands where
// it lands, a few points off or a moment after a swipe, and still opens what it's on; held as long as a long press, it
// shows the menu and opens nothing, and one that slid on is no tap.
const look = styles({
  page: { flexGrow: 1, padding: tokens.grid[4], gap: tokens.grid[4] },
  // As wide and tall as a fingertip needs (44 points, UIKit's).
  button: illustration("a size or place fixed for the scene", { position: "absolute", top: 100, start: 20, width: 180, height: 60, justifyContent: "center", alignItems: "center", borderRadius: tokens.radius.medium, backgroundColor: tokens.colour.tile }),
  strip: illustration("a size or place fixed for the scene", { position: "absolute", top: 400, start: 0, width: 600, height: 200, backgroundColor: tokens.colour.card }),
  counts: illustration("a size or place fixed for the scene", { position: "absolute", top: 200, start: 20, gap: tokens.grid[1] }),
})

const Counted = () => {
  const [opened, setOpened] = createSignal(0)
  const [menu, setMenu] = createSignal(0)
  return (
    <View style={look.page}>
      <Pressable role="button" aria-label="Open" onPress={() => setOpened(opened() + 1)} onContextMenu={() => setMenu(menu() + 1)} style={look.button}>
        <Text>Open</Text>
      </Pressable>
      <View style={look.counts}>
        <Text>Opened {opened()}</Text>
        <Text>Menu {menu()}</Text>
      </View>
      <View drag="x" aria-label="Pages" style={look.strip}>
        <Text>Pages</Text>
      </View>
    </View>
  )
}

export default {
  "Taps/Counted": {
    touch: true,
    layout: "fullscreen",
    render: () => <Counted />,
    checks: {
      "A tap opens it": ["Open", { expect: { text: "Opened 1" } }],
      "A tap held as a person holds one opens it": [{ press: "Open", hold: 300 }, { expect: { text: "Opened 1" } }, { expect: { text: "Menu 0" } }],
      "A finger held as long as a long press shows its menu, and opens nothing as it lifts": [{ press: "Open", hold: 700 }, { expect: { text: "Menu 1" } }, { expect: { text: "Opened 0" } }],
      "A tap that slid 9 points opens it": [{ trace: "traces/finger-tap-slides-9.json" }, { expect: { text: "Opened 1" } }],
      "A finger that slid 12 points is no tap": [{ trace: "traces/finger-tap-slides-12.json" }, { expect: { text: "Opened 0" } }],
      "A tap 50 ms after a swipe lifts opens it": [{ trace: "traces/finger-swipe-then-tap.json" }, { expect: { text: "Opened 1" } }],
    },
  },
} satisfies Scenes
