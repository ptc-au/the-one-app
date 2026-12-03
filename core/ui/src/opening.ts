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

// `open("claims")`, as `bridge.ts`'s, asks the server to open the app for whoever it's for, which makes their data, and
// asks them for each permission it needs that they haven't allowed, as a phone does the first time an app needs one:
// Don't Allow, which isn't asked again for this app, or Continue, which opens where they allow it, as Google's
// sign-in. An app whose last open on this device had nothing to ask is shown at once, the server asked beside it, as a
// phone opens an app whose permissions are settled without a word; one that had, or that hasn't been opened here yet,
// is shown once it's asked, which a finger landing on its icon (`behind`) starts, so its tap waits for that rather than
// asking again. A web address or a file asks nothing.
export const open: typeof Page.open = async (app, options = {}) => {
  if (/^(https?:|data:|\/\.file\/)/.test(app)) return shown(app, options)
  const name = app.split(/[#/]/, 1)[0]
  const key = `${options.subject ?? ""}|${name}`
  const early = landed.get(key)
  landed.delete(key)
  if (options.behind) {
    if (!settled.has(key)) landed.set(key, { at: performance.now(), answer: early?.answer ?? opening(name, options.subject) })
    return shown(app, options)
  }
  const answer = early && performance.now() - early.at < LANDED_FOR ? early.answer : opening(name, options.subject)
  if (settled.has(key)) {
    void answer.then((opened) => asked(key, name, options.subject, opened))
    return shown(app, options)
  }
  await asked(key, name, options.subject, await answer)
  return shown(app, options)
}

/// The apps, by `<subject>|<name>`, whose last open on this device asked nothing, so they're shown at once: kept on
/// it, so a page loaded again, as it is with each update, opens them at once too.
const SETTLED = "one.opened"
const settled = new Set<string>(kept())

function kept(): string[] {
  try {
    return JSON.parse(localStorage.getItem(SETTLED) ?? "[]") as string[]
  } catch {
    return []
  }
}

function keep() {
  try {
    localStorage.setItem(SETTLED, JSON.stringify([...settled]))
  } catch {
    // Refused, as in a private window: this page still opens them at once.
  }
}

/// The server's `open` of an app, asked as a finger landed on its icon, by `<subject>|<name>`, with when.
const landed = new Map<string, { at: number; answer: Promise<Opened | undefined> }>()

/// How long what a finger landing asked is the tap's: a tap lifts within it, and a finger held longer drags or holds.
const LANDED_FOR = 2000

/// The server's `open` of app `name` for `subject`; nothing where the device can't reach its network, which opens its
/// apps from what it keeps, as it always has: they're asked next time.
const opening = (name: string, subject?: string): Promise<Opened | undefined> =>
  call("open", { name }, { subject }).then((answer) => JSON.parse(answer) as Opened, () => undefined)

async function asked(key: string, name: string, subject: string | undefined, opened: Opened | undefined) {
  if (!opened) return
  const was = settled.has(key)
  if (opened.asks.length) settled.delete(key)
  else settled.add(key)
  if (was !== settled.has(key)) keep()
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
