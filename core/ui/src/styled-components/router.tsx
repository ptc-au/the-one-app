// An app's routes drawn: the screen its path is at, for the page to render.
import { For, createMemo, onCleanup } from "solid-js"
import type { JSX } from "@solidjs/web"
import { where } from "#bridge"
import { register, match, type Matched, type Route } from "../routes.ts"

/// `<Router routes={routes} />`: the screen the page's path is at (`navigate("/receipts/r_1")`, or the link it was
/// opened to), from its routes, SolidStart's file routes as a table: `{ path: "/receipts", component: Receipts,
/// children: [{ path: "[id]", component: Receipt }] }`, where a route with children draws `props.children` where the
/// child goes. A screen is given `params`: its path's `[id]`s and the address's query, which are the new link's where
/// it's opened again with others, since a screen opened by another path starts again, as it did where each was a link.
export function Router(props: { routes: Route[] }): JSX.Element {
  register(props.routes)
  onCleanup(() => register(undefined))
  const shown = createMemo(() => {
    // A page opened with no path, as by its app's name, is at its first screen.
    const at = where() ?? { path: "/", query: {} }
    const found = match(props.routes, at.path)
    // An app with no first screen draws nothing until the link it was opened to arrives, which names one.
    if (!found && at.path === "/") return { found: [], query: at.query }
    if (!found) throw new Error(`No route at ${at.path}`)
    return { found, query: at.query }
  })
  const draw = (found: Matched[], query: Record<string, unknown>): JSX.Element => {
    if (!found.length) return undefined
    const [{ route, params }, ...inside] = found
    return route.component({ params: { ...query, ...params }, get children() { return inside.length ? draw(inside, query) : undefined } })
  }
  // One screen at a time, keyed by where it is, so a new path (or the same route with other params) is a new screen.
  return <For each={[shown()]}>{(one) => draw(one.found, one.query)}</For>
}
