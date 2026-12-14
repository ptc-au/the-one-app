import { createSignal } from "solid-js"
import { Button, illustration, Image, type Scenes, styles, Text, tokens, View } from "ui"

// A receipt, as the SVG a scan would be: a paper with lines on it, to blur, lean and put a band of light across.
const receipt = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320" viewBox="0 0 240 320"><rect width="240" height="320" fill="#fbfaf5"/><g fill="#2b2b2b"><rect x="24" y="28" width="120" height="14"/><rect x="24" y="60" width="192" height="6"/><rect x="24" y="76" width="160" height="6"/>${Array.from({ length: 9 }, (_, at) => `<rect x="24" y="${112 + at * 18}" width="${120 + (at % 3) * 30}" height="6"/><rect x="184" y="${112 + at * 18}" width="32" height="6"/>`).join("")}<rect x="24" y="290" width="80" height="12"/><rect x="164" y="290" width="52" height="12"/></g></svg>`,
)}`

const look = styles({
  page: { gap: tokens.grid[4], alignItems: "flex-start" },
  row: { flexDirection: "row", gap: tokens.grid[4], alignItems: "center" },
  card: { padding: tokens.grid[4], borderRadius: tokens.radius.large, backgroundColor: tokens.colour.card, gap: tokens.grid[1] },
  figure: { font: tokens.type.title, fontWeight: 700 },
  across: illustration("a blur along one axis, as the renderer reads it", { filter: "blur(4px)" }),
  vertical: illustration("a blur along one axis, as the renderer reads it", { filter: "blur(0 6px)" }),
  both: illustration("a different blur on each axis", { filter: "blur(2px 8px)" }),
  // The total's digits as a number lands: they blur down as they move fast and snap sharp as they settle.
  landing: {
    font: tokens.type.title,
    fontWeight: 700,
    animationName: illustration("a number landing, its digits blurring as they move fast", { from: { translateY: 28, filter: "blur(0 10px)" }, to: { translateY: 0, filter: "none" } }),
    animationDuration: 600,
    animationTimingFunction: "ease-out",
    animationFillMode: "both",
  },
  clip: illustration("a size or place fixed for the scene", { overflow: "hidden", height: 36, justifyContent: "center", alignItems: "center", paddingHorizontal: tokens.grid[3] }),
  // The paper: a receipt that leans as its buttons say, with a band of light across it that moves the other way.
  paper: (turn: number) => ({ position: "relative", width: 240, height: 320, overflow: "hidden", borderRadius: tokens.radius.medium, rotate: turn, transitionProperty: ["rotate"], transition: tokens.motion.smooth }),
  fill: { width: "100%", height: "100%" },
  small: illustration("a size or place fixed for the scene", { width: 120, height: 160 }),
  band: (along: number) => ({
    position: "absolute",
    top: 0,
    bottom: 0,
    start: 0,
    width: "100%",
    backgroundImage: "linear-gradient(105deg, rgba(255,255,255,0) 30%, rgba(255,255,255,0.65) 50%, rgba(255,255,255,0) 70%)",
    translateX: along,
    transitionProperty: ["translateX"],
    transition: tokens.motion.smooth,
  }),
  // A capsule with a foil's glint across it once.
  capsule: illustration("a size or place fixed for the scene", { position: "relative", width: 200, height: 52, borderRadius: tokens.radius.full, overflow: "hidden", backgroundColor: tokens.colour.blue, alignItems: "center", justifyContent: "center" }),
  prepare: { font: tokens.type.headline, color: tokens.colour.onAccent },
  still: (translateX: `${number}%`) => ({ position: "absolute", top: 0, bottom: 0, start: 0, width: "60%", backgroundImage: "linear-gradient(105deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.7) 50%, rgba(255,255,255,0) 100%)", translateX }),
  glint: {
    position: "absolute",
    top: 0,
    bottom: 0,
    start: 0,
    width: "60%",
    backgroundImage: "linear-gradient(105deg, rgba(255,255,255,0) 0%, rgba(255,255,255,0.7) 50%, rgba(255,255,255,0) 100%)",
    animationName: { from: { translateX: "-100%" }, to: { translateX: "260%" } },
    animationDuration: 800,
    animationTimingFunction: "ease-in-out",
    animationIterationCount: 1,
    animationFillMode: "both",
    pointerEvents: "none",
  },
})

const Roll = () => {
  const [total, setTotal] = createSignal(1250)
  return (
    <View style={look.page}>
      <Button onPress={() => setTotal(total() + 735)}>Add receipt</Button>
      <View style={look.clip}>
        {/* A new number is a new node, which starts from its blur and moves in. */}
        {[total()].map((now) => (
          <Text role="status" aria-label="Total" style={look.landing}>{`$${(now / 100).toFixed(2)}`}</Text>
        ))}
      </View>
    </View>
  )
}

const Paper = () => {
  const [tilt, setTilt] = createSignal(0)
  return (
    <View style={look.page}>
      <View style={look.row}>
        <Button onPress={() => setTilt(-1)}>Tilt left</Button>
        <Button onPress={() => setTilt(1)}>Tilt right</Button>
      </View>
      <View role="img" aria-label="Receipt" style={look.paper(tilt() * 4)}>
        <Image src={receipt} alt="" style={look.fill} />
        <View style={look.band(tilt() * -120)} />
      </View>
    </View>
  )
}

const Glint = () => {
  const [shown, setShown] = createSignal(false)
  return (
    <View style={look.page}>
      <Button onPress={() => setShown(true)}>Ready</Button>
      <View role="button" aria-label="Prepare" style={look.capsule}>
        <Text style={look.prepare}>Prepare</Text>
        {shown() ? <View style={look.glint} /> : null}
      </View>
    </View>
  )
}

const Halves = () => (
  <View style={look.page}>
    {(["-80%", "-40%", "0%", "60%"] as const).map((along) => (
      <View style={look.capsule}>
        <Text style={look.prepare}>Prepare</Text>
        <View style={look.still(along)} />
      </View>
    ))}
  </View>
)

export default {
  // Blurred as a group, as CSS's `filter: blur()`: across, down alone as SVG's `stdDeviation="0 6"` has it, and both.
  "Effects/Blur": () => (
    <View style={look.page}>
      <View style={look.row}>
        <View style={[look.card, look.across]}>
          <Text style={look.figure}>$12.50</Text>
          <Text>Across 4</Text>
        </View>
        <View style={[look.card, look.vertical]}>
          <Text style={look.figure}>$12.50</Text>
          <Text>Down 6</Text>
        </View>
      </View>
      <View style={[look.card, look.both]}>
        <Text style={look.figure}>$12.50</Text>
        <Text>Across 2, down 8</Text>
      </View>
      <View style={look.card}>
        <Text style={look.figure}>$12.50</Text>
        <Text>Not blurred</Text>
      </View>
    </View>
  ),
  "Effects/Band clipped": () => <Halves />,
  "Effects/Blur over a picture": () => (
    <View style={look.row}>
      <Image src={receipt} alt="Sharp" style={look.small} />
      <Image src={receipt} alt="Blurred down" style={[look.small, look.vertical]} />
    </View>
  ),
  // The total rolls in blurred down and snaps sharp as it settles, once a receipt lands.
  "Effects/Total lands": {
    render: () => <Roll />,
    motions: { "A new total": { from: { role: "button", name: "Add receipt" }, follow: { role: "status", name: "Total" }, gesture: { moves: [{ ms: 700 }] } } },
  },
  // A receipt that leans a few degrees, with a band of light across it moving the other way.
  "Effects/Paper": {
    render: () => <Paper />,
    taps: ["Tilt right"],
    motions: { Tilted: { from: { role: "button", name: "Tilt left" }, follow: { role: "img", name: "Receipt" }, gesture: { moves: [{ ms: 600 }] } } },
  },
  // A foil's glint sweeps across the Prepare capsule once.
  "Effects/Glint": {
    render: () => <Glint />,
    motions: { Glint: { from: { role: "button", name: "Ready" }, follow: { role: "button", name: "Prepare" }, gesture: { moves: [{ ms: 900 }] } } },
  },
} satisfies Scenes
