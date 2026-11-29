// Let In: a new device's code, which this device scanned (a link with `let_in`, as a phone's camera opens it here),
// named before anyone lets it in: what it calls itself, roughly where it asked from and when, which are the guard
// against someone getting you to scan their code. Let In signs it in as you (`sign-in_approve`); Not Me tells it no
// (`sign-in_deny`), and its screen says so.
import { createProjection, createSignal, Loading, Show } from "solid-js"
import { Button, call, Errored, Icon, List, Row, since, Spinner, styles, Text, toast, tokens, View } from "ui"

const look = styles({
  sheet: { gap: tokens.grid[4], alignItems: "stretch" },
  top: { alignItems: "center", gap: tokens.grid[3] },
  glyph: { width: tokens.grid[12], height: tokens.grid[12], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.medium, backgroundColor: tokens.colour.quinaryLabel },
  heading: { font: tokens.type.title, textAlign: "center" },
  warning: { flexDirection: "row", gap: tokens.grid[2], alignItems: "flex-start" },
  warns: { color: tokens.colour.orange, paddingTop: tokens.grid[0.5] },
  words: { flexShrink: 1 },
  answers: { gap: tokens.grid[2] },
})

/** What `sign-in_scanned` says of a code. */
interface Scanned {
  code: string
  name: string
  kind: "browser" | "app"
  key: string | null
  where: string | null
  asked: string
}

const json = <T,>(tool: string, inputs?: object): Promise<T> => call(tool, inputs).then(JSON.parse)

/// `<LetIn code="WDJBMJHT" onDone={close} />`: the device showing `code`, which `onDone` is told was let in (its
/// name), or not (nothing), once it's answered.
export function LetIn(props: { code: string; onDone: (name?: string) => void }) {
  const scanned = createProjection(() => json<Scanned>("sign-in_scanned", { code: props.code }))
  const [working, setWorking] = createSignal<"in" | "not">()
  const answer = (yes: boolean) => async () => {
    setWorking(yes ? "in" : "not")
    try {
      await call(yes ? "sign-in_approve" : "sign-in_deny", { code: props.code })
      if (yes) toast(`${scanned.name} is signed in`)
      props.onDone(yes ? scanned.name : undefined)
    } catch (error) {
      toast(error as Error)
    } finally {
      setWorking()
    }
  }
  return (
    <Errored heading="Can't let this device in">
      <Loading fallback={<Spinner delay />}>
        <View style={look.sheet}>
          <View style={look.top}>
            <View style={look.glyph}>
              <Icon name={scanned.kind === "browser" ? "globe" : "devices"} large />
            </View>
            <Text role="heading" aria-level={2} style={look.heading}>
              Let this device in?
            </Text>
          </View>
          <List>
            <Row heading={scanned.name} text={[scanned.where && `Near ${scanned.where}`, since(scanned.asked)].filter(Boolean).join(" · ")} chevron={false} />
          </List>
          <View style={look.warning}>
            <View style={look.warns}>
              <Icon name="warning-circle" />
            </View>
            <Text style={look.words}>It will be signed in as you. Only let in a device you're using now.</Text>
          </View>
          <View style={look.answers}>
            <Button loading={working() === "in"} disabled={!!working()} onPress={answer(true)}>
              Let In
            </Button>
            <Button variant="ghost" loading={working() === "not"} disabled={!!working()} onPress={answer(false)}>
              Not Me
            </Button>
          </View>
        </View>
      </Loading>
    </Errored>
  )
}
