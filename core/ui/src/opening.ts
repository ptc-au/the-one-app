import type * as Page from "./types/ui.d.ts"
import { call, open as shown } from "#bridge"
import { confirm } from "./styled-components/sheet.tsx"
import { toast } from "./styled-components/toast.tsx"

// What `open` answers as an app is opened.
interface Opened {
  title?: string
  asks: { name: string; title: string; why: string; tool: string; inputs: object }[]
  missing: { name: string; title: string; by: string; why: string }[]
}

// Opens an app immediately so the open transition starts on the next frame, while running `open` on the network in
// parallel to record the open and prompt for any permissions or missing dependencies.
export const open: typeof Page.open = async (app, options = {}) => {
  if (/^(https?:|data:|\/\.file\/)/.test(app) || options.behind) return shown(app, options)
  const name = app.split(/[#/]/, 1)[0]
  void opening(name, options.subject).then((opened) => asked(name, options.subject, opened))
  return shown(app, options)
}

/** Calls the network's `open` tool in the background; returns undefined when offline. */
const opening = (name: string, subject?: string): Promise<Opened | undefined> =>
  call("open", { name }, { subject }).then((answer) => JSON.parse(answer) as Opened, () => undefined)

async function asked(name: string, subject: string | undefined, opened: Opened | undefined) {
  if (!opened) return
  const app = opened.title ?? name
  const denied: string[] = []
  for (const ask of opened.asks) {
    const why = ask.why.charAt(0).toUpperCase() + ask.why.slice(1)
    if (!(await confirm({ heading: `“${app}” wants to use ${ask.title}`, text: `${why}.`, action: "Continue", cancel: "Don’t Allow" }))) {
      denied.push(ask.name)
      continue
    }
    try {
      await shown(JSON.parse(await call(ask.tool, ask.inputs, { subject })).url)
    } catch (error) {
      toast(error as Error)
    }
  }
  if (denied.length) await call("open", { name, denied }, { subject }).catch((error) => toast(error as Error))
  if (opened.missing.length) toast(`${app} needs ${new Intl.ListFormat("en").format(opened.missing.map(({ title }) => title))}, which isn't here.`)
}
