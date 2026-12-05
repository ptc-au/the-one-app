// An app's routes and how a path finds its own: SolidStart's file routes (`client/routes/receipts/[id].tsx` is
// `/receipts/[id]`), where a folder's layout route (`receipts.tsx`) draws `children` where its child goes.
import type { JSX } from "@solidjs/web"

export interface Route {
  /** `/receipts/[id]`: a `[name]` segment is a param. A child's is relative to its parent's. */
  path: string
  component: (props: { params: Record<string, unknown>; children?: JSX.Element }) => JSX.Element
  children?: Route[]
}
/** A route that matched, and the params its path gave. */
export interface Matched {
  route: Route
  params: Record<string, string>
}

const segments = (path: string) => path.split("/").filter(Boolean)
const isParam = (segment: string) => /^\[.+\]$/.test(segment)

/** The routes a path is at, outermost first (a layout, then its child), or none where it isn't at one. A route at a
 * literal segment beats one at a param, as SolidStart's router has it. */
export function match(routes: Route[], path: string): Matched[] | undefined {
  return find(routes, segments(path), {})
}
function find(routes: Route[], got: string[], params: Record<string, string>): Matched[] | undefined {
  // Ordered so that, at each segment, a literal comes before a param.
  const ordered = [...routes].sort((a, b) => {
    const [one, two] = [segments(a.path), segments(b.path)]
    for (let i = 0; i < Math.max(one.length, two.length); i++) if (isParam(one[i] ?? "") !== isParam(two[i] ?? "")) return isParam(one[i] ?? "") ? 1 : -1
    return 0
  })
  for (const route of ordered) {
    const own = segments(route.path)
    if (own.length > got.length) continue
    const here: Record<string, string> = { ...params }
    if (!own.every((segment, i) => (isParam(segment) ? ((here[segment.slice(1, -1)] = decodeURIComponent(got[i]!)), true) : segment === got[i]))) continue
    const left = got.slice(own.length)
    if (!left.length) {
      const index = route.children?.find((child) => !segments(child.path).length)
      return index ? [{ route, params: here }, { route: index, params: here }] : [{ route, params: here }]
    }
    const inside = route.children && find(route.children, left, here)
    if (inside) return [{ route, params: here }, ...inside]
  }
}

/** The routes the page's `Router` has, which `navigate` checks a path against. */
export let registered: Route[] | undefined
export const register = (routes: Route[] | undefined) => void (registered = routes)
