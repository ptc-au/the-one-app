import type * as Page from "./types/ui.d.ts"
import { call, open as shown } from "#bridge"
import { confirm } from "./styled-components/sheet.tsx"
import { toast } from "./styled-components/toast.tsx"

// What One Core's `open` answers as an app is opened (`OneCore.Apps.Open`).
interface Opened {
  title?: string
  asks: { name: string; title: string; why: string; tool: string; inputs: object }[]
  missing: { name: string; title: string; by: string; why: string }[]
}

// `open("claims")`, as `bridge.ts`'s, first asks the server to open the app for whoever it's for, which makes their
// data, and asks them for each permission it needs that they haven't allowed, as a phone does the first time an app
// needs one: Don't Allow, which isn't asked again for this app, or Continue, which opens where they allow it, as
// Google's sign-in. Only then is the app shown. Started `behind`, or a web address or a file, nothing is asked.
export const open: typeof Page.open = async (app, options = {}) => {
  if (!options.behind && !/^(https?:|data:|\/\.file\/)/.test(app)) await asked(app.split(/[#/]/, 1)[0], options.subject)
  return shown(app, options)
}

async function asked(name: string, subject?: string) {
  let opened: Opened
  try {
    opened = JSON.parse(await call("open", { name }, { subject }))
  } catch {
    // A device that can't reach its network opens its apps from what it keeps, as it always has: they're asked next time.
    return
  }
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
