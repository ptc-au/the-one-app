import { onSettled } from "solid-js"
import { Button, illustration, Input, List, navigate, Row, Router, type Route, type Scenes, Screen, styles, Text, View } from "ui"

const look = styles({ phone: illustration("a size or place fixed for the scene", { height: 844 }) })

/// An app's screens as its file routes: a list, a claim at `/claims/[id]` that starts again from the link it's opened
/// with, and a layout (`/receipts`) that draws its child beside it.
const routes: Route[] = [
  {
    path: "/",
    component: () => (
      <Screen heading="Claims">
        <List>
          <Row heading="Claim c_123" onPress={() => navigate("/claims/c_123")} />
          <Row heading="Claim c_456" onPress={() => navigate("/claims/c_456", { status: "paid" })} />
        </List>
      </Screen>
    ),
  },
  {
    path: "/claims/[id]",
    component: (props) => (
      <Screen heading={`Claim ${props.params.id}`} back onBack={() => navigate("/")}>
        <Input value={`Note on ${props.params.id}`} placeholder="Note" />
        <Text>{`Status: ${props.params.status ?? "open"}`}</Text>
        <Button onPress={() => navigate(props.params.id === "c_123" ? "/claims/c_456" : "/claims/c_123", {}, { replace: true })}>Open the other claim</Button>
      </Screen>
    ),
  },
]

/// A layout for every route (an app's `root.tsx`) draws a search it keeps as the page goes from one section to another.
const sectioned: Route[] = [
  {
    path: "/",
    component: (props) => (
      <Screen heading="Settings">
        <Input aria-label="Search" placeholder="Search" />
        <Button onPress={() => navigate("/b")}>Section B</Button>
        {props.children}
      </Screen>
    ),
    children: [
      { path: "/", component: () => <Text>Section A</Text> },
      { path: "/b", component: () => <Text>Section B</Text> },
    ],
  },
]

/// The gallery opens a scene by its name, not a path, so the Router starts at its first screen.
const App = () => <View style={look.phone}><Router routes={routes} /></View>

/// The same, at its path as an app opened by its name is, so a screen's Back to it goes back, as `navigate` has it.
const Opened = () => {
  onSettled(() => void navigate("/", {}, { replace: true }))
  return <App />
}

export default {
  "Routes/The first screen": { render: () => <App /> },
  "Routes/Opened by a path": { render: () => <App />, taps: [{ role: "button", name: "Claim c_123" }] },
  "Routes/A route opened and left on a phone": {
    touch: true,
    layout: "fullscreen",
    safeArea: [47, 0, 34, 0],
    render: () => <Opened />,
    motions: {
      "Open a claim": { from: { role: "button", name: "Claim c_123" }, gesture: { moves: [{ ms: 90 }] }, follow: { role: "heading", name: "Claim c_123" } },
      "Back from it": { before: [{ role: "button", name: "Claim c_123" }, { wait: 1000 }], from: { role: "button", name: "Back" }, gesture: { moves: [{ ms: 90 }] }, follow: { role: "button", name: "Back" } },
    },
  },
  "Routes/Opened with a query": { render: () => <App />, taps: [{ role: "button", name: "Claim c_456" }] },
  "Routes/Reopened with other params": {
    render: () => <App />,
    taps: [{ role: "button", name: "Claim c_123" }, { role: "button", name: "Open the other claim" }],
  },
  "Routes/A layout stays as its child changes": {
    render: () => <View style={look.phone}><Router routes={sectioned} /></View>,
    taps: [{ role: "textbox", name: "Search" }, { type: "kept" }, { role: "button", name: "Section B" }],
  },
} satisfies Scenes
