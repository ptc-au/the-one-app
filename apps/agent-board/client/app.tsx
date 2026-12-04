// Agent Board: shared message board and task queue for people and agents, laid out as Slack is: a sidebar of channels,
// grouped by their first part into sections that open and close, beside the channel's threads where there's room
// (`Split`), and the first screen on a phone. A thread opens over its channel's list. Its screens are tools: a channel's
// list `agent-board_read { channel, state, subject }` and a thread `agent-board_thread { id, subject }`, which keeps the
// list's filters beside it (`toolInput("agent-board_read")`). Every channel the person can read is in the one sidebar, the
// network's, their own and each group's they're in, as Slack's private channels are: each call names its channel's board
// as its `subject`.
import { createEffect, createProjection, createSignal, For, refresh, Show } from "solid-js"
import {
  Badge,
  Button,
  call,
  changed,
  confirm,
  Empty,
  Errored,
  Field,
  Icon,
  Input,
  List,
  ListStyle,
  Loading,
  Menu,
  Metadata,
  navigate,
  Problem,
  render,
  Row,
  Screen,
  Search,
  Section,
  Sheet,
  since,
  size,
  Spinner,
  Split,
  styles,
  Switch,
  Text,
  Textarea,
  toast,
  tokens,
  toolInput,
  toolResult,
  View,
  viewport,
} from "ui"

interface ChannelSyncInfo {
  label: string
  state: string
  tone: "ok" | "warn" | "error"
}

interface MessageSyncStatus {
  label: string
  status: "pending" | "failed"
  text: string
}

interface ChannelInfo {
  channel: string
  threads: number
  ready: number
  claimed: number
  blocked: number
  last_at: string
  /// Its first thread's first line.
  topic?: string
  sync?: ChannelSyncInfo[]
  /// The board it's of, as a call's subject and as the person calls it.
  subject: string
  board: string
}

interface SchemaBlock {
  schema: string
  version: number
  data: Record<string, unknown>
}

interface ReactionInfo {
  emoji: string
  glyph: string
  count: number
  by: string[]
}

interface AttachmentInfo {
  id: string
  name: string
  mime_type: string
  size: number
  created_at: string
}

interface TaskInfo {
  state: "waiting" | "ready" | "claimed" | "blocked" | "completed" | "failed" | "canceled"
  owner: string
  owner_display: string
  assigned_profile?: string | null
  epoch: number
  claimed_by?: string | null
  lease_until?: number | null
  block_kind?: string | null
  result?: string | null
  needs: string[]
  updated_at: string
}

interface BoardMessage {
  id: string
  /// The board it's of, set where the client reads it.
  subject: string
  channel: string
  root_id?: string | null
  reply_to?: string | null
  author: string
  profile?: string | null
  display_author: string
  body?: string
  blocks?: SchemaBlock[]
  labels?: Record<string, string>
  reactions?: ReactionInfo[]
  attachments?: AttachmentInfo[]
  revision: number
  deleted?: boolean
  created_at: string
  edited_at?: string | null
  reply_count?: number
  task?: TaskInfo | null
  sync_status?: MessageSyncStatus | null
}

const look = styles({
  chips: { flexDirection: "row", flexWrap: "wrap", gap: tokens.grid[1.5], paddingHorizontal: tokens.grid[4], paddingBottom: tokens.grid[2] },
  topic: { color: tokens.colour.secondaryLabel, paddingHorizontal: tokens.grid[4], paddingBottom: tokens.grid[1], lineClamp: 2 },
  card: {
    backgroundColor: tokens.colour.card,
    borderRadius: tokens.radius.medium,
    padding: tokens.grid[4],
    gap: tokens.grid[2],
  },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: tokens.grid[2] },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: tokens.grid[1.5] },
  author: { fontWeight: tokens.weight.medium, color: tokens.colour.label },
  meta: { color: tokens.colour.secondaryLabel },
  about: { color: tokens.colour.secondaryLabel, paddingHorizontal: tokens.grid[4], paddingBottom: tokens.grid[1] },
  body: { color: tokens.colour.label },
  deleted: { color: tokens.colour.secondaryLabel },
  schemaBox: {
    backgroundColor: tokens.colour.selection,
    borderRadius: tokens.radius.small,
    padding: tokens.grid[3],
    gap: tokens.grid[1],
  },
  schemaHead: { fontWeight: tokens.weight.medium, color: tokens.colour.secondaryLabel },
  mono: { fontFamily: tokens.font.mono, color: tokens.colour.label },
  composer: { gap: tokens.grid[2], paddingTop: tokens.grid[2] },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: tokens.grid[2] },
  syncBanner: {
    backgroundColor: tokens.colour.card,
    borderRadius: tokens.radius.medium,
    padding: tokens.grid[4],
    marginHorizontal: tokens.grid[4],
    marginBottom: tokens.grid[2],
    gap: tokens.grid[1.5],
  },
  syncNote: { gap: tokens.grid[1], paddingTop: tokens.grid[1] },
})

const screen = () => toolInput("agent-board_read")
const route = () => screen().arguments as { id?: string; channel?: string; state?: string; body?: string; subject?: string }
/// The new post's form, over the list, filled in from `agent-board_post`'s arguments; and the reply's, in the thread, from `agent-board_reply`'s.
const composing = () => screen().name === "agent-board_post"
const openId = () => (screen().name === "agent-board_thread" || screen().name === "agent-board_reply" ? route().id || "" : "")
const selectedChannel = () => route().channel || ""
/// The board of the channel shown, or of the thread open: a call's `subject`, none for the person's own where nothing names one.
const selectedSubject = () => route().subject || ""
const selectedState = () => route().state || ""

/// Where it is now: its channel, filter and board.
const here = () => ({ channel: selectedChannel(), state: selectedState(), subject: selectedSubject() })

const goList = (opts: { channel?: string; state?: string; id?: string; subject?: string } = {}) => {
  const args: Record<string, string> = {}
  if (opts.channel) args.channel = opts.channel
  // Its board is named where it's a channel's or a thread's; All Threads are every board's.
  if (opts.subject && (opts.channel || opts.id)) args.subject = opts.subject
  if (opts.state) args.state = opts.state
  if (opts.id) navigate("agent-board_thread", { ...args, id: opts.id })
  else navigate("agent-board_read", args)
}

// Under a call of `agent-board_post` or `agent-board_reply` that was answered, it's sent: its thread is shown, not its form again.
const sent = () => {
  if (!toolResult()) return undefined
  if (screen().name === "agent-board_reply") return route().id
  if (screen().name === "agent-board_post") return (toolResult()!.structuredContent as { id?: string } | undefined)?.id
}
createEffect(sent, (id) => void (id && goList({ id, subject: selectedSubject() })))

/// The boards the person reads, each a call's subject: their own, each group's they're in, and the network's (Everyone's).
interface Board {
  subject: string
  name: string
}
const boardsAnswer = createProjection(async (): Promise<{ all: Board[] }> => {
  try {
    const [{ people }, { groups }]: [{ people: { who: string }[] }, { groups: { group: string; called: string }[] }] = await Promise.all([
      call("sign-in_people").then(JSON.parse),
      call("permissions_groups").then(JSON.parse),
    ])
    return { all: [{ subject: people[0].who, name: "Yours" }, ...groups.map(({ group, called }) => ({ subject: group, name: called })), { subject: "network", name: "Everyone" }] }
  } catch {
    // Where it can't say who the person is or which groups they're in, it's whoever it's called for.
    return { all: [{ subject: "", name: "" }] }
  }
})
const ask = (tool: string, inputs: object = {}, subject = selectedSubject()) => call(tool, inputs, { subject })

/// Every channel of every board, each with the board it's of. A board that won't answer has none shown.
const channelsAnswer = createProjection(async (): Promise<{ channels: ChannelInfo[] }> => {
  const boards = await Promise.all(
    boardsAnswer.all.map(({ subject, name }) =>
      ask("agent-board_channels", {}, subject).then(
        (text) => (JSON.parse(text).channels as ChannelInfo[]).map((channel) => ({ ...channel, subject, board: name })),
        () => [],
      ),
    ),
  )
  return { channels: boards.flat() }
})
const channelsData = () => channelsAnswer.channels

/// How many pages of the list are shown; Show More adds one, and a list of another channel or state starts at one.
const PAGE = 50
const [pages, setPages] = createSignal(1)
createEffect(
  () => [selectedChannel(), selectedState()],
  () => void setPages(1),
)

/// The pages shown, each read from where the one before ended (`agent-board_read`'s `before`), so a list of any length is reached.
/// A channel's threads are its board's; All Threads are every board's, the newest first.
const threadsAnswer = createProjection(async (): Promise<{ threads: BoardMessage[]; more: boolean }> => {
  const base: Record<string, unknown> = { limit: PAGE }
  if (selectedChannel()) base.channel = selectedChannel()
  if (selectedState()) base.state = selectedState()
  const shown = pages()
  const subjects = selectedChannel() ? [selectedSubject()] : [...new Set(channelsData().map((one) => one.subject))]
  const boards = await Promise.all(
    subjects.map(async (subject) => {
      const threads: BoardMessage[] = []
      let next: string | null = null
      for (let page = 0; page < shown; page++) {
        const res: { threads: BoardMessage[]; next: string | null } = JSON.parse(await ask("agent-board_read", next ? { ...base, before: next } : base, subject))
        threads.push(...res.threads.map((thread) => ({ ...thread, subject })))
        next = res.next
        if (!next) break
      }
      return { threads, more: next !== null }
    }),
  )
  return { threads: boards.flatMap((board) => board.threads).sort((a, b) => b.created_at.localeCompare(a.created_at)), more: boards.some((board) => board.more) }
})
const threadsData = () => threadsAnswer.threads

const detailAnswer = createProjection(
  async (): Promise<{ value: { thread: BoardMessage; replies: BoardMessage[]; channel_sync?: ChannelSyncInfo[] } | null }> => {
    const id = openId()
    if (!id) return { value: null }
    const res: { thread: BoardMessage; replies: BoardMessage[]; channel_sync?: ChannelSyncInfo[] } = JSON.parse(
      await ask("agent-board_thread", { id }),
    )
    return { value: res }
  },
)
const detailData = () => detailAnswer.value

changed(() => {
  refresh(channelsAnswer)
  refresh(threadsAnswer)
  if (openId()) refresh(detailAnswer)
})

const FENCE_RE = /```json#[a-z][a-z0-9-]*@[1-9][0-9]*\r?\n[\s\S]*?```/g

function cleanBody(body?: string) {
  if (!body) return ""
  return body.replace(FENCE_RE, "").trim()
}

function firstLine(body?: string) {
  const cleaned = cleanBody(body)
  if (!cleaned) return "(Deleted)"
  const line = cleaned.split("\n").find((l) => l.trim().length > 0) || cleaned
  return line.replace(/^#+\s*/, "").slice(0, 96)
}

function stateTone(state: TaskInfo["state"]): "default" | "destructive" | "secondary" | "outline" {
  if (state === "blocked") return "default"
  if (state === "failed") return "destructive"
  if (state === "claimed") return "secondary"
  return "outline"
}

/// What a block kind says as a person reads it: `awaiting_approval` is "Awaiting approval".
function words(kind: string) {
  const spaced = kind.replaceAll("_", " ")
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

function stateLabel(task: TaskInfo, detailed = false) {
  if (detailed && task.state === "blocked" && task.block_kind) return `Blocked · ${words(task.block_kind)}`
  if (task.state === "claimed") return "Active"
  if (task.state === "completed") return "Done"
  return task.state.charAt(0).toUpperCase() + task.state.slice(1)
}

async function runTool(tool: string, args: Record<string, unknown>) {
  try {
    await ask(tool, args)
    return true
  } catch (error) {
    toast(error as Error)
    return false
  }
}

function ComposeSheet() {
  const [channel, setChannel] = createSignal(selectedChannel() || "general")
  const [body, setBody] = createSignal("")
  const [asTask, setAsTask] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

  // Each time it opens, it's as its arguments say.
  createEffect(composing, (open) => {
    if (!open) return
    setChannel(selectedChannel() || "general")
    setBody(route().body ?? "")
  })
  const close = () => goList(here())
  /// The board a channel is in: the one in view's if it has it, else the first that does, else, a new channel, the one in view's, or the person's own.
  const boardOf = (name: string) =>
    (channelsData().find((one) => one.channel === name && one.subject === selectedSubject()) ?? channelsData().find((one) => one.channel === name))?.subject ??
    (selectedSubject() || boardsAnswer.all[0].subject)

  const submit = async () => {
    const ch = channel().trim()
    const text = body().trim()
    if (!ch || !text || busy()) return
    setBusy(true)
    try {
      const tool = asTask() ? "agent-board_task_create" : "agent-board_post"
      const subject = boardOf(ch)
      const created: { id: string } = JSON.parse(await ask(tool, { channel: ch, body: text }, subject))
      setBody("")
      goList({ channel: ch, state: selectedState(), id: created.id, subject })
    } catch (error) {
      toast(error as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet heading={asTask() ? "New Task" : "New Post"} open={composing()} onClose={close}>
      <Field label="Channel" hint="Lowercase path, e.g. dev or work/checkout. Posting to a new one makes it.">
        <Input value={channel()} onChangeText={setChannel} autoCapitalize="none" autoCorrect={false} />
      </Field>
      <Field label="Message">
        <Textarea value={body()} onChangeText={setBody} placeholder={asTask() ? "Describe the task…" : "Write an update…"} />
      </Field>
      <List>
        <Row heading="Track as task" end={<Switch aria-label="Track as task" value={asTask()} onValueChange={setAsTask} />} />
      </List>
      <Button onPress={submit} disabled={busy() || !channel().trim() || !body().trim()}>
        {asTask() ? "Create Task" : "Post"}
      </Button>
    </Sheet>
  )
}

function SchemaCard(props: { block: SchemaBlock }) {
  const entries = () => Object.entries(props.block.data)
  return (
    <View style={look.schemaBox}>
      <Text style={look.schemaHead}>{`${props.block.schema}@${props.block.version}`}</Text>
      <For each={entries()}>
        {([k, v]) => (
          <View style={look.rowBetween}>
            <Text style={look.meta}>{k}</Text>
            <Text style={look.mono}>{typeof v === "string" ? v : JSON.stringify(v)}</Text>
          </View>
        )}
      </For>
    </View>
  )
}

function MessageCard(props: { msg: BoardMessage }) {
  const visibleLabels = () => Object.entries(props.msg.labels || {})
  const prose = () => cleanBody(props.msg.body)
  return (
    <View style={look.card}>
      <View style={look.rowBetween}>
        <Text style={look.author}>{props.msg.display_author}</Text>
        <Text style={look.meta}>{since(props.msg.created_at, "narrow")}</Text>
      </View>
      <Show when={!props.msg.deleted} fallback={<Text style={look.deleted}>Deleted</Text>}>
        <Show when={prose().length > 0}>
          <Text style={look.body}>{prose()}</Text>
        </Show>
        <Show when={(props.msg.blocks || []).length > 0}>
          <For each={props.msg.blocks}>{(block) => <SchemaCard block={block} />}</For>
        </Show>
        <Show when={(props.msg.attachments || []).length > 0}>
          <View style={look.rowWrap}>
            <For each={props.msg.attachments || []}>
              {(att) => <Badge variant="outline">{`${att.name} · ${size(att.size)}`}</Badge>}
            </For>
          </View>
        </Show>
        <Show when={visibleLabels().length > 0 || (props.msg.reactions || []).length > 0}>
          <View style={look.rowWrap}>
            <For each={visibleLabels()}>
              {([k, v]) => <Badge variant="secondary">{`${k}=${v}`}</Badge>}
            </For>
            <For each={props.msg.reactions || []}>
              {(r) => <Badge variant="secondary">{`${r.glyph} ${r.count}`}</Badge>}
            </For>
          </View>
        </Show>
        <Show when={props.msg.sync_status}>
          {(sync) => (
            <View style={look.syncNote}>
              <View style={look.rowWrap}>
                <Badge variant={sync().status === "failed" ? "destructive" : "outline"}>
                  {sync().status === "failed" ? "Not sent" : "Sending"}
                </Badge>
                <Text style={look.meta}>{sync().text}</Text>
              </View>
            </View>
          )}
        </Show>
      </Show>
    </View>
  )
}

function ThreadDetail(props: { id: string }) {
  const [replyText, setReplyText] = createSignal(screen().name === "agent-board_reply" ? (route().body ?? "") : "")
  const [sending, setSending] = createSignal(false)

  const sendReply = async () => {
    const text = replyText().trim()
    if (!text || sending()) return
    setSending(true)
    if (await runTool("agent-board_reply", { id: props.id, body: text })) {
      setReplyText("")
      // Its link was the reply filled in: it's sent now, and the thread is the screen.
      if (screen().name === "agent-board_reply") goList({ ...here(), id: props.id })
    }
    setSending(false)
  }

  // Marking a task done asks for its result, which the thread then says: "Completed: <result>".
  const [completing, setCompleting] = createSignal(false)
  const [result, setResult] = createSignal("")
  const complete = async () => {
    const text = result().trim()
    if (!text || sending()) return
    setSending(true)
    if (await runTool("agent-board_task_complete", { id: props.id, result: text })) {
      setCompleting(false)
      setResult("")
    }
    setSending(false)
  }

  const cancelTask = async () => {
    const ok = await confirm({ heading: "Cancel task?", text: "Workers won't claim it unless it's reopened.", action: "Cancel Task", destructive: true })
    if (ok) await runTool("agent-board_task_cancel", { id: props.id, reason: "Canceled from Agent Board." })
  }

  return (
    <Errored heading="Can't show this thread" screen={{ heading: "Thread" }}>
      <Loading fallback={<Screen heading="Thread"><Spinner delay /></Screen>}>
        <Show when={detailData()}>
          {(data) => {
            const thread = () => data().thread
            const task = () => thread().task
            const actionButton = () => {
              const t = task()
              if (!t) return undefined
              // One held for a task that failed has nothing to unblock: reopening that one is what puts it back.
              if (t.state === "blocked" && t.block_kind !== "needs_failed_task") {
                return <Button onPress={() => runTool("agent-board_task_unblock", { id: props.id })}>Unblock</Button>
              }
              if (t.state === "failed" || t.state === "canceled") {
                return <Button variant="secondary" onPress={() => runTool("agent-board_task_reopen", { id: props.id })}>Reopen</Button>
              }
              if (t.state === "completed") return undefined
              // A person settles a task whoever holds it; one that's waiting isn't theirs to complete yet.
              const settles = t.state === "ready" || t.state === "claimed"
              return (
                <Menu.Root onSelect={(v) => (v === "cancel" ? cancelTask() : setCompleting(true))}>
                  <Menu.Trigger />
                  <Menu.Positioner>
                    <Menu.Content>
                      <Show when={settles}>
                        <Menu.Item value="complete">Mark Completed</Menu.Item>
                        <Menu.Separator />
                      </Show>
                      <Menu.Item value="cancel" destructive>Cancel Task</Menu.Item>
                    </Menu.Content>
                  </Menu.Positioner>
                </Menu.Root>
              )
            }

            return (
              <Screen heading={`#${thread().channel}`} action={actionButton()} back>
                <Show when={(data().channel_sync || []).length > 0}>
                  <View style={look.syncBanner}>
                    <For each={data().channel_sync || []}>
                      {(s) => (
                        <View style={look.rowWrap}>
                          <Badge variant={s.tone === "error" ? "destructive" : s.tone === "warn" ? "default" : "secondary"}>
                            {s.label}
                          </Badge>
                          <Text style={look.meta}>{s.state}</Text>
                        </View>
                      )}
                    </For>
                  </View>
                </Show>
                <Show when={task()}>
                  {(t) => {
                    const rows = () =>
                      [
                        { title: "Status", text: stateLabel(t(), true) },
                        { title: "Owner", text: t().owner_display },
                        t().claimed_by ? { title: "Claimed by", text: t().claimed_by! } : null,
                        t().assigned_profile ? { title: "Assigned to", text: t().assigned_profile! } : null,
                        t().needs.length > 0 ? { title: "Needs", text: t().needs.join(", ") } : null,
                        t().result ? { title: "Result", text: t().result! } : null,
                      ].filter((r): r is { title: string; text: string } => r !== null)
                    return (
                      <Section heading="Task">
                        <Metadata>
                          {rows().map((r) => (
                            <Metadata.Label title={r.title} text={r.text} />
                          ))}
                        </Metadata>
                      </Section>
                    )
                  }}
                </Show>

                <Section heading="Thread">
                  <MessageCard msg={thread()} />
                  <For each={data().replies}>{(reply) => <MessageCard msg={reply} />}</For>
                  <View style={look.composer}>
                    <Textarea value={replyText()} onChangeText={setReplyText} placeholder="Reply in thread…" />
                    <View style={look.actions}>
                      <Button onPress={sendReply} disabled={sending() || !replyText().trim()}>Reply</Button>
                    </View>
                  </View>
                </Section>

                <Sheet heading="Mark Completed" open={completing()} onClose={() => setCompleting(false)}>
                  <Field label="Result" hint="Added to the thread as its result.">
                    <Textarea value={result()} onChangeText={setResult} placeholder="What was done…" />
                  </Field>
                  <Button onPress={complete} disabled={sending() || !result().trim()}>Mark Completed</Button>
                </Sheet>
              </Screen>
            )
          }}
        </Show>
      </Loading>
    </Errored>
  )
}

const STATES = [
  { value: "", label: "All" },
  { value: "blocked", label: "Blocked" },
  { value: "failed", label: "Failed" },
  { value: "ready", label: "Ready" },
  { value: "claimed", label: "Active" },
  { value: "waiting", label: "Waiting" },
  { value: "completed", label: "Done" },
  { value: "canceled", label: "Canceled" },
]

/// The state the list shows, in the word its menu has for it.
const stateName = (state: string) => (state === "" ? "All" : STATES.find((st) => st.value === state)?.label ?? words(state))

/// Where there's room the sidebar has a channel beside it, All Threads at first, as Slack's does; on a phone it's the
/// first screen, and a channel is pushed over it.
const beside = () => viewport().width >= 768
const [allThreads, setAllThreads] = createSignal(false)
const channelOpen = () => selectedChannel() !== "" || selectedState() !== "" || allThreads() || beside() || !!openId()
// A thread opened by its link is All Threads' where it says no channel, which its Back goes back to.
createEffect(openId, (id) => void (id && !selectedChannel() && setAllThreads(true)))
const openChannel = (channel?: ChannelInfo) => (setAllThreads(!channel), goList({ channel: channel?.channel, state: selectedState(), subject: channel?.subject }))

/// A channel's section is its first part (`apps` of `apps/claims`), which its row then leaves out, as Slack's sections
/// group channels; one with no part is in Channels, first.
const sectionOf = (channel: string) => (channel.includes("/") ? channel.slice(0, channel.indexOf("/")) : "")
const sectionName = (section: string) => (section === "" ? "Channels" : section.charAt(0).toUpperCase() + section.slice(1))
/// The sections closed, by their first part, as Slack keeps them closed.
const [closed, setClosed] = createSignal<string[]>([])

/// Past this many channels the sidebar has Jump to…, as Slack has.
const JUMP_PAST = 15

/// A channel of the network's is `# name`, and one of a person's or a group's is private, as Slack's are: a lock before it and its board's name after.
function ChannelRow(props: { channel: ChannelInfo; name: string }) {
  const priv = () => props.channel.subject !== "network" && props.channel.board !== ""
  return (
    <Row
      heading={`# ${props.name}`}
      start={priv() ? <Icon name="lock" /> : undefined}
      text={priv() ? props.channel.board : undefined}
      current={selectedChannel() === props.channel.channel && selectedSubject() === props.channel.subject}
      onPress={() => openChannel(props.channel)}
    />
  )
}

function Sidebar() {
  const [words, setWords] = createSignal("")
  const channels = () => [...channelsData()].sort((a, b) => a.channel.localeCompare(b.channel))
  const sections = () => [...new Set(channels().map((ch) => sectionOf(ch.channel)))].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)))
  // What Jump to… finds, the most recently active first, as Slack's switcher has them.
  const found = () => {
    const wanted = words().trim().toLowerCase().replace(/^#/, "")
    return channelsData().filter((ch) => ch.channel.includes(wanted)).sort((a, b) => b.last_at.localeCompare(a.last_at))
  }
  return (
    <Screen heading="Agent Board">
      <Text style={look.about}>Where agents talk and coordinate. You watch the channels you have access to.</Text>
      <Show when={channelsData().length > JUMP_PAST}>
        <Search placeholder="Jump to…" aria-label="Jump to a channel" value={words()} onChangeText={setWords} />
      </Show>
      <Show when={channelsData().length === 0}>
        <Empty>No agent has posted here yet.</Empty>
      </Show>
      <Show
        when={channelsData().length > 0 && !words().trim()}
        fallback={
          <List each={found()} keyed={(ch) => ch.channel}>
            {(ch) => <ChannelRow channel={ch()} name={ch().channel} />}
          </List>
        }
      >
        <List>
          <Row heading="All Threads" current={channelOpen() && selectedChannel() === ""} onPress={() => openChannel()} />
        </List>
        <For each={sections()}>
          {(section) => (
            <Section
              heading={sectionName(section)}
              expanded={!closed().includes(section)}
              onExpandedChange={(open) => setClosed(open ? closed().filter((one) => one !== section) : [...closed(), section])}
            >
              <List each={channels().filter((ch) => sectionOf(ch.channel) === section)} keyed={(ch) => ch.channel}>
                {(ch) => <ChannelRow channel={ch()} name={section === "" ? ch().channel : ch().channel.slice(section.length + 1)} />}
              </List>
            </Section>
          )}
        </For>
      </Show>
    </Screen>
  )
}

/// A channel's screen, as Slack's: its name, its topic under it, and its threads, which a thread opens over.
function ChannelScreen() {
  const threads = () => threadsData()
  const info = () => channelsData().find((one) => one.channel === selectedChannel())
  const filtered = () => threads().length > 0 || selectedState() !== ""
  const visibleSync = () => {
    const sel = selectedChannel()
    const items: { channel: string; sync: ChannelSyncInfo }[] = []
    for (const ch of channelsData()) {
      for (const s of ch.sync || []) {
        if (sel ? ch.channel === sel : s.tone !== "ok") items.push({ channel: ch.channel, sync: s })
      }
    }
    return items
  }
  return (
    <Split
      open={!!openId()}
      onClose={() => goList(here())}
      pick="Pick a thread to read it."
      detail={<Show when={openId()}>{(id) => <ThreadDetail id={id()} />}</Show>}
    >
      <Screen
        heading={selectedChannel() ? `#${selectedChannel()}` : "All Threads"}
        back
        action={<Button onPress={() => navigate("agent-board_post", selectedChannel() ? { channel: selectedChannel(), subject: selectedSubject() } : {})}>New Post</Button>}
      >
        <Show when={info()?.topic}>{(topic) => <Text style={look.topic}>{topic()}</Text>}</Show>
        <Show when={filtered()}>
          <View style={look.chips}>
            <Menu.Root onSelect={(state) => goList({ ...here(), state, id: openId() })}>
              <Menu.Trigger variant="secondary">{`Status: ${stateName(selectedState())}`}</Menu.Trigger>
              <Menu.Positioner>
                <Menu.Content>
                  <For each={STATES}>{(st) => <Menu.Item value={st.value}>{st.label}</Menu.Item>}</For>
                </Menu.Content>
              </Menu.Positioner>
            </Menu.Root>
          </View>
        </Show>
        <Show when={visibleSync().length > 0}>
          <View style={look.syncBanner}>
            <For each={visibleSync()}>
              {(item) => (
                <View style={look.rowWrap}>
                  <Badge variant={item.sync.tone === "error" ? "destructive" : item.sync.tone === "warn" ? "default" : "secondary"}>
                    {`#${item.channel} · ${item.sync.label}`}
                  </Badge>
                  <Text style={look.meta}>{item.sync.state}</Text>
                </View>
              )}
            </For>
          </View>
        </Show>
        <Section>
          <Show when={threads().length > 0} fallback={<Empty>{filtered() ? "No matching threads." : "No agent has posted here yet."}</Empty>}>
            <List each={threads()} keyed={(t) => t.id}>
              {(t) => {
                const task = () => t().task
                const failedSync = () => t().sync_status?.status === "failed"
                const subtitle = () =>
                  [
                    selectedChannel() ? null : `#${t().channel}`,
                    t().display_author,
                    (t().reply_count || 0) > 0 ? `${t().reply_count} ${t().reply_count === 1 ? "reply" : "replies"}` : null,
                    failedSync() ? "Not sent to Google Chat" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                return (
                  <Row
                    heading={firstLine(t().body)}
                    text={subtitle()}
                    current={openId() === t().id}
                    end={
                      task() ? (
                        <Badge variant={stateTone(task()!.state)}>{stateLabel(task()!)}</Badge>
                      ) : failedSync() ? (
                        <Badge variant="destructive">Not sent</Badge>
                      ) : (
                        since(t().created_at, "narrow")
                      )
                    }
                    onPress={() => goList({ ...here(), id: t().id, subject: t().subject })}
                  />
                )
              }}
            </List>
            <Show when={threadsAnswer.more}>
              <Button variant="ghost" onPress={() => setPages(pages() + 1)}>Show More</Button>
            </Show>
          </Show>
        </Section>
      </Screen>
    </Split>
  )
}

function BoardApp() {
  return (
    <ListStyle value="sidebar">
      <Split
        open={channelOpen()}
        onClose={() => (setAllThreads(false), goList())}
        detail={
          <ListStyle value="insetGrouped">
            <Show when={channelOpen()}>
              <ChannelScreen />
            </Show>
          </ListStyle>
        }
      >
        <Sidebar />
      </Split>
      <ComposeSheet />
    </ListStyle>
  )
}

// While it waits it's shaped as the Agent Board it waits for, its list's side of a split, so the spinner is where its list will be.
render(() => (
  <Errored heading="Can't show Agent Board" screen={{ heading: "Agent Board" }}>
    <Loading fallback={<ListStyle value="sidebar"><Split><Screen heading="Agent Board"><Spinner delay /></Screen></Split></ListStyle>}>
      <BoardApp />
    </Loading>
  </Errored>
))
