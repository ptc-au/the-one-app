import { Button, Input, List, navigate, Row, Router, type Route, type Scenes, Screen, styles, Text, View } from "ui"

const look = styles({ phone: { height: 844 } })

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
      <Screen heading={`Claim ${props.params.id}`} back>
        <Input value={`Note on ${props.params.id}`} placeholder="Note" />
        <Text>{`Status: ${props.params.status ?? "open"}`}</Text>
        <Button onPress={() => navigate(props.params.id === "c_123" ? "/claims/c_456" : "/claims/c_123", {}, { replace: true })}>Open the other claim</Button>
      </Screen>
    ),
  },
]

/// The gallery opens a scene by its name, where an app is opened by a path: this one is at its first screen.
const App = () => {
  navigate("/", {}, { replace: true })
  return <View style={look.phone}><Router routes={routes} /></View>
}

export default {
  "Routes/The first screen": { render: () => <App /> },
  "Routes/Opened by a path": { render: () => <App />, taps: [{ role: "button", name: "Claim c_123" }] },
  "Routes/Opened with a query": { render: () => <App />, taps: [{ role: "button", name: "Claim c_456" }] },
  "Routes/Reopened with other params": {
    render: () => <App />,
    taps: [{ role: "button", name: "Claim c_123" }, { role: "button", name: "Open the other claim" }],
  },
} satisfies Scenes
