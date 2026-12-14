import { createSignal } from "solid-js"
import { illustration, List, Row, Screen, Split, styles, Text, View, VirtualizedList, type Element, type Scenes } from "ui"

// Content far longer than a window, as a person meets it: 40,000 rows of a list, 40,000 lines of code, and a log of
// thousands of lines in one text, opened as a page is pushed and scrolled. Each stays as quick as a short one, which
// the worst frame of each (`keeps`) holds, so no app can freeze a phone by drawing something long.

const look = styles({
  phone: illustration("a size or place fixed for the scene", { height: 844 }),
  line: illustration("a size or place fixed for the scene", { paddingInline: 8 }),
  code: { whiteSpace: "nowrap" },
  card: illustration("a size or place fixed for the scene", { borderWidth: 1, borderRadius: 12, overflow: "hidden", padding: 12 }),
})

const rows = Array.from({ length: 40000 }, (_, at) => ({ id: at, heading: `Row ${at}`, text: `The ${at}th of a long list` }))
const lines = Array.from({ length: 40000 }, (_, at) => `${at % 3 ? "-" : "+"}export const workspace${at} = query({ description: "The Workspaces a person has", args: object({ id: string() }) })`)
// A text's words are shaped once, as long as they are, so this one is as long as a log a screen is likely to be given.
const log = Array.from({ length: 3000 }, (_, at) => `2026-12-08T10:${String(at % 60).padStart(2, "0")}:00Z INFO request ${at} answered in ${at % 97} ms`).join("\n")

/// A page opened over a short list, whose content is `children`.
const Pushed = (props: { heading: string; children: () => Element }) => {
  const [open, setOpen] = createSignal(false)
  return (
    <View style={look.phone}>
      <Split
        open={open()}
        onClose={() => setOpen(false)}
        detail={
          <Screen heading={props.heading} back>
            {props.children()}
          </Screen>
        }
      >
        <Screen heading="Pages">
          <List>
            <Row heading="Open it" onPress={() => setOpen(true)} />
          </List>
        </Screen>
      </Split>
    </View>
  )
}

/// A commit's page as Git Repos draws it: pushed over its repo, which is in the detail of the list of repos, with its title at
/// once and its diff in a card of lines under it.
const Commit = () => {
  const [repo, setRepo] = createSignal(false)
  const [commit, setCommit] = createSignal(false)
  return (
    <View style={look.phone}>
      <Split
        open={repo()}
        onClose={() => setRepo(false)}
        detail={
          <Split
            open={commit()}
            onClose={() => setCommit(false)}
            detail={
              <Screen heading="Commit f2fa2e9" back>
                <View style={look.card}>
                  <Text>Drop the docs site</Text>
                </View>
                <View style={look.card}>
                  <VirtualizedList
                    data={lines}
                    estimatedItemSize={18}
                    renderItem={(row) => (
                      <View style={look.line}>
                        <Text style={look.code}>{row.item}</Text>
                      </View>
                    )}
                  />
                </View>
              </Screen>
            }
          >
            <Screen heading="global" back>
              <List>
                <Row heading="Open the commit" onPress={() => setCommit(true)} />
              </List>
            </Screen>
          </Split>
        }
      >
        <Screen heading="Repos">
          <List>
            <Row heading="Open the repo" onPress={() => setRepo(true)} />
          </List>
        </Screen>
      </Split>
    </View>
  )
}

const phone = { touch: true, layout: "fullscreen" as const, safeArea: [47, 0, 34, 0] as [number, number, number, number] }
const press = { moves: [{ ms: 90 }] }
const open = (heading: string) => ({ from: { role: "button" as const, name: "Open it" }, gesture: press, follow: { role: "heading" as const, name: heading }, keeps: "older iPhone" })
const flung = { from: { x: 195, y: 600 }, gesture: { fling: [0, -300] as [number, number] }, keeps: "older iPhone" }

export default {
  "Long/40,000 rows in a list": {
    ...phone,
    render: () => <Pushed heading="Rows">{() => <List each={rows} keyed={(row) => row.id}>{(row) => <Row heading={row().heading} text={row().text} />}</List>}</Pushed>,
    motions: { "Open": { ...open("Rows"), keeps: undefined }, "Flung": { before: [{ role: "button", name: "Open it" }, { wait: 1000 }], ...flung } },
  },
  "Long/40,000 lines of code": {
    ...phone,
    render: () => (
      <Pushed heading="Code">
        {() => (
          <VirtualizedList
            data={lines}
            estimatedItemSize={18}
            renderItem={(row) => (
              <View style={look.line}>
                <Text style={look.code}>{row.item}</Text>
              </View>
            )}
          />
        )}
      </Pushed>
    ),
    motions: { "Open": open("Code"), "Flung": { before: [{ role: "button", name: "Open it" }, { wait: 1000 }], ...flung } },
  },
  "Long/A commit of 40,000 lines pushed over its repo": {
    ...phone,
    render: () => <Commit />,
    motions: {
      "Open": { before: [{ role: "button", name: "Open the repo" }, { wait: 1000 }], from: { role: "button", name: "Open the commit" }, gesture: press, follow: { role: "heading", name: "Commit f2fa2e9" }, keeps: "older iPhone" },
      "Flung": { before: [{ role: "button", name: "Open the repo" }, { wait: 1000 }, { role: "button", name: "Open the commit" }, { wait: 1000 }], ...flung },
    },
  },
  "Long/A log of 3,000 lines in one text": {
    ...phone,
    render: () => (
      <Screen heading="Log">
        <Text>{log}</Text>
      </Screen>
    ),
    motions: { "Flung": flung },
  },
} satisfies Scenes
