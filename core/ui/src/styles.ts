// How a page and the UI library's components look: styles, static and typed, beside what uses them, whose
// values are design tokens (tokens.ts). A `styles({ … })` is worked out as its module runs, into what a host reads of a
// style (`Style` in drawing-primitives/renderer.ts), which a node's `style` sends it as a list: the last to say a
// property is all it is, with no cascade and no specificity. What a static style may say is typed (`Look<false>`):
// a role (a token), never a raw colour, length, shadow or font, which only an `illustration` gives.
import type { Properties, State, Varies } from "./drawing-primitives/renderer.ts"
import type { Token } from "./tokens.ts"

/** What `illustration` marks a raw value with, which a static style may then hold. */
declare const illustrated: unique symbol
type Mark = { readonly [illustrated]: true }
/** A raw value: any in a dynamic style, whose values are data (`Free`), and a picture's alone in a static one. */
type Raw<Free extends boolean, T> = Free extends true ? T : T & Mark

/** A token of one kind, or its negative (`negative(tokens.space.lg)`, a margin pulling outward). */
type Of<Kind extends string> = Token<Kind>
type Pull = { token: Token<"length">; negative: true }
/** A colour as data has it: a hex string (`#ff8800`, `#f80`, `#ff880080`). */
type Hex = `#${string}`
/** A length: a token, or a number of pixels, which a static style can't have (name a role) and a dynamic one is
 * given. */
type Length<Free extends boolean> = Of<"length"> | 0 | Raw<Free, number>
type Size<Free extends boolean> = Length<Free> | `${number}%` | "auto"
type Colour<Free extends boolean> = Of<"colour"> | Raw<Free, Hex>
type Radius<Free extends boolean> = Of<"radius"> | 0 | Raw<Free, number>

/** What a style may say, as React Native names it, with its values by kind of token: a colour is a colour token, a
 * space or a size a length token (or a percentage or `auto`), a corner a radius token, and so on. A raw colour or
 * length is a value of its own, which the build warns about in a static style, as it's one that should be a token, and
 * takes as it is in a dynamic one (`styles()`). `start` and `end` are the line's, left and right where text runs left to
 * right. Shorthands (`padding`, `paddingInline`, `gap`, `borderWidth`, `borderRadius`, `inset`) are written out by the
 * build, so each side is a property of its own. */
export interface Look<Free extends boolean = true> {
  display: Properties["display"]
  flexDirection: Properties["flexDirection"]
  flexWrap: Properties["flexWrap"]
  flexGrow: number
  flexShrink: number
  flexBasis: Size<Free>
  alignItems: Properties["alignItems"]
  alignSelf: Properties["alignSelf"]
  alignContent: Properties["alignContent"]
  justifyContent: Properties["justifyContent"]
  gridTemplateColumns: { repeat: number } | { fill: Of<"length"> }
  gridColumn: { span: number }
  gap: Length<Free>
  rowGap: Length<Free>
  columnGap: Length<Free>
  padding: Length<Free>
  paddingInline: Length<Free>
  paddingBlock: Length<Free>
  paddingTop: Length<Free>
  paddingBottom: Length<Free>
  paddingStart: Length<Free>
  paddingEnd: Length<Free>
  margin: Size<Free> | Pull
  marginInline: Size<Free> | Pull
  marginBlock: Size<Free> | Pull
  marginTop: Size<Free> | Pull
  marginBottom: Size<Free> | Pull
  marginStart: Size<Free> | Pull
  marginEnd: Size<Free> | Pull
  width: Size<Free>
  height: Size<Free>
  minWidth: Size<Free>
  minHeight: Size<Free>
  maxWidth: Size<Free> | "none"
  maxHeight: Size<Free> | "none"
  aspectRatio: number
  position: Properties["position"]
  inset: Size<Free> | Pull
  top: Size<Free> | Pull
  bottom: Size<Free> | Pull
  start: Size<Free> | Pull
  end: Size<Free> | Pull
  zIndex: number
  overflow: Properties["overflow"]
  translateX: Size<Free> | Pull
  translateY: Size<Free> | Pull
  scale: number
  rotate: number
  opacity: number
  backgroundColor: Colour<Free>
  color: Colour<Free>
  borderColor: Colour<Free>
  borderWidth: Length<Free>
  borderTopWidth: Length<Free>
  borderBottomWidth: Length<Free>
  borderStartWidth: Length<Free>
  borderEndWidth: Length<Free>
  borderStyle: Properties["borderStyle"]
  borderRadius: Radius<Free>
  borderTopStartRadius: Radius<Free>
  borderTopEndRadius: Radius<Free>
  borderBottomStartRadius: Radius<Free>
  borderBottomEndRadius: Radius<Free>
  /** A shadow token, or CSS's own as data has it, in a dynamic style: `0 10px 30px #00000024`. */
  boxShadow: Of<"shadow"> | "none" | Raw<Free, string>
  /** A gradient, as CSS's `background-image`: `linear-gradient(…)`, `radial-gradient(…)` or `conic-gradient(…)`, its
   * colours hex, `rgba()` or `transparent`. */
  backgroundImage: string
  backdropFilter: Of<"material"> | "none"
  /** What it draws, itself and all in it, blurred, as CSS's `filter: blur()`: `blur(8px)` the same across and down,
   * and `blur(0 8px)` across and down by their own, as SVG's `feGaussianBlur` has its `stdDeviation="0 8"` (CSS's
   * `blur()` takes one length, so the web blurs along one axis only through SVG's filter): a vertical blur for a
   * number that rolls. It moves like `opacity` does (`transitionProperty`, keyframes), so it snaps sharp as it
   * settles. Where glass is a plain tint (a weak GPU, or reduced transparency) it isn't blurred, only drawn sharp, and
   * where it's turned (inside what `rotate`s) it isn't either. */
  filter: "none" | Raw<Free, `blur(${string})`>
  /** A type style: size, line height, weight, tracking and figures together. */
  font: Of<"type">
  fontFamily: Of<"font">
  fontWeight: Of<"weight"> | number
  /** A size, line height and letter spacing in pixels, over the type style's, as React Native's: a picture's words at
   * the size it draws them, in a dynamic style. */
  fontSize: Length<Free>
  lineHeight: Length<Free>
  letterSpacing: Length<Free>
  textAlign: Properties["textAlign"]
  lineClamp: number
  whiteSpace: Properties["whiteSpace"]
  textDecorationLine: Properties["textDecorationLine"]
  fill: Colour<Free> | "currentColor" | "none"
  stroke: Colour<Free> | "currentColor" | "none"
  strokeWidth: number
  cursor: Properties["cursor"]
  pointerEvents: Properties["pointerEvents"]
  /** Where a press moves the window rather than reaching the page, as CSS's `app-region` (Chromium's, Electron's):
   * `drag` for a window with no title bar of its own, a launcher's panel, and `no-drag` for what's in it that isn't. */
  appRegion: "drag" | "no-drag"
  touchAction: Properties["touchAction"]
  userSelect: Properties["userSelect"]
  transitionProperty: (keyof Properties)[]
  transition: Of<"motion">
  /** How fast what a spring `transition` moves sets off, as a fraction of the way it goes a second, as UIKit's
   * `initialSpringVelocity` is: a fling's speed, which the spring then keeps, where one says it. A change it moves
   * while this is said sets off at it; leave it out for one that sets off from rest, or at the speed it has. */
  transitionVelocity: number
  /** How long after a change what its `transition` moves sets off, in milliseconds, as CSS's `transition-delay`; with no
   * `transition`, it jumps then. */
  transitionDelay: number
  /** `spin`, `pulse`, or keyframes, as CSS's `@keyframes`: a style by where each is (`from`, `50%`, `to`). */
  animationName: "spin" | "pulse" | "none" | { [at in "from" | "to" | `${number}%`]?: { [P in keyof Look]?: Look<Free>[P] } }
  animation: Of<"motion">
  /** CSS's animation longhands (Reanimated's names): a time through's length and the wait before it, in milliseconds,
   * how many times, what shows before and after, and its easing. With a duration it goes through once. */
  animationDuration: number
  animationDelay: number
  animationIterationCount: number | "infinite"
  animationFillMode: "none" | "forwards" | "backwards" | "both"
  animationTimingFunction: "linear" | "ease" | "ease-in" | "ease-out" | "ease-in-out" | readonly [number, number, number, number]
  /** The timeline its keyframes go through by in place of time, as CSS's scroll-driven animations: where what names
   * it (`translateTimelineName`) is on it is where it is through them, following it frame by frame without its page,
   * and where nothing names it, it has no effect. It takes no count of times through: say `animationIterationCount: 0`
   * too, so a host before this one, which goes through them by time, leaves it be. */
  animationTimeline: `--${string}`
  /** Names a timeline by how far it's moved (its translate, dragged or on its way somewhere) by its own size, along
   * (`translateTimelineAxis: "x"`) or down (`"y"`, the default), from 0 to 1, for what goes by it (`animationTimeline`),
   * as Motion's `useTransform` follows a value: a list sliding under what's swiped off it. */
  translateTimelineName: `--${string}`
  translateTimelineAxis: "x" | "y"
  /** What of it is about to move, grow or fade, as CSS's `will-change`: a host draws it ahead, as a layer of its
   * own, so it moves from the first frame without being drawn then. Only for what's about to, as it holds memory. */
  willChange: (keyof Properties)[]
}

/** A style as it's written: each property a value, or a value by the node's state (`{ default, hover, pressed }`). */
export type Style<Free extends boolean = true> = { [P in keyof Look]?: Look<Free>[P] | ({ default?: Look<Free>[P] } & { [S in State]?: Look<Free>[P] }) }

/** A style as a host reads it, and what it's of: `P` is what it says, so a component can take only styles that say what
 * it lets a caller change (`Styled<"marginTop" | "alignSelf">`). */
export type Styled<P extends keyof Look = keyof Look> = {
  /** Each property it says, a longhand, as a value or a value by state, its tokens as `{ token }` references. */
  readonly $style: Readonly<Record<string, unknown>>
  readonly properties?: P
}

/** What a primitive's `style` takes: styles, and a condition's `false` or `undefined` for one that doesn't apply. */
export type Styles<P extends keyof Look = keyof Look> = Styled<P> | false | null | undefined | readonly Styles<P>[]

/** What `styles()` takes: each style an object of roles, or a function of its values (`(height: number) => ({ height
 * })`) that returns one, whose values are data and so may be raw. */
type Sheet = Record<string, Style<false> | ((...values: never[]) => Style<true>)>

/** Each shorthand, as the longhands it says. */
const longhands: Record<string, string[]> = {
  padding: ["paddingTop", "paddingBottom", "paddingStart", "paddingEnd"],
  paddingInline: ["paddingStart", "paddingEnd"],
  paddingBlock: ["paddingTop", "paddingBottom"],
  margin: ["marginTop", "marginBottom", "marginStart", "marginEnd"],
  marginInline: ["marginStart", "marginEnd"],
  marginBlock: ["marginTop", "marginBottom"],
  gap: ["rowGap", "columnGap"],
  inset: ["top", "bottom", "start", "end"],
  borderWidth: ["borderTopWidth", "borderBottomWidth", "borderStartWidth", "borderEndWidth"],
  borderRadius: ["borderTopStartRadius", "borderTopEndRadius", "borderBottomStartRadius", "borderBottomEndRadius"],
}

/** A value by the node's state (`{ default, hover }`), or `undefined` for one that's the same in every state. */
export const byState = (value: unknown): Record<string, unknown> | undefined => {
  const states: string[] = ["default", "hover", "pressed", "focused", "entering", "exiting"] satisfies ("default" | State)[]
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length && Object.keys(value).every((key) => states.includes(key)) ? (value as Record<string, unknown>) : undefined
}

/** A value, or each value by condition (`{ default, dark }`), made into another. */
const each = (value: any, change: (value: any) => unknown): unknown =>
  value && typeof value === "object" && "default" in value ? Object.fromEntries(Object.entries(value).map(([condition, one]) => [condition, change(one)])) : change(value)

/** A token as a host has it: its reference, or, for an app's own (`defineVars`), which no table holds, its value as
 * it is, which a host reads in a style as a dynamic one's. */
function referenced(value: any): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  if ("kind" in value && "id" in value) return value.id ? { token: value.id } : value.value
  if (value.negative && value.token) return value.token.id ? { token: value.token.id, negative: true } : each(value.token.value, (length: number) => -length)
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, referenced(one)]))
}

/** A style as a host reads it: its shorthands written out, so the last style to say a property is all it is. */
function written(style: Record<string, unknown>): Styled {
  const out: Record<string, unknown> = {}
  for (const [property, value] of Object.entries(style)) {
    if (value === undefined) continue
    // What moves names a shorthand by what it's written out as (`borderRadius`, its four corners).
    const moves = property === "transitionProperty" && Array.isArray(value) ? value.flatMap((one: string) => longhands[one] ?? [one]) : value
    for (const one of longhands[property] ?? [property]) out[one] = referenced(moves)
  }
  return { $style: out }
}

/// `const look = styles({ row: { flexDirection: "row", gap: tokens.space.md, backgroundColor: { default:
/// tokens.colour.card, hover: tokens.colour.muted } }, bar: (height: number, colour: `#${string}`) => ({ height,
/// backgroundColor: colour }) })`, then `<View style={[look.row, open() && look.open, look.bar(share() * 80,
/// item.colour)]} />`: styles, beside what they style, whose values are roles, never raw colours, sizes, shadows or fonts,
/// which fail the check (name a role; if none fits, add one in tokens.ts). A function is a dynamic style, as StyleX's are: a style of its values, which
/// are what it's called with as it's called (a height as a number moves, a colour from data), so its values may be raw.
/// The last style in a list to say a property is all it is. A component takes a caller's with a typed prop that names what it
/// may change: `style?: Styles<"marginTop" | "alignSelf">`.
export function styles<const T extends Sheet>(sheet: T): { [K in keyof T]: T[K] extends (...values: infer V) => infer R ? (...values: V) => Styled<keyof R & keyof Look> : Styled<keyof T[K] & keyof Look> } {
  return Object.fromEntries(Object.entries(sheet).map(([name, style]) => [name, typeof style === "function" ? (...values: never[]) => written(style(...values)) : written(style)])) as never
}

/** A token's value by condition, as `defineVars` takes it: one for every condition, or `{ default, dark }` (a
 * colour's light and dark, and a length's `touch` and `phone` too). */
type Value<T> = Varies<T>
type Defined<T> = { [K in keyof T]: T[K] extends Value<number> ? Token<"length"> : Token<"colour"> }

/// `export const brand = defineVars({ accent: illustration("the brand's own colour", { default: "#ff5500", dark: "#ff8844" }), tile: 72 })`, then `tokens` of
/// an app's own, which `styles()` takes as it does ours (`backgroundColor: brand.accent`): a colour is a hex colour, the
/// same in light and dark or `{ default, dark }`, and so is an `illustration`'s, as it's raw; and a length a number of pixels (`{ default, touch, phone }` where it
/// varies). As StyleX's `defineVars`: named exports of a module of the app's, which its other modules import. Both
/// hosts draw them the same.
export function defineVars<const T extends Record<string, Value<Hex & Mark> | Value<number>>>(vars: T): Defined<T> {
  return Object.fromEntries(Object.entries(vars).map(([name, value]) => {
    const first = value && typeof value === "object" && "default" in value ? value.default : value
    return [name, { kind: typeof first === "number" ? "length" : "colour", id: "", value }]
  })) as never
}

/// `const drawn = illustration("Chrome's own form, as Google draws it, in the picture of an agent filling it", { field:
/// "#e8f0fe", edge: "#c4c7c5" })`, then `<Box fill={drawn.field} />`: the raw values a picture draws with, where it's a
/// picture of what isn't ours (another product's screen, a device, a brand's mark, a person), which keeps its own look
/// in light and dark, and why. It's the one place outside tokens.ts a raw colour, length, shadow or font is written:
/// anywhere else the check refuses one, as a page names a role (`tokens.colour.secondaryLabel`), and a role that's
/// missing is added there. A static style of a picture is one too (`fly: illustration("…", { animationName: … })`, or
/// one value, `boxShadow: illustration("…", "0 4px 14px #0000002e")`), and so are an app's own tokens for one
/// (`defineVars(illustration("…", { … }))`). It gives back what it's given.
export const illustration = <const T>(_why: string, values: T): Drawn<T> => values as Drawn<T>

/** What a picture's raw values are as `illustration` gives them: each marked, which a static style then takes. */
export type Drawn<T> = T extends string | number ? T & Mark : T extends (...args: never[]) => unknown ? T : T extends object ? { [K in keyof T]: Drawn<T[K]> } : T

/** A length's negative: a margin, an inset or a move pulling the other way. */
export const negative = (token: Token<"length">): Pull => ({ token, negative: true })

/** A style from an app built before `styles()` ran as a page runs: the build wrote its id (and a dynamic one's values) in
 * place of what it says, which is in the app's own `styles.json`, where the host still reads it. Apps built against
 * the older library run on this one until each is built again, on every network, so this stays until none is. */
type Built = { readonly $id: string; readonly $dynamic?: unknown; readonly $focused?: readonly string[] }

/** What a host is sent of a style: the entries it says, or an older build's id and values. */
export const forHost = (style: Styled | Built) => ("$style" in style ? [style.$style] : style.$dynamic ? [style.$id, style.$dynamic] : [style.$id])

/** The properties a style says. */
export const saysProperties = (style: Styled | Built) => ("$style" in style ? Object.keys(style.$style) : Object.keys(style).filter((key) => !key.startsWith("$")))

/** Whether a style says a property's `focused` state. */
export const saysFocused = (style: Styled | Built, property: string) => ("$style" in style ? byState(style.$style[property])?.focused !== undefined : !!style.$focused?.includes(property))

/** The styles that apply, in order, as one list: what a list of `Styles` says, its falsy ones left out. */
export function flat(style: Styles | undefined, into: (Styled | Built)[] = []): (Styled | Built)[] {
  if (Array.isArray(style)) for (const one of style) flat(one, into)
  else if (style) into.push(style as Styled | Built)
  return into
}
