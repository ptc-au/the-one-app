// An app's routes drawn: the screen its path is at, for the page to render.
import { For, createMemo, onCleanup } from "solid-js"
import type { JSX } from "@solidjs/web"
import { where } from "#bridge"
import { register, match, type Route } from "../routes.ts"

/// `<Router routes={routes} />`: the screen the page's path is at (`navigate("/receipts/r_1")`, or the link it was
/// opened to), from its routes, SolidStart's file routes as a table: `{ path: "/receipts", component: Receipts,
/// children: [{ path: "[id]", component: Receipt }] }`, where a route with children draws `props.children` where the
/// child goes. A layout stays drawn while only its child changes, and is given the whole path's params, as SolidStart's `useParams` has them. A screen is given `params`: its path's `[id]`s and the address's query, which are the new link's where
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
  // The route at each depth, drawn once while it's the same route at the same params: a layout stays as what's inside it
  // changes (a list beside its item, a sidebar), and the screen at the end starts again where its query is another.
  const level = (depth: number): JSX.Element => {
    const here = createMemo(
      () => {
        const { found, query } = shown()
        const one = found[depth]
        return one && { ...one, key: JSON.stringify(depth === found.length - 1 ? [one.params, query] : one.params) }
      },
      { equals: (a, b) => a?.route === b?.route && a?.key === b?.key },
    )
    return <For each={[here()]}>{(one) => one?.route.component({
      get params() { return { ...shown().query, ...shown().found.at(-1)?.params } },
      get children() { return level(depth + 1) },
    })}</For>
  }
  return level(0)
}
