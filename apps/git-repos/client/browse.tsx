// Git Repos: the repos someone may read, and each one opening beside them as GitHub shows a repo: its files at a branch
// with the newest commit and its README, its history, and its pull requests, which whoever pushes merges or
// closes. A commit is pushed over the repo, and a file over the folder it's in. Each route (`routes/index.tsx` the list, `routes/[owner]/[name].tsx`
// a repo, as GitHub's address has it) draws this shell with its repo open or none.
import { createEffect, createMemo, createProjection, createSignal, For, refresh, Show } from "solid-js"
import { marked, type Token, type Tokens } from "marked"
import { Avatar, Badge, Button, call, changed, confirm, Empty, Errored, Field, go, Icon, Input, List, Loading, Menu, navigate, Path, plural, Pressable, Row, Screen, ScrollView, Search, Section, Select, share, Sheet, Shelf, since, size, Spinner, Split, styles, Svg, Tabs, Text, toast, tokens, View, viewport, VirtualizedList } from "ui"
import { branches, close as closePullRequest, commit as fetchCommit, create, file as fetchFile, list, log as fetchLog, merge as mergePullRequest, patches as fetchPatches, pullRequests as fetchPullRequests, remove as removeRepo, treeOf } from "../server/index.ts"

type Commit = Awaited<ReturnType<typeof fetchLog>>["commits"][number]
/** A file of a commit, as `commit` lists it, and its patch and counts, as `patches` answers them. */
type Changed = Awaited<ReturnType<typeof fetchCommit>>["files"][number]
type Patch = Awaited<ReturnType<typeof fetchPatches>>["patches"][number]
/** A pull request, as `pull_requests` answers it (its query's answer is typed `never`: the server casts its sorted list). */
interface PullRequest {
  readonly name: string
  readonly title: string
  readonly state: "open" | "merged" | "closed"
  readonly by: string
  readonly into: string
  readonly commits: readonly unknown[]
  readonly at: number
}

/** Where in the open repo: a view, and a folder, a file or a commit. */
interface At {
  tab: string
  path?: string
  file?: string
  /** A commit open over the repo, as its history row has it: what its screen draws before the rest has come. */
  commit?: Commit
}

/** Another app's tool, as its answer's JSON says. */
const json = <T,>(tool: string, inputs?: object, options?: { subject?: string }): Promise<T> => call(tool, inputs, options).then(JSON.parse)
type Listed = Awaited<ReturnType<typeof list>>["repos"][number]
const repos = createProjection(() => list({}))
changed(() => refresh(repos))

/// The repo open beside the list, by its name (users/alice/notes' address is /alice/notes, as GitHub's), and where in it:
/// a view, and a folder, a file or a commit.
const [shown, setShown] = createSignal<{ owner: string; name: string }>()
const open = () => {
  const one = shown()
  return one && (repos.repos.find((listed) => listed.owner === one.owner && listed.name === one.name)?.repo ?? `${one.owner}/${one.name}`)
}
/// Opens a repo by its name (users/alice/made/git-repos/notes), as a step Back goes back from, or the list alone.
function setOpen(repo?: string) {
  if (!repo) return navigate("/")
  const listed = repos.repos.find((one) => one.repo === repo)
  navigate(`/${listed ? listed.owner : repo.split("/")[1]}/${listed ? listed.name : repo.split("/").pop()}`)
}
const [at, setAt] = createSignal<At>({ tab: "code", path: "" })
const [ref, setRef] = createSignal<string>()
const [adding, setAdding] = createSignal(false)
/// The repo being moved to someone else, by its name.
const [moving, setMoving] = createSignal<string>()

/// A transfer waiting to be accepted, as `permissions_transfers` lists it.
interface Transfer {
  artifact: string
  to: string
  by: string
}
const transfersAnswer = createProjection(() => json<{ transfers: Transfer[] }>("permissions_transfers"))
const transfers = () => transfersAnswer.transfers.filter((one) => one.artifact.includes("/made/git-repos/"))
changed(() => refresh(transfersAnswer))

/// Who something is, as its name's last part: users/alice is alice.
const short = (name: unknown) => String(name ?? "").split("/").pop()!

// Phosphor's folder and git-branch, which the UI library's Icon hasn't, drawn as its icons are, in the colour of the text
// around them.
const FOLDER = "M216,72H131.31L104,44.69A15.86,15.86,0,0,0,92.69,40H40A16,16,0,0,0,24,56V200.62A15.4,15.4,0,0,0,39.38,216H216.89A15.13,15.13,0,0,0,232,200.89V88A16,16,0,0,0,216,72Z"
const BRANCH = "M232,64a32,32,0,1,0-40,31v17a8,8,0,0,1-8,8H96a23.84,23.84,0,0,0-8,1.38V95a32,32,0,1,0-16,0v66a32,32,0,1,0,16,0V144a8,8,0,0,1,8-8h88a24,24,0,0,0,24-24V95A32.06,32.06,0,0,0,232,64ZM64,64A16,16,0,1,1,80,80,16,16,0,0,1,64,64ZM96,192a16,16,0,1,1-16-16A16,16,0,0,1,96,192Z"
const Folder = () => <Svg viewBox="0 0 256 256" aria-hidden="true" style={look.glyph}><Path d={FOLDER} /></Svg>
const Branchy = () => <Svg viewBox="0 0 256 256" aria-hidden="true" style={look.glyph}><Path d={BRANCH} /></Svg>

/// Does something that changes a repo, and says why if it couldn't. → whether it did.
async function does<T>(write: () => Promise<T>) {
  try {
    const result = await write()
    refresh(repos)
    return result ?? true
  } catch (error) {
    toast(error as Error)
    return false
  }
}

/// Goes somewhere in the open repo, as a move.
const to = (where: At, back?: boolean) => go(() => setAt(where), { back })
/// Opens a commit over the repo, with what its row says of it.
const see = (commit: Commit) => to({ tab: "history", commit: { sha: commit.sha, subject: commit.subject, author: commit.author, at: commit.at } })

const look = styles({
  // What a repo's page is laid out with: a bordered card the readable width, and a bar of what's where.
  card: { maxWidth: tokens.length.readable, borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, borderRadius: tokens.radius.medium, overflow: "hidden", backgroundColor: tokens.colour.card },
  bar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.length.gutter, maxWidth: tokens.length.readable },
  head: { paddingBlock: tokens.grid[2.5], paddingInline: tokens.grid[4], borderBottomWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, backgroundColor: tokens.colour.quinaryLabel },
  commitHead: { flexDirection: "row", alignItems: "baseline", gap: tokens.grid[2] },
  readmeHead: { backgroundColor: tokens.colour.card },
  foot: { borderBottomWidth: 0, borderTopWidth: tokens.length.hairline },
  page: { gap: tokens.length.gutter, paddingTop: tokens.length.gutter },
  glyph: { width: tokens.length.icon, height: tokens.length.icon, flexShrink: 0 },
  actions: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  strong: { fontWeight: tokens.weight.medium },
  title: { font: tokens.type.title },
  footnote: { font: tokens.type.caption, color: tokens.colour.secondaryLabel },
  quiet: { color: tokens.colour.secondaryLabel },
  removed: { backgroundColor: tokens.colour.redTint },
  added: { backgroundColor: tokens.colour.greenTint },
  oneLine: { lineClamp: 1 },
  shrinks: { flexGrow: 1, flexShrink: 1 },
  crumbs: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.grid[1] },
  branch: { flexDirection: "row", alignItems: "center", gap: tokens.grid[1.5], paddingBlock: tokens.grid[1.5], paddingInline: tokens.grid[3], borderWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, borderRadius: tokens.radius.medium },
  between: { borderTopWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel },
  entry: { flexDirection: "row", alignItems: "center", gap: tokens.grid[3], paddingBlock: tokens.grid[2.5], paddingInline: tokens.grid[4] },
  markdown: { gap: tokens.grid[3], paddingBlock: tokens.grid[3], paddingInline: tokens.grid[6] },
  heading: { paddingTop: tokens.grid[2] },
  majorHeading: { paddingBottom: tokens.grid[1], borderBottomWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel },
  items: { gap: tokens.grid[1] },
  item: { flexDirection: "row", gap: tokens.grid[2] },
  bullet: { width: tokens.grid[6], flexShrink: 0, textAlign: "end", color: tokens.colour.secondaryLabel },
  itemBody: { flexGrow: 1, flexShrink: 1, gap: tokens.grid[1] },
  code: { borderRadius: tokens.radius.small, backgroundColor: tokens.colour.quinaryLabel },
  quote: { gap: tokens.grid[3], paddingStart: tokens.grid[3], borderStartWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel, color: tokens.colour.secondaryLabel },
  rule: { borderBottomWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel },
  tableRow: { flexDirection: "row", gap: tokens.grid[4], paddingBlock: tokens.grid[1.5], borderBottomWidth: tokens.length.hairline, borderColor: tokens.colour.quinaryLabel },
  cell: { flexGrow: 1, flexBasis: 0 },
  scroll: { flexDirection: "row" },
  lines: { flexGrow: 1, flexShrink: 0, paddingBlock: tokens.grid[2] },
  across: (width: number) => ({ minWidth: width }),
  line: { alignItems: "flex-start" },
  content: { flexDirection: "row", gap: tokens.grid[4], paddingInline: tokens.grid[4], flexShrink: 0 },
  number: { width: tokens.grid[8], flexShrink: 0, textAlign: "end" },
  lineText: { flexShrink: 0, color: tokens.colour.label, fontFamily: tokens.font.mono, whiteSpace: "nowrap" },
  message: { padding: tokens.grid[4] },
  path: { fontFamily: tokens.font.mono },
  waiting: { alignItems: "center", justifyContent: "center", paddingBlock: tokens.grid[6] },
  owned: { flexDirection: "row", alignItems: "center", gap: tokens.grid[2] },
  // A repo's row: its owner's mark, its name with who can see it, and what it is and when it was pushed to.
  owner: { fontWeight: tokens.weight.regular, color: tokens.colour.secondaryLabel },
  name: { fontWeight: tokens.weight.semibold },
  chips: { gap: tokens.grid[2] },
  chip: { flexShrink: 0, height: tokens.length.control, paddingInline: tokens.grid[4], alignItems: "center", justifyContent: "center", borderRadius: tokens.radius.full, backgroundColor: tokens.colour.quinaryLabel, color: tokens.colour.label },
  chosen: { backgroundColor: tokens.colour.label, color: tokens.colour.background },
  filters: { gap: tokens.grid[3] },
})

/// The name a new repo may have.
const NAME = /^[a-z0-9][a-z0-9_-]*$/

function NewRepo() {
  const groups = createProjection(() => (adding() ? json<{ groups: { group: string; called?: string }[] }>("permissions_groups") : Promise.resolve({ groups: [] })))
  const whose = createMemo(() => [{ value: "", label: "You" }, ...groups.groups.map((group) => ({ value: group.group, label: group.called ?? short(group.group) }))])
  const [forWhom, setFor] = createSignal("")
  const [name, setName] = createSignal("")
  const [sent, setSent] = createSignal(false)
  const make = async () => {
    setSent(true)
    if (!NAME.test(name())) return
    if (!(await does(() => call("git-repos_create", { name: name() }, forWhom() ? { subject: forWhom() } : undefined)))) return
    setAdding(false)
    setOpen(`${forWhom() || (await mine())}/made/git-repos/${name()}`)
  }
  return (
    <Sheet heading="New Repo" open={adding()} onClose={() => setAdding(false)}>
      <Field label="Name" hint="Lowercase letters, digits, - and _." error={sent() && !NAME.test(name()) ? "Use lowercase letters, digits, - and _, starting with a letter or digit." : undefined}>
        <Input required autoFocus autoCapitalize="none" autoCorrect={false} spellCheck={false} value={name()} onChangeText={setName} onSubmitEditing={make} />
      </Field>
      <Errored heading="Can't show who it can be for">
        <Loading fallback={<Spinner delay />}>
          <Show when={groups.groups.length}>
            <Field label="Owner">
              <Select.Root items={whose()} value={forWhom()} onValueChange={setFor} />
            </Field>
          </Show>
        </Loading>
      </Errored>
      <Button onPress={make}>Create</Button>
    </Sheet>
  )
}

/// Who's asking, for the name of a repo they just made.
const mine = async () => (await json<{ people: { who: string }[] }>("sign-in_people")).people[0].who

/// Moves a repo to a person, a group or the network, as GitHub's Transfer ownership does. Whoever it's moved to accepts it
/// first, unless the network's owner moves it.
function MoveRepo() {
  const choices = createProjection(() => {
    const repo = moving()
    if (!repo) return Promise.resolve({ options: [] })
    return Promise.all([json<{ members: string[] }>("permissions_members", { of: "network" }), json<{ groups: { group: string; called?: string }[] }>("permissions_groups"), mine()]).then(([{ members }, { groups }, me]) => {
      const whose = repo.split("/made/")[0]
      const people = members.filter((who) => who !== me && who !== whose).map((who) => ({ value: who, label: short(who) }))
      const mine = groups.filter((one) => one.group !== whose).map((one) => ({ value: one.group, label: `${one.called ?? short(one.group)} (group)` }))
      return { options: [...people, ...mine, ...(whose === "network" ? [] : [{ value: "network", label: "Everyone (the network)" }])] }
    })
  })
  const [picked, setPicked] = createSignal<string>()
  const to = () => picked() ?? choices.options[0]?.value
  const send = async () => {
    const repo = moving()
    if (!repo || !to()) return
    const result = await does(() => call("permissions_transfer", { artifact: repo, to: to() }))
    if (!result) return
    const moved = JSON.parse(String(result)) as { now: string; state: string }
    setMoving()
    setPicked()
    if (moved.state === "waiting") {
      toast(`Waiting for ${short(moved.now.split("/made/")[0])} to accept it.`)
    } else {
      setOpen()
      toast(`Moved to ${short(moved.now.split("/made/")[0])}.`)
    }
  }
  return (
    <Sheet heading={`Move ${short(moving())}`} open={!!moving()} onClose={() => setMoving()}>
      <Errored heading="Can't show where it can move">
        <Field label="Move to" hint="Its history, who else reads it and its old address go with it. Whoever it's moved to accepts it first, unless you own the network.">
          <Loading fallback={<Spinner delay />}>
            <Select.Root items={choices.options} value={to()} onValueChange={setPicked} />
          </Loading>
        </Field>
      </Errored>
      <Button onPress={send}>Move</Button>
    </Sheet>
  )
}

/// Moves waiting for someone: to accept or decline, and the ones asked for, to take back.
function Waiting() {
  const answer = async (tool: "permissions_accept" | "permissions_decline", one: Transfer) => {
    if (await does(() => call(tool, { artifact: one.artifact }))) refresh(transfersAnswer)
  }
  return (
    <Show when={transfers().length}>
      <Section heading="Waiting">
        <List each={transfers()}>
          {(one) => (
            <Row
              heading={short(one().artifact)}
              text={`${one().by === me() ? `Waiting for ${short(one().to)} to accept it` : `${short(one().by)} wants to move it to ${short(one().to)}`}`}
              action={
                <View style={look.actions}>
                  <Show when={one().by !== me()}>
                    <Button variant="secondary" onPress={() => answer("permissions_accept", one())}>
                      Accept
                    </Button>
                  </Show>
                  <Button variant="ghost" onPress={() => answer("permissions_decline", one())}>
                    {one().by === me() ? "Take Back" : "Decline"}
                  </Button>
                </View>
              }
            />
          )}
        </List>
      </Section>
    </Show>
  )
}
const me = createMemo(() => mine())

/// Who can see a repo: Private, where only its owner and the people it's shared with by name do; Everyone, where the whole
/// network can read it; or the name of the group it's shared with.
function Visible(props: { repo: Listed }) {
  return <Badge variant="outline">{props.repo.visibility === "private" ? "Private" : props.repo.visibility === "everyone" ? "Everyone" : props.repo.group!}</Badge>
}

/// Which repos are shown: all, those that are yours, or those shared with you.
const [view, setView] = createSignal("all")
const [query, setQuery] = createSignal("")

/// A way to choose a list's view, as a computer's tabs and a phone's chips.
function Views(props: { counts: Record<string, number> }) {
  const views = [
    ["all", "All"],
    ["yours", "Yours"],
    ["shared", "Shared with you"],
  ]
  return (
    <Show
      when={viewport().width >= 768}
      fallback={
        <Shelf role="toolbar" aria-label="Show" style={look.chips}>
          <For each={views}>
            {(one) => (
              <Pressable role="button" aria-pressed={view() === one[0] ? "true" : "false"} onPress={() => setView(one[0])} style={[look.chip, view() === one[0] && look.chosen]}>
                <Text>{`${one[1]} ${props.counts[one[0]]}`}</Text>
              </Pressable>
            )}
          </For>
        </Shelf>
      }
    >
      <Tabs.Root value={view()} onValueChange={setView}>
        <Tabs.List>
          <For each={views}>{(one) => <Tabs.Trigger value={one[0]}>{`${one[1]} ${props.counts[one[0]]}`}</Tabs.Trigger>}</For>
          <Tabs.Indicator />
        </Tabs.List>
      </Tabs.Root>
    </Show>
  )
}

function GitRepos() {
  const yours = (repo: Listed) => repo.whose === me()
  const found = () => {
    const words = query().trim().toLowerCase()
    return repos.repos.filter((repo) => `${repo.owner}/${repo.name} ${repo.description ?? ""}`.toLowerCase().includes(words))
  }
  const counts = () => ({ all: found().length, yours: found().filter(yours).length, shared: found().filter((repo) => !yours(repo)).length })
  const shown = () => found().filter((repo) => view() === "all" || (view() === "yours") === yours(repo)).toSorted((a, b) => b.pushed - a.pushed)
  return (
    <Screen heading="Git Repos" action={<Button onPress={() => setAdding(true)}>New</Button>}>
      <Waiting />
      <Show when={repos.repos.length} fallback={<Empty>No repos yet.</Empty>}>
        <View style={look.filters}>
          <Search placeholder="Find a repository…" aria-label="Find a repository" value={query()} onChangeText={setQuery} />
          <Views counts={counts()} />
        </View>
        <Show when={shown().length} fallback={<Empty>No repositories match.</Empty>}>
          <List each={shown()} keyed={(repo) => repo.repo}>
            {(repo) => (
              <Row
                start={<Avatar subject={repo().whose} name={repo().owner} />}
                heading={
                  <>
                    <Text style={look.owner}>{repo().owner}/</Text>
                    <Text style={look.name}>{repo().name}</Text>
                  </>
                }
                badge={<Visible repo={repo()} />}
                text={repo().description ?? undefined}
                meta={repo().pushed ? `Pushed ${since(repo().pushed)}` : "Empty"}
                current={repo().repo === open()}
                onPress={() => go(() => (setAt({ tab: "code", path: "" }), setRef(), setOpen(repo().repo)))}
              />
            )}
          </List>
        </Show>
      </Show>
    </Screen>
  )
}

/// A repo, as GitHub's page has it: what it is and how to clone it, then its code, history and pull_requests.
type About = Awaited<ReturnType<typeof branches>>

/// A repo, with a commit pushed over it while one is open, as a phone pushes any detail and swipes it back, and a file
/// pushed over the folder it's in inside that.
function Repo(props: { repo: string }) {
  const about = createProjection(() => branches({ repo: props.repo }))
  const branch = () => ref() ?? about.head
  // Back from a file is the folder it's in.
  const folder = () => (at().file ?? "").split("/").slice(0, -1).join("/")
  return (
    <Split open={!!at().commit} onClose={() => to({ tab: "history" }, true)} detail={<Show when={at().commit}>{(commit) => <CommitScreen repo={props.repo} commit={commit()} />}</Show>}>
      <Split open={!!at().file} onClose={() => to({ tab: "code", path: folder() }, true)} detail={<Show when={at().file}>{(file) => <File repo={props.repo} about={about} branch={branch()} path={file()} />}</Show>}>
        <RepoScreen repo={props.repo} about={about} branch={branch} />
      </Split>
    </Split>
  )
}

function RepoScreen(props: { repo: string; about: About; branch: () => string }) {
  const about = props.about
  const clone = async () => (await share(`git clone ${about.clone}`)) === "copied" && toast("Copied the clone command.")
  const remove = async () => {
    if (!(await confirm({ heading: `Remove ${short(props.repo)}?`, text: "Nobody can read, clone or push to it until you restore it.", action: "Remove", destructive: true }))) return
    if (await does(() => removeRepo({ repo: props.repo }))) setOpen()
  }
  return (
    <Screen
      heading={`${about.owner}/${short(props.repo)}`}
      back
      action={
        <View style={look.actions}>
          <Button onPress={clone}>Clone</Button>
          <Show when={about.owns}>
            <Menu.Root onSelect={(value) => (value === "move" ? setMoving(props.repo) : value === "remove" && remove())}>
              <Menu.Trigger />
              <Menu.Positioner>
                <Menu.Content>
                  <Menu.Item value="move">Transfer…</Menu.Item>
                  <Menu.Item value="remove" destructive>
                    Remove Repo
                  </Menu.Item>
                </Menu.Content>
              </Menu.Positioner>
            </Menu.Root>
          </Show>
        </View>
      }
    >
      <View style={look.owned}>
        <Avatar subject={about.whose} name={about.owner} size="small" />
        <Text style={look.footnote}>{about.pushes ? "You push to it" : "You read it"}</Text>
      </View>
      <Tabs.Root value={at().tab} onValueChange={(tab) => setAt({ tab, path: "" })}>
        <Tabs.List>
          <Tabs.Trigger value="code">Code</Tabs.Trigger>
          <Tabs.Trigger value="history">History</Tabs.Trigger>
          <Tabs.Trigger value="pull_requests">Pull Requests</Tabs.Trigger>
          <Tabs.Indicator />
        </Tabs.List>
        <Tabs.Content value="code">
          <Loading fallback={<Spinner delay />}>
            <Code repo={props.repo} about={about} branch={props.branch()} />
          </Loading>
        </Tabs.Content>
        <Tabs.Content value="history">
          <Loading fallback={<Spinner delay />}>
            <History repo={props.repo} branch={props.branch()} />
          </Loading>
        </Tabs.Content>
        <Tabs.Content value="pull_requests">
          <Loading fallback={<Spinner delay />}>
            <PullRequests repo={props.repo} pushes={about.pushes} />
          </Loading>
        </Tabs.Content>
      </Tabs.Root>
    </Screen>
  )
}

/// Where a folder or file is, each part of its path going back up to it.
function Crumbs(props: { repo: string; path: string; folder?: boolean }) {
  const parts = () => props.path.split("/").filter(Boolean)
  const crumb = (name: string, where: At) => (
    <Pressable role="button" onPress={() => to(where, true)}>
      <Text style={look.strong}>{name}</Text>
    </Pressable>
  )
  return (
    <View role="navigation" aria-label="Path" style={look.crumbs}>
      {crumb(short(props.repo), { tab: "code", path: "" })}
      <For each={parts()}>
        {(part, index) => (
          <>
            <Text aria-hidden="true" style={look.quiet}>/</Text>
            <Show when={index() < parts().length - 1 || props.folder} fallback={<Text style={look.strong}>{part}</Text>}>
              {crumb(part, { tab: "code", path: parts().slice(0, index() + 1).join("/") })}
            </Show>
          </>
        )}
      </For>
    </View>
  )
}

/// The branch open, and where there's more than one, the way to another, which starts at its top: the folder or file open
/// may not be there.
function Branch(props: { about: About; branch: string }) {
  const name = () => <Text style={look.strong}>{props.branch}</Text>
  return (
    <Show
      when={props.about.branches.length > 1}
      fallback={
        <View style={look.branch}>
          <Branchy />
          {name()}
        </View>
      }
    >
      <Menu.Root onSelect={(value) => (setRef(value), setAt({ tab: "code", path: "" }))}>
        <Menu.Trigger variant="outline" aria-label={`Branch: ${props.branch}`}>
          <Branchy /> {props.branch} <Icon name="caret-up-down" />
        </Menu.Trigger>
        <Menu.Positioner>
          <Menu.Content>
            <For each={props.about.branches}>{(one) => <Menu.Item value={one.branch}>{one.branch}</Menu.Item>}</For>
          </Menu.Content>
        </Menu.Positioner>
      </Menu.Root>
    </Show>
  )
}

/** A folder at a branch, as `tree` answers it (typed `never`, as the server casts it). */
interface Tree {
  readonly empty?: boolean
  readonly commit?: Commit
  readonly commits: number
  readonly entries: readonly { readonly name: string; readonly type: string; readonly size?: number | null }[]
  readonly readme?: { readonly name: string; readonly text: string }
}

function Code(props: { repo: string; about: About; branch: string }) {
  const tree = createProjection((): Promise<Tree> => treeOf({ repo: props.repo, ref: props.branch, path: at().path }) as Promise<Tree>)
  return (
    <Show when={!tree.empty} fallback={<Empty>Nothing's been pushed yet. Clone it, commit and push.</Empty>}>
      <View style={look.page}>
        <View style={look.bar}>
          <Branch about={props.about} branch={props.branch} />
          <Show when={at().path}>
            <Crumbs repo={props.repo} path={at().path!} folder />
          </Show>
        </View>
        <View style={look.card}>
          <Show when={tree.commit}>
            {(commit) => (
              <Pressable role="button" onPress={() => see(commit())} style={[look.head, look.commitHead]}>
                <Text style={[look.strong, look.oneLine]}>{commit().author}</Text>
                <Text style={[look.footnote, look.oneLine, look.shrinks]}>{commit().subject}</Text>
                <Text style={[look.footnote, look.oneLine]}>
                  {commit().sha.slice(0, 7)} · {since(commit().at)}
                </Text>
              </Pressable>
            )}
          </Show>
          <VirtualizedList
            role="list"
            data={tree.entries}
            estimatedItemSize={ENTRY}
            renderItem={(row) => (
              <View role="listitem" style={[row.index > 0 && look.between]}>
                <Pressable
                  role="button"
                  onPress={() => to(row.item.type === "tree" ? { tab: "code", path: [at().path, row.item.name].filter(Boolean).join("/") } : { tab: "code", path: at().path, file: [at().path, row.item.name].filter(Boolean).join("/") })}
                  style={look.entry}
                >
                  <View style={look.quiet}>{row.item.type === "tree" ? <Folder /> : <Icon name="file" />}</View>
                  <Text style={[look.shrinks, look.oneLine]}>{row.item.name}</Text>
                  <Text style={look.footnote}>{row.item.size != null ? size(row.item.size) : ""}</Text>
                </Pressable>
              </View>
            )}
          />
        </View>
        <Show when={!at().path}>
          <Text style={look.footnote}>
            {plural(tree.commits, "commit")} on {props.branch}
          </Text>
        </Show>
        <Show when={tree.readme}>{(readme) => <Readme readme={readme()} />}</Show>
      </View>
    </Show>
  )
}

/// A README as GitHub shows it: its Markdown drawn from what marked makes of it, so nothing in it runs.
function Readme(props: { readme: { name: string; text: string } }) {
  const markdown = () => /\.(md|markdown)$/i.test(props.readme.name)
  return (
    <View style={look.card}>
      <Text role="heading" aria-level={2} style={[look.head, look.strong, look.readmeHead]}>
        {props.readme.name}
      </Text>
      <Show when={markdown()} fallback={<Plain text={props.readme.text} />}>
        <View style={look.markdown}>
          <Blocks tokens={marked.lexer(props.readme.text)} />
        </View>
      </Show>
    </View>
  )
}

/// Text as it was typed, its lines kept.
const Plain = (props: { text: string }) => <Lines lines={props.text.split("\n").map((text) => ({ text }))} />

// Marked leaves what's typed as it was: `&amp;` is still `&amp;`.
const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" }
const plain = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => entities[entity])

function Blocks(props: { tokens: Token[] }) {
  return <For each={props.tokens}>{(token) => <Block token={token} />}</For>
}

/// One block of Markdown. A host draws a few type styles and no weights or italics, so a heading is title or label,
/// a strong is label, and a link is words like any other.
function Block(props: { token: Token }) {
  const token = props.token
  switch (token.type) {
    case "heading": {
      const { depth, tokens } = token as Tokens.Heading
      return (
        <View style={[look.heading, depth <= 2 && look.majorHeading]}>
          <Text role="heading" aria-level={depth} style={depth <= 2 ? look.title : look.strong}>
            <Inline tokens={tokens} />
          </Text>
        </View>
      )
    }
    case "paragraph":
    case "text":
      return (
        <Text>
          <Inline tokens={(token as Tokens.Paragraph).tokens ?? [token]} />
        </Text>
      )
    case "list": {
      const { ordered, start, items } = token as Tokens.List
      return (
        <View role="list" style={look.items}>
          <For each={items}>
            {(item, index) => (
              <View role="listitem" style={look.item}>
                <Text aria-hidden="true" style={look.bullet}>
                  {item.task ? (item.checked ? "☑" : "☐") : ordered ? `${(Number(start) || 1) + index()}.` : "•"}
                </Text>
                <View style={look.itemBody}>
                  <Blocks tokens={item.tokens} />
                </View>
              </View>
            )}
          </For>
        </View>
      )
    }
    case "code":
      return (
        <View style={look.code}>
          <Plain text={(token as Tokens.Code).text} />
        </View>
      )
    case "blockquote":
      return (
        <View style={look.quote}>
          <Blocks tokens={(token as Tokens.Blockquote).tokens} />
        </View>
      )
    case "hr":
      return <View role="separator" style={look.rule} />
    case "table": {
      const { header, rows } = token as Tokens.Table
      const row = (cells: Tokens.TableCell[], heading: boolean) => (
        <View role="listitem" style={look.tableRow}>
          <For each={cells}>
            {(cell) => (
              <Text style={[look.cell, heading && look.strong]}>
                <Inline tokens={cell.tokens} />
              </Text>
            )}
          </For>
        </View>
      )
      return (
        <View role="list">
          {row(header, true)}
          <For each={rows}>{(cells) => row(cells, false)}</For>
        </View>
      )
    }
    default:
      return null
  }
}

function Inline(props: { tokens: Token[] }) {
  return <For each={props.tokens}>{(token) => <Span token={token} />}</For>
}

function Span(props: { token: Token }) {
  const token = props.token
  switch (token.type) {
    case "text":
    case "escape": {
      const { tokens, text } = token as Tokens.Text
      return tokens ? <Inline tokens={tokens} /> : <>{plain(text)}</>
    }
    case "strong":
    case "link":
      return (
        <Text style={look.strong}>
          <Inline tokens={(token as Tokens.Strong).tokens} />
        </Text>
      )
    case "em":
    case "del":
      return <Inline tokens={(token as Tokens.Em).tokens} />
    case "codespan":
      return <Text style={look.code}> {plain((token as Tokens.Codespan).text)} </Text>
    case "br":
      return <>{"\n"}</>
    case "image":
      return <>{(token as Tokens.Image).text}</>
    default:
      return null
  }
}

/// A file, pushed over the folder it's in, its lines numbered.
function File(props: { repo: string; about: About; branch: string; path: string }) {
  const file = createProjection(() => fetchFile({ repo: props.repo, ref: props.branch, path: props.path }))
  const lines = () => file.text!.replace(/\n$/, "").split("\n")
  return (
    <Screen heading={props.path.split("/").pop()!} back>
      <View style={look.page}>
        <View style={look.bar}>
          <Branch about={props.about} branch={props.branch} />
          <Crumbs repo={props.repo} path={props.path} />
        </View>
        <View style={look.card}>
          <Text style={[look.head, look.footnote]}>
            {file.text != null ? `${plural(lines().length, "line")} · ` : ""}
            {size(file.size)}
          </Text>
          <Show when={file.text != null} fallback={<Empty>{file.binary ? "It isn't text. Clone the repo to open it." : "It's too large to show. Clone the repo to open it."}</Empty>}>
            <Lines lines={lines().map((text, index) => ({ text, number: index + 1 }))} />
          </Show>
        </View>
      </View>
    </Screen>
  )
}

/** How tall a file's row is, in CSS pixels, before one is drawn. */
const ENTRY = 40

/** How tall a line of code is, in CSS pixels, before one is drawn. */
const LINE = 18

// Whitespace is kept as no-break spaces, which a host that collapses it leaves alone.
const kept = (text: string) => text.replace(/^[ \t]+/, (space) => space.replace(/\t/g, "    ").replace(/ /g, "\u00a0")) || "\u00a0"

/// Lines of code, each with its number where it has one, in the device's monospace on one line each: wider than the
/// card, they scroll sideways. A diff's added and removed lines are tinted across the card. Only the lines near the
/// window are drawn, so a diff of 40,000 lines opens as quick as one of 40; the card is as wide as the widest line
/// drawn so far.
function Lines(props: { lines: { text: string; number?: number; added?: boolean; removed?: boolean; muted?: boolean }[] }) {
  const [wide, setWide] = createSignal(0)
  return (
    <ScrollView style={look.scroll}>
      <View style={look.lines}>
        <VirtualizedList
          style={look.across(wide())}
          data={props.lines}
          estimatedItemSize={LINE}
          renderItem={(row) => (
            <View style={[look.line, row.item.added && look.added, row.item.removed && look.removed]}>
              <View style={look.content} onLayout={(event) => setWide((now) => Math.max(now, event.currentTarget.getBoundingClientRect().width))}>
                <Show when={row.item.number}>
                  <Text style={[look.footnote, look.number]}>{row.item.number}</Text>
                </Show>
                <Text style={[look.footnote, look.lineText, row.item.muted && look.quiet]}>{kept(row.item.text)}</Text>
              </View>
            </View>
          )}
        />
      </View>
    </ScrollView>
  )
}

function History(props: { repo: string; branch: string }) {
  const [pages, setPages] = createSignal(1)
  const log = createProjection(() => Promise.all(Array.from({ length: pages() }, (_, page) => fetchLog({ repo: props.repo, ref: props.branch, page }))).then((pages) => ({ pages })))
  const commits = () => log.pages.flatMap((page) => page.commits)
  return (
    <Show when={commits().length} fallback={<Empty>No commits yet.</Empty>}>
      <List each={commits()}>{(commit) => <Row heading={commit().subject} text={`${commit().author} · ${since(commit().at)} · ${commit().sha.slice(0, 7)}`} onPress={() => see(commit())} />}</List>
      <Show when={log.pages.at(-1)!.more}>
        <Button variant="outline" onPress={() => setPages(pages() + 1)}>
          Older
        </Button>
      </Show>
    </Show>
  )
}

/// A commit pushed over the repo: who made it and when at once, from its row, and what it changed as it comes, with each
/// line of the diff coloured as added or removed.
function CommitScreen(props: { repo: string; commit: Commit }) {
  return (
    <Screen heading={`Commit ${props.commit.sha.slice(0, 7)}`} back>
      <View style={look.page}>
        <View style={look.card}>
          <Text role="heading" aria-level={2} style={[look.strong, look.message]}>
            {props.commit.subject}
          </Text>
          <Text style={[look.head, look.footnote, look.foot]}>
            {props.commit.author} committed {since(props.commit.at)} · {props.commit.sha.slice(0, 7)}
          </Text>
        </View>
        <Loading fallback={<Spinner delay />}>
          <Changes repo={props.repo} sha={props.commit.sha} />
        </Loading>
      </View>
    </Screen>
  )
}

/// How many files' patches a commit's page asks for at once: the first enough to fill a screen, then the rest a wave
/// at a time, since a call costs some whatever is in it.
const FIRST_PATCHES = 16
const MORE_PATCHES = 128

/// What a commit says beyond its first line, and what it changed: the files it changed at once, and their diffs a few
/// files at a time as they come, each line coloured as added or removed.
function Changes(props: { repo: string; sha: string }) {
  const commit = createProjection(() => fetchCommit({ repo: props.repo, sha: props.sha }))
  const more = () => commit.message.split("\n").slice(1).join("\n").trim()
  return (
    <>
      <Show when={more()}>
        {(more) => (
          <View style={look.card}>
            <Plain text={more()} />
          </View>
        )}
      </Show>
      <Show when={commit.files}>{(files) => <Touched repo={props.repo} files={files()} />}</Show>
    </>
  )
}

/// The files a commit changed, as `commit` lists them, each with what its patch added and removed once it has come, and
/// their patches under it: in the commit's order, a first few at once and then more, so the page fills in as they come.
function Touched(props: { repo: string; files: readonly Changed[] }) {
  const [patches, setPatches] = createSignal<readonly Patch[]>([])
  createEffect(
    () => props.files,
    (files) => {
      let live = true
      setPatches([])
      void (async () => {
        let from = 0
        let size = FIRST_PATCHES
        while (from < files.length) {
          try {
            const { patches: page } = await fetchPatches({ repo: props.repo, files: files.slice(from, from + size) })
            if (!live) return
            setPatches((now) => [...now, ...page])
          } catch (error) {
            if (live) toast(error as Error)
            return
          }
          from += size
          size = MORE_PATCHES
        }
      })()
      return () => (live = false)
    },
  )
  const line = (text: string) => {
    if (/^(\+\+\+|---|diff |index )/.test(text) || text.startsWith("@@")) return { text, muted: true }
    return { text, added: text[0] === "+", removed: text[0] === "-" }
  }
  const lines = createMemo(() => patches().flatMap((one) => one.patch.replace(/\n$/, "").split("\n").map(line)))
  /// Each file's patch, by its path, once it has come.
  const counted = createMemo(() => new Map(patches().map((one) => [one.path, one])))
  return (
    <>
      <View style={look.card}>
        <Text role="heading" aria-level={2} style={[look.head, look.footnote, look.strong]}>
          {plural(props.files.length, "file")} changed
        </Text>
        <List each={props.files} keyed={(file) => file.path}>
          {(file) => <Row heading={<Text style={[look.oneLine, look.path]}>{file().path}</Text>} text={file().status === "changed" ? undefined : file().status} meta={counts(counted().get(file().path))} />}
        </List>
      </View>
      <Show when={props.files.length}>
        <View style={look.card}>
          <Show when={patches().length} fallback={<View style={look.waiting}><Spinner delay /></View>}>
            <Lines lines={lines()} />
          </Show>
        </View>
      </Show>
    </>
  )
}

/// What a file's patch added and removed, as GitHub says it under a file's name: nothing until its patch has come.
const counts = (patch?: Patch) => (patch === undefined ? undefined : patch.binary ? "Binary" : `+${patch.ins} −${patch.del}`)

function PullRequests(props: { repo: string; pushes: boolean }) {
  const pullRequests = createProjection(() => fetchPullRequests({ repo: props.repo }) as Promise<{ pull_requests: PullRequest[] }>)
  const open = () => pullRequests.pull_requests.filter((one) => one.state === "open")
  const closed = () => pullRequests.pull_requests.filter((one) => one.state !== "open")
  const merge = async (one: PullRequest) => {
    if (!(await confirm({ heading: `Merge ${one.title}?`, text: `${plural(one.commits.length, "commit")} into ${one.into}.`, action: "Merge" }))) return
    if (await does(() => mergePullRequest({ repo: props.repo, pull_request: one.name }))) (toast(`Merged into ${one.into}.`), refresh(pullRequests))
  }
  const close = async (one: PullRequest) => (await confirm({ heading: `Close ${one.title}?`, text: "It stays listed as closed.", action: "Close" })) && (await does(() => closePullRequest({ repo: props.repo, pull_request: one.name }))) && refresh(pullRequests)
  const line = (one: PullRequest) => `${short(one.by)} · into ${one.into} · ${plural(one.commits.length, "commit")} · ${since(one.at)}`
  return (
    <Show when={pullRequests.pull_requests.length} fallback={<Empty>No pull requests.</Empty>}>
      <Show when={open().length}>
        <Section heading="Open">
          <List each={open()}>
            {(one) => (
              <Row
                heading={one().title}
                text={line(one())}
                action={
                  props.pushes ? (
                    <View style={look.actions}>
                      <Button variant="secondary" onPress={() => merge(one())}>
                        Merge
                      </Button>
                      <Button variant="ghost" onPress={() => close(one())}>
                        Close
                      </Button>
                    </View>
                  ) : undefined
                }
              />
            )}
          </List>
        </Section>
      </Show>
      <Show when={closed().length}>
        <Section heading="Closed">
          <List each={closed()}>{(one) => <Row heading={one().title} text={`${one().state === "merged" ? "Merged" : "Closed"} · ${line(one())}`} />}</List>
        </Section>
      </Show>
    </Show>
  )
}

/// The list, and beside it the repo open, if any: what each route draws.
export function Shell(props: { open?: { owner: string; name: string } }) {
  setShown(props.open)
  return (
    <Errored heading="Can't show your repos" screen={{ heading: "Git Repos" }}>
      <Loading fallback={<Spinner delay />}>
        <Split
          open={!!open()}
          onClose={() => setOpen()}
          pick="Pick a repo to see its code."
          detail={
            <Show when={open()}>
              {(repo) => (
                <Errored heading="Can't show this repo">
                  <Loading fallback={<Screen back><Spinner delay /></Screen>}>
                    <Repo repo={repo()} />
                  </Loading>
                </Errored>
              )}
            </Show>
          }
        >
          <GitRepos />
        </Split>
        <NewRepo />
        <MoveRepo />
      </Loading>
    </Errored>
  )
}
