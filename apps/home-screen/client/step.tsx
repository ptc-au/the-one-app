// A step of onboarding that shows one thing: the network's mark and the step's title and subtitle over a body (what
// it says and asks) and a picture that shows it, as Your own server and Open from anywhere do. On a computer, the body
// and Continue are beside the picture, under the heading; on a phone, the picture is over the body, under the heading
// and the step's `progress`.
import { Show } from "solid-js"
import { Button, defineVars, type Element, Image, styles, Text, tokens, View } from "ui"
import { network } from "./welcome.tsx"

const own = defineVars({
  title: 24,
  titleNarrow: 20,
  titleLeading: 28,
  titleLeadingNarrow: 23,
  titleSpacing: -0.48,
  titleSpacingNarrow: -0.4,
  mark: 34,
  markNarrow: 28,
  subtitle: 13.5,
  subtitleLeading: 18.25,
  narrowGap: 14,
})

const look = styles({
  screen: (width: number, height: number) => ({ width, height, alignItems: "center", justifyContent: "center" }),
  wide: (width: number) => ({ width, flexDirection: "column", gap: tokens.grid[4] }),
  columns: (height: number) => ({ height, flexDirection: "row", gap: tokens.grid[5] }),
  side: { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "column", justifyContent: "space-between", gap: tokens.grid[4] },
  narrow: (width: number) => ({ width, paddingInline: tokens.grid[4], flexDirection: "column", gap: own.narrowGap }),
  brand: { flexDirection: "column", alignItems: "flex-start", gap: tokens.grid[1], paddingStart: tokens.grid[0.5] },
  brandNarrow: { flexDirection: "column", alignItems: "center", gap: tokens.grid[1.5] },
  heading: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2.5] },
  headingNarrow: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  mark: { width: own.mark, height: own.mark },
  markNarrow: { width: own.markNarrow, height: own.markNarrow },
  title: { fontSize: own.title, fontWeight: 700, lineHeight: own.titleLeading, letterSpacing: own.titleSpacing, color: tokens.colour.label },
  titleNarrow: { fontSize: own.titleNarrow, fontWeight: 700, lineHeight: own.titleLeadingNarrow, letterSpacing: own.titleSpacingNarrow, color: tokens.colour.label },
  subtitle: { fontSize: own.subtitle, lineHeight: own.subtitleLeading, color: tokens.colour.secondaryLabel },
  centred: { textAlign: "center" },
  go: { alignSelf: "stretch" },
})

/// The step in `width` by `height`. `onContinue` goes on, `loading` while it's working to. `body` is drawn where it asks
/// something, `picture` in the size it's given.
export function OnboardingStep(props: {
  width: number
  height: number
  title: string
  subtitle: string
  progress?: Element
  loading?: boolean
  onContinue: () => void
  body: () => Element
  picture: (size: { width: number; height: number }) => Element
}) {
  const wide = () => props.width >= 600

  const Heading = (heading: { narrow?: boolean }) => (
    <View style={heading.narrow ? look.brandNarrow : look.brand}>
      <View style={heading.narrow ? look.headingNarrow : look.heading}>
        <Image src={network()?.light ?? "one-app.png"} srcDark={network()?.dark ?? "one-app.png"} alt="" style={heading.narrow ? look.markNarrow : look.mark} />
        <Text role="heading" aria-level={1} style={heading.narrow ? look.titleNarrow : look.title}>
          {props.title}
        </Text>
      </View>
      <Text style={[look.subtitle, heading.narrow && look.centred]}>{props.subtitle}</Text>
    </View>
  )

  const Continue = () => (
    <Button shape={wide() ? undefined : "capsule"} loading={props.loading} onPress={props.onContinue} style={look.go}>
      Continue
    </Button>
  )

  return (
    <View style={look.screen(props.width, props.height)}>
      <Show
        when={wide()}
        fallback={(() => {
          const width = Math.min(props.width, 480)
          const inner = width - 32
          return (
            <View style={look.narrow(width)}>
              {props.progress}
              <Heading narrow />
              {props.picture({ width: inner, height: Math.round((inner * 3.4) / 4) })}
              {props.body()}
              <Continue />
            </View>
          )
        })()}
      >
        {(() => {
          const width = Math.min(props.width - 48, 960)
          const panel = Math.round(((width - 20) * 1.2) / 2.2)
          // As tall as the mockup's picture, about 0.7 of its width, never under 330, and what fits under the heading.
          const height = Math.min(props.height - 48 - 90, Math.max(330, Math.round(panel * 0.7)))
          return (
            <View style={look.wide(width)}>
              <Heading />
              <View style={look.columns(height)}>
                <View style={look.side}>
                  {props.body()}
                  <Continue />
                </View>
                {props.picture({ width: panel, height })}
              </View>
            </View>
          )
        })()}
      </Show>
    </View>
  )
}
