// What the UI library's build makes of its tokens (src/tokens.ts) for each target: the web's CSS variables
// (src/tokens.css, written here, never by hand) and a native host's token table (drawing-primitives/renderer.ts's `Tokens`).
import { converter, parse } from "culori"
import { conditions, RUNTIME_VERSION, type Condition, type Rgba, type Token as Entry, type Tokens } from "./src/drawing-primitives/renderer.ts"
import { tokens, type Token } from "./src/tokens.ts"

type Varying = Record<"default" | Condition, unknown>
const all = [...new Set(Object.values(tokens).flatMap((group) => Object.values(group) as Token[]))]

/** A value by condition, as `{ default, dark, … }`, whether or not it varies. */
const varying = (value: unknown): Partial<Varying> => (value && typeof value === "object" && "default" in value ? (value as Varying) : { default: value })
/** Each value of a varying one, made into another. */
const each = (value: unknown, change: (value: any) => unknown) => {
  const by = varying(value)
  const made = Object.fromEntries(Object.entries(by).map(([condition, value]) => [condition, condition === "reducedTransparency" ? each(value, change) : change(value)]))
  return Object.keys(made).length === 1 ? made.default : made
}

const rgb = converter("rgb")
function rgba(colour: string): Rgba {
  const { r, g, b, alpha = 1 } = rgb(parse(colour)!)
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000
  return [round(r), round(g), round(b), round(alpha)]
}

/** A spring from 0 to 1, as SwiftUI's `.spring(duration:bounce:)` moves (its stiffness and damping, a mass of 1), as CSS
 * draws it: how long it takes to settle, in milliseconds, and its path then as a `linear()` easing. */
function sprung(duration: number, bounce: number) {
  const response = duration / 1000
  const stiffness = (2 * Math.PI / response) ** 2
  const damping = (4 * Math.PI * (bounce >= 0 ? 1 - bounce : 1 / (1 + bounce))) / response
  const path = [0]
  let [x, v, t] = [0, 0, 0]
  const step = 1 / 1000
  while (t < 5 && (Math.abs(1 - x) > 0.001 || Math.abs(v) > 0.01)) {
    v += (stiffness * (1 - x) - damping * v) * step
    x += v * step
    t += step
    path.push(x)
  }
  const points = 40
  const easing = Array.from({ length: points + 1 }, (_, at) => +(at === points ? 1 : path[Math.round((at / points) * (path.length - 1))]).toFixed(4))
  return { settles: Math.round(t * 1000), easing: `linear(${easing.join(", ")})` }
}

const css = (length: any) => ("rem" in length ? `${+length.rem.toFixed(4)}rem` : "px" in length ? `${length.px}px` : `${length.percent}%`)

/** A token's CSS variables, each by name, as they are where `condition` holds (or by default). */
function declared(token: Token, condition: "default" | Condition): [string, string][] {
  const at = (value: unknown) => varying(value)[condition]
  const value = token.value as any
  switch (token.kind) {
    case "colour": {
      if (condition === "reducedTransparency") {
        const tinted = varying(value)[condition] as any
        if (tinted === undefined) return []
        const by = varying(tinted)
        return [[token.id, by.dark ? `light-dark(${by.default}, ${by.dark})` : String(by.default)]]
      }
      if (condition !== "default") return []
      if (value.of) return [[token.id, `color-mix(in oklab, var(--${value.of.id}) ${+(value.alpha * 100).toFixed(2)}%, transparent)`]]
      const by = varying(value)
      return [[token.id, by.dark ? `light-dark(${by.default}, ${by.dark})` : String(by.default)]]
    }
    case "material": {
      const at = varying(value)[condition] as any
      return at ? [[token.id, at.blur.px === 0 ? "none" : `blur(${css(at.blur)}) saturate(${at.saturate})`]] : []
    }
    case "length":
    case "radius": {
      const length = at(value)
      return length ? [[token.id, css(length)]] : []
    }
    case "shadow": {
      const shadows = at(value) as any[] | undefined
      return shadows ? [[token.id, shadows.map((shadow) => `${shadow.inset ? "inset " : ""}${shadow.x}px ${shadow.y}px ${shadow.blur}px ${shadow.spread}px ${shadow.colour}`).join(", ")]] : []
    }
    case "font":
      return condition === "default" ? [[token.id, value.map((family: string) => (/^[\w-]+$/.test(family) ? family : `"${family}"`)).join(", ")]] : []
    case "weight": {
      const weight = at(value)
      return weight === undefined ? [] : [[token.id, String(weight)]]
    }
    case "type":
      return condition === "default" && value.tracking ? [[`${token.id.replace(/^type-/, "")}-tracking`, `${value.tracking}em`]] : []
    case "motion": {
      if (value.bounce !== undefined) {
        // A spring is its settling time and path by default, and an ease of its reduced duration with less motion.
        if (condition === "reducedMotion") return [[token.id, `${varying(value.duration).reducedMotion}ms`], [token.id.replace(/^move-/, "ease-"), `cubic-bezier(${value.easing.join(", ")})`]]
        if (condition !== "default") return []
        const { settles, easing } = sprung(varying(value.duration).default as number, value.bounce)
        return [[token.id, `${settles}ms`], [token.id.replace(/^move-/, "ease-"), easing]]
      }
      const duration = at(value.duration)
      const easing = at(value.easing) as number[] | undefined
      return [
        ...(duration === undefined ? [] : [[token.id, `${duration}ms`] as [string, string]]),
        ...(easing === undefined ? [] : [[token.id.replace(/^move-/, "ease-"), `cubic-bezier(${easing.join(", ")})`] as [string, string]]),
      ]
    }
  }
  throw new Error(`No CSS for a ${token.kind}`)
}

const indent = (rules: string) => rules.replace(/^(?=.)/gm, "  ")

/** Where each condition holds, as CSS says it, in the order they win. A colour's dark is its `light-dark()`, which
 * follows `color-scheme` wherever it's used: the page's, which a client sets from Colour Mode, or a part's own. */
const where: Record<Condition, (rules: string) => string> = {
  dark: (rules) => `:root.dark {\n${rules}}\n@media (prefers-color-scheme: dark) {\n  :root:not(.light) {\n${indent(rules)}  }\n}\n`,
  touch: (rules) => `@media (pointer: coarse) {\n  :root {\n${indent(rules)}  }\n}\n`,
  // An iPhone's or iPad's rem is its body text size, which its person chose (`-webkit-touch-callout` is known only to iOS).
  phone: (rules) => `@supports (-webkit-touch-callout: none) and (font: -apple-system-body) {\n  :root {\n    font: -apple-system-body;\n${indent(rules)}  }\n}\n`,
  reducedMotion: (rules) => `@media (prefers-reduced-motion: reduce) {\n  :root {\n${indent(rules)}  }\n}\n`,
  reducedTransparency: (rules) => `@media (prefers-reduced-transparency: reduce) {\n  :root {\n${indent(rules)}  }\n}\n`,
}

/** Tokens as CSS variables, on `:root`, as they are by default and where each condition holds. */
export function variablesCss(list: Token[], header: string): string {
  const rules = (condition: "default" | Condition) => list.flatMap((token) => declared(token, condition)).map(([name, value]) => `  --${name}: ${value};\n`).join("")
  return [
    header,
    `:root {\n${rules("default")}}\n`,
    ...conditions.map((condition) => (rules(condition) ? where[condition](rules(condition)) : "")),
  ].join("")
}

/** The UI library's tokens as CSS variables. */
export const tokensCss = () => variablesCss(all, "/* The design tokens as CSS variables, made from tokens.ts by the UI library's build (tables.ts). Don't edit it: edit tokens.ts. */\n")

/** A token as a native host's table has it. */
function tokenEntry(token: Token): Entry {
  const value = token.value as any
  switch (token.kind) {
    case "colour": {
      if (!value.of) return { kind: "colour", value: each(value, rgba) as never }
      // A colour at a part of another's opacity, as it is in each condition the other's varies by.
      const of = varying(value.of.value)
      return { kind: "colour", value: each(of.dark ? of : of.default, (colour: string) => { const [r, g, b, a] = rgba(colour); return [r, g, b, Math.round(a * value.alpha * 10000) / 10000] }) as never }
    }
    case "shadow":
      return { kind: "shadow", value: each(value, (shadows: any[]) => shadows.map((shadow) => ({ x: { px: shadow.x }, y: { px: shadow.y }, blur: { px: shadow.blur }, spread: { px: shadow.spread }, colour: rgba(shadow.colour), ...(shadow.inset ? { inset: true } : {}) }))) as never }
    case "type":
      return { kind: "type", value: { font: value.font.id, size: value.size.value, lineHeight: value.lineHeight, weight: value.weight.id, tracking: value.tracking, tabular: value.tabular } }
    default:
      return { kind: token.kind, value } as Entry
  }
}

/** The tokens as a native host's table. */
export function tokensTable(): Tokens {
  return { v: RUNTIME_VERSION, tokens: Object.fromEntries(all.map((token) => [token.id, tokenEntry(token)])) }
}

if (import.meta.main) process.stdout.write(tokensCss())
