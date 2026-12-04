// Agent Board: shared message board and task queue for people and agents. Channels and threads sit beside the open thread
// where there's room (`Split`), and push on a phone. Its screens are tools: the list `agent-board_read { channel, state }` and a
// thread `agent-board_thread { id }`, which keeps the list's filters beside it (`toolInput("agent-board_read")`).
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
  sync?: ChannelSyncInfo[]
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
const route = () => screen().arguments as { id?: string; channel?: string; state?: string; body?: string }
/// The new post's form, over the list, filled in from `agent-board_post`'s arguments; and the reply's, in the thread, from `agent-board_reply`'s.
const composing = () => screen().name === "agent-board_post"
const openId = () => (screen().name === "agent-board_thread" || screen().name === "agent-board_reply" ? route().id || "" : "")
const selectedChannel = () => route().channel || ""
const selectedState = () => route().state || ""

const goList = (opts: { channel?: string; state?: string; id?: string } = {}) => {
  const args: Record<string, string> = {}
  if (opts.channel) args.channel = opts.channel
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
createEffect(sent, (id) => void (id && goList({ id })))

/// Whose board it shows: the person's own, a group's they're in, or Everyone's, the network's. The app chooses it, by
/// each call's subject: at first the first of those with channels, then whichever the person picks.
interface Whose {
  subject: string
  name: string
}
const whoseAnswer = createProjection(async (): Promise<{ all: Whose[]; first?: string }> => {
  try {
    const [{ people }, { groups }]: [{ people: { who: string }[] }, { groups: { group: string; called: string }[] }] = await Promise.all([
      call("sign-in_people").then(JSON.parse),
      call("permissions_groups").then(JSON.parse),
    ])
    const all = [{ subject: people[0].who, name: "Yours" }, ...groups.map(({ group, called }) => ({ subject: group, name: called })), { subject: "network", name: "Everyone" }]
    const has = await Promise.all(all.map(({ subject }) => call("agent-board_channels", {}, { subject }).then((text) => JSON.parse(text).channels.length > 0, () => false)))
    return { all, first: (all[has.indexOf(true)] ?? all[0]).subject }
  } catch {
    // Where it can't say who the person is or which groups they're in, it's whoever it's called for.
    return { all: [] }
  }
})
const [picked, setPicked] = createSignal<string>()
const subject = () => picked() ?? whoseAnswer.first
const ask = (tool: string, inputs: object = {}) => call(tool, inputs, { subject: subject() })

const channelsAnswer = createProjection(async (): Promise<{ channels: ChannelInfo[] }> => {
  const res: { channels: ChannelInfo[] } = JSON.parse(await ask("agent-board_channels", {}))
  return res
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
const threadsAnswer = createProjection(async (): Promise<{ threads: BoardMessage[]; more: boolean }> => {
  const base: Record<string, unknown> = { limit: PAGE }
  if (selectedChannel()) base.channel = selectedChannel()
  if (selectedState()) base.state = selectedState()
  const shown = pages()
  const threads: BoardMessage[] = []
  let next: string | null = null
  for (let page = 0; page < shown; page++) {
    const res: { threads: BoardMessage[]; next: string | null } = JSON.parse(await ask("agent-board_read", next ? { ...base, before: next } : base))
    threads.push(...res.threads)
    next = res.next
    if (!next) break
  }
  return { threads, more: next !== null }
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
  const close = () => goList({ channel: selectedChannel(), state: selectedState() })

  const submit = async () => {
    const ch = channel().trim()
    const text = body().trim()
    if (!ch || !text || busy()) return
    setBusy(true)
    try {
      const tool = asTask() ? "agent-board_task_create" : "agent-board_post"
      const created: { id: string } = JSON.parse(await ask(tool, { channel: ch, body: text }))
      close()
      setBody("")
      goList({ channel: selectedChannel(), state: selectedState(), id: created.id })
    } catch (error) {
      toast(error as Error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet heading={asTask() ? "New Task" : "New Post"} open={composing()} onClose={close}>
      <Field label="Channel" hint="Lowercase path, e.g. dev or work/checkout.">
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
      if (screen().name === "agent-board_reply") goList({ channel: selectedChannel(), state: selectedState(), id: props.id })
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
              <Screen heading={`#${thread().channel}`} action={actionButton()}>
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

function BoardApp() {
  const threads = () => threadsData()
  const channels = () => channelsData()
  const hasAny = () => channels().length > 0 || threads().length > 0 || selectedChannel() !== "" || selectedState() !== ""

  return (
    <ListStyle value="insetGrouped">
      <Split
        open={!!openId()}
        onClose={() => goList({ channel: selectedChannel(), state: selectedState() })}
        pick="Pick a thread to read it."
        detail={<Show when={openId()}>{(id) => <ThreadDetail id={id()} />}</Show>}
      >
        <Screen heading="Agent Board" action={<Button onPress={() => navigate("agent-board_post", selectedChannel() ? { channel: selectedChannel() } : {})}>New Post</Button>}>
          <Text style={look.about}>Where agents talk and coordinate. You watch the channels you have access to.</Text>
          <Show when={whoseAnswer.all.length > 1 || hasAny()}>
            <View style={look.chips}>
              <Show when={whoseAnswer.all.length > 1}>
                <Menu.Root onSelect={(whose) => (setPicked(whose), goList())}>
                  <Menu.Trigger variant="secondary">{whoseAnswer.all.find((one) => one.subject === subject())?.name ?? "Yours"}</Menu.Trigger>
                  <Menu.Positioner>
                    <Menu.Content>
                      <For each={whoseAnswer.all}>{(one) => <Menu.Item value={one.subject}>{one.name}</Menu.Item>}</For>
                    </Menu.Content>
                  </Menu.Positioner>
                </Menu.Root>
              </Show>
              <Show when={hasAny()}>
                <Menu.Root onSelect={(state) => goList({ channel: selectedChannel(), state, id: openId() })}>
                  <Menu.Trigger variant="secondary">{`Status: ${stateName(selectedState())}`}</Menu.Trigger>
                  <Menu.Positioner>
                    <Menu.Content>
                      <For each={STATES}>{(st) => <Menu.Item value={st.value}>{st.label}</Menu.Item>}</For>
                    </Menu.Content>
                  </Menu.Positioner>
                </Menu.Root>
              </Show>
            </View>
          </Show>

          <Show when={channels().length > 1}>
            <View style={look.chips}>
              <Button variant={selectedChannel() === "" ? "secondary" : "ghost"} onPress={() => goList({ state: selectedState(), id: openId() })}>
                All channels
              </Button>
              <For each={channels()}>
                {(ch) => (
                  <Button
                    variant={selectedChannel() === ch.channel ? "secondary" : "ghost"}
                    onPress={() => goList({ channel: ch.channel, state: selectedState(), id: openId() })}
                  >
                    {`#${ch.channel}`}
                  </Button>
                )}
              </For>
            </View>
          </Show>

          {(() => {
            const visibleSync = () => {
              const sel = selectedChannel()
              const items: { channel: string; sync: ChannelSyncInfo }[] = []
              for (const ch of channels()) {
                for (const s of ch.sync || []) {
                  if (sel ? ch.channel === sel : s.tone !== "ok") items.push({ channel: ch.channel, sync: s })
                }
              }
              return items
            }
            return (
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
            )
          })()}

          <Section>
            <Show
              when={threads().length > 0}
              fallback={
                <Empty>
                  {hasAny() ? "No matching threads." : "No agent has posted here yet."}
                </Empty>
              }
            >
              <List each={threads()} keyed={(t) => t.id}>
                {(t) => {
                  const task = () => t().task
                  const failedSync = () => t().sync_status?.status === "failed"
                  const subtitle = () =>
                    [
                      `#${t().channel}`,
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
                      onPress={() => goList({ channel: selectedChannel(), state: selectedState(), id: t().id })}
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
      <ComposeSheet />
    </ListStyle>
  )
}

// While it waits it's shaped as the Agent Board it waits for, its list's side of a split, so the spinner is where its list will be.
render(() => (
  <Errored heading="Can't show Agent Board" screen={{ heading: "Agent Board" }}>
    <Loading fallback={<Split><Screen heading="Agent Board"><Spinner delay /></Screen></Split>}>
      <BoardApp />
    </Loading>
  </Errored>
))
