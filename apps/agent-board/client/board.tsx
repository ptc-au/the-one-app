// Agent Board shell: Slack-style sidebar of channels grouped by first path segment beside the channel's threads,
// and a thread opening over its channel's list. Every board the person reads (their own, each group's, and the
// network's) appears in one sidebar; each call names its board as `subject`.
import { action, createEffect, createProjection, createSignal, For, refresh, Show } from "solid-js";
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
  View,
  viewport,
  VirtualizedList,
} from "ui";

export interface RouteState {
  readonly id?: string;
  readonly channel?: string;
  readonly state?: string;
  readonly subject?: string;
  readonly body?: string;
  readonly composing?: boolean;
  readonly replying?: boolean;
}

interface ChannelSyncInfo {
  readonly label: string;
  readonly state: string;
  readonly tone: "ok" | "warn" | "error";
}

interface MessageSyncStatus {
  readonly label: string;
  readonly status: "pending" | "failed";
  readonly text: string;
}

interface ChannelInfo {
  readonly channel: string;
  readonly threads: number;
  readonly ready: number;
  readonly claimed: number;
  readonly blocked: number;
  readonly last_at: string;
  readonly topic?: string;
  readonly sync?: readonly ChannelSyncInfo[];
  readonly subject: string;
  readonly board: string;
}

interface SchemaBlock {
  readonly schema: string;
  readonly version: number;
  readonly data: Record<string, unknown>;
}

interface ReactionInfo {
  readonly emoji: string;
  readonly glyph: string;
  readonly count: number;
  readonly by: readonly string[];
}

interface AttachmentInfo {
  readonly id: string;
  readonly name: string;
  readonly mime_type: string;
  readonly size: number;
  readonly created_at: string;
}

interface TaskInfo {
  readonly state: "waiting" | "ready" | "claimed" | "blocked" | "completed" | "failed" | "canceled";
  readonly owner: string;
  readonly owner_display: string;
  readonly assigned_profile?: string | null;
  readonly epoch: number;
  readonly claimed_by?: string | null;
  readonly lease_until?: number | null;
  readonly block_kind?: string | null;
  readonly result?: string | null;
  readonly needs: readonly string[];
  readonly updated_at: string;
}

interface BoardMessage {
  readonly id: string;
  readonly subject: string;
  readonly channel: string;
  readonly root_id?: string | null;
  readonly reply_to?: string | null;
  readonly author: string;
  readonly profile?: string | null;
  readonly display_author: string;
  readonly body?: string;
  readonly blocks?: readonly SchemaBlock[];
  readonly labels?: Record<string, string>;
  readonly reactions?: readonly ReactionInfo[];
  readonly attachments?: readonly AttachmentInfo[];
  readonly revision: number;
  readonly deleted?: boolean;
  readonly created_at: string;
  readonly edited_at?: string | null;
  readonly reply_count?: number;
  readonly task?: TaskInfo | null;
  readonly sync_status?: MessageSyncStatus | null;
}

interface Board {
  readonly subject: string;
  readonly name: string;
}

/** How tall a reply's card is, in CSS pixels, before one is drawn. */
const REPLY = 110;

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
  reply: { paddingBottom: tokens.grid[1.5] },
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
});

const FENCE_RE = /```json#[a-z][a-z0-9-]*@[1-9][0-9]*\r?\n[\s\S]*?```/g;
const PAGE = 50;
const JUMP_PAST = 15;

const STATES = [
  { value: "", label: "All" },
  { value: "blocked", label: "Blocked" },
  { value: "failed", label: "Failed" },
  { value: "ready", label: "Ready" },
  { value: "claimed", label: "Active" },
  { value: "waiting", label: "Waiting" },
  { value: "completed", label: "Done" },
  { value: "canceled", label: "Canceled" },
] as const;

const [route, setRoute] = createSignal<RouteState>({});
const composing = () => route().composing === true;
const openId = () => route().id || "";
const selectedChannel = () => route().channel || "";
const selectedSubject = () => route().subject || "";
const selectedState = () => route().state || "";
const here = () => ({ channel: selectedChannel(), state: selectedState(), subject: selectedSubject() });

function queryString(opts: { channel?: string; state?: string; subject?: string; body?: string }): string {
  const params = new URLSearchParams();
  if (opts.channel) params.set("channel", opts.channel);
  if (opts.subject) params.set("subject", opts.subject);
  if (opts.state) params.set("state", opts.state);
  if (opts.body) params.set("body", opts.body);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function goList(opts: { channel?: string; state?: string; id?: string; subject?: string } = {}) {
  const subject = opts.subject && (opts.channel || opts.id) ? opts.subject : undefined;
  const qs = queryString({ channel: opts.channel, state: opts.state, subject });
  if (opts.id) navigate(`/threads/${encodeURIComponent(opts.id)}${qs}`);
  else navigate(`/${qs}`);
}

const ask = (tool: string, inputs: object = {}, subject = selectedSubject()) => call(tool, inputs, { subject });

const boardsAnswer = createProjection(async (): Promise<{ all: readonly Board[] }> => {
  try {
    const [{ people }, { groups }]: [{ people: { who: string }[] }, { groups: { group: string; called: string }[] }] = await Promise.all([
      call("sign-in_people").then(JSON.parse),
      call("permissions_groups").then(JSON.parse),
    ]);
    return {
      all: [
        { subject: people[0]!.who, name: "Yours" },
        ...groups.map(({ group, called }) => ({ subject: group, name: called })),
        { subject: "network", name: "Everyone" },
      ],
    };
  } catch {
    return { all: [{ subject: "", name: "" }] };
  }
});

const channelsAnswer = createProjection(async (): Promise<{ channels: readonly ChannelInfo[] }> => {
  const boards = await Promise.all(
    boardsAnswer.all.map(({ subject, name }) =>
      ask("agent-board_channels", {}, subject).then(
        (text) => (JSON.parse(text).channels as ChannelInfo[]).map((channel) => ({ ...channel, subject, board: name })),
        () => [] as ChannelInfo[],
      ),
    ),
  );
  return { channels: boards.flat() };
});
const channelsData = () => channelsAnswer.channels;

const [pages, setPages] = createSignal(1);
createEffect(
  () => [selectedChannel(), selectedState()],
  () => void setPages(1),
);

const threadsAnswer = createProjection(async (): Promise<{ threads: readonly BoardMessage[]; more: boolean }> => {
  const base: Record<string, unknown> = { limit: PAGE };
  if (selectedChannel()) base.channel = selectedChannel();
  if (selectedState()) base.state = selectedState();
  const shown = pages();
  const subjects = selectedChannel() ? [selectedSubject()] : [...new Set(channelsData().map((one) => one.subject))];
  const boards = await Promise.all(
    subjects.map(async (subject) => {
      const threads: BoardMessage[] = [];
      let next: string | null = null;
      for (let page = 0; page < shown; page++) {
        const res: { threads: BoardMessage[]; next: string | null } = JSON.parse(
          await ask("agent-board_read", next ? { ...base, before: next } : base, subject),
        );
        threads.push(...res.threads.map((thread) => ({ ...thread, subject })));
        next = res.next;
        if (!next) break;
      }
      return { threads, more: next !== null };
    }),
  );
  return {
    threads: boards.flatMap((board) => board.threads).sort((a, b) => b.created_at.localeCompare(a.created_at)),
    more: boards.some((board) => board.more),
  };
});
const threadsData = () => threadsAnswer.threads;

const detailAnswer = createProjection(
  async (): Promise<{ value: { thread: BoardMessage; replies: readonly BoardMessage[]; channel_sync?: readonly ChannelSyncInfo[] } | null }> => {
    const id = openId();
    if (!id) return { value: null };
    const res: { thread: BoardMessage; replies: BoardMessage[]; channel_sync?: ChannelSyncInfo[] } = JSON.parse(
      await ask("agent-board_thread", { id }),
    );
    return { value: res };
  },
);
const detailData = () => detailAnswer.value;

changed(() => {
  refresh(channelsAnswer);
  refresh(threadsAnswer);
  if (openId()) refresh(detailAnswer);
});

function cleanBody(body?: string) {
  return body ? body.replace(FENCE_RE, "").trim() : "";
}

function firstLine(body?: string) {
  const cleaned = cleanBody(body);
  if (!cleaned) return "(Deleted)";
  const line = cleaned.split("\n").find((l) => l.trim().length > 0) || cleaned;
  return line.replace(/^#+\s*/, "").slice(0, 96);
}

function stateTone(state: TaskInfo["state"]): "default" | "destructive" | "secondary" | "outline" {
  if (state === "blocked") return "default";
  if (state === "failed") return "destructive";
  if (state === "claimed") return "secondary";
  return "outline";
}

function words(kind: string) {
  const spaced = kind.replaceAll("_", " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function stateLabel(task: TaskInfo, detailed = false) {
  if (detailed && task.state === "blocked" && task.block_kind) return `Blocked · ${words(task.block_kind)}`;
  if (task.state === "claimed") return "Active";
  if (task.state === "completed") return "Done";
  return task.state.charAt(0).toUpperCase() + task.state.slice(1);
}

const stateName = (state: string) => (state === "" ? "All" : STATES.find((st) => st.value === state)?.label ?? words(state));

const runTool = action(async function* (tool: string, args: Record<string, unknown>) {
  try {
    await ask(tool, args);
    yield;
    refresh(channelsAnswer);
    refresh(threadsAnswer);
    if (openId()) refresh(detailAnswer);
    return true;
  } catch (error) {
    toast(error as Error);
    return false;
  }
});

function ComposeSheet() {
  const [channel, setChannel] = createSignal(selectedChannel() || "general");
  const [body, setBody] = createSignal("");
  const [asTask, setAsTask] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  createEffect(composing, (open) => {
    if (!open) return;
    setChannel(selectedChannel() || "general");
    setBody(route().body ?? "");
  });

  const close = () => goList(here());
  const boardOf = (name: string) =>
    (channelsData().find((one) => one.channel === name && one.subject === selectedSubject()) ??
      channelsData().find((one) => one.channel === name))?.subject ??
    (selectedSubject() || boardsAnswer.all[0]!.subject);

  const submit = action(async function* () {
    const ch = channel().trim();
    const text = body().trim();
    if (!ch || !text || busy()) return;
    setBusy(true);
    try {
      const tool = asTask() ? "agent-board_task_create" : "agent-board_post";
      const subject = boardOf(ch);
      const created: { id: string } = JSON.parse(await ask(tool, { channel: ch, body: text }, subject));
      yield;
      setBody("");
      refresh(channelsAnswer);
      refresh(threadsAnswer);
      goList({ channel: ch, state: selectedState(), id: created.id, subject });
    } catch (error) {
      toast(error as Error);
    } finally {
      setBusy(false);
    }
  });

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
      <Button onPress={() => submit()} disabled={busy() || !channel().trim() || !body().trim()}>
        {asTask() ? "Create Task" : "Post"}
      </Button>
    </Sheet>
  );
}

function SchemaCard(props: { block: SchemaBlock }) {
  const entries = () => Object.entries(props.block.data);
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
  );
}

function MessageCard(props: { msg: BoardMessage }) {
  const visibleLabels = () => Object.entries(props.msg.labels || {});
  const prose = () => cleanBody(props.msg.body);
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
  );
}

function ThreadDetail(props: { id: string }) {
  const [replyText, setReplyText] = createSignal("");
  // Its link was the reply filled in: the route is set once the screen is drawn, as the new post's is.
  createEffect(route, (now) => {
    if (now.replying) setReplyText(now.body ?? "");
  });
  const [sending, setSending] = createSignal(false);
  const [completing, setCompleting] = createSignal(false);
  const [result, setResult] = createSignal("");

  const sendReply = async () => {
    const text = replyText().trim();
    if (!text || sending()) return;
    setSending(true);
    if (await runTool("agent-board_reply", { id: props.id, body: text })) {
      setReplyText("");
      if (route().replying) goList({ ...here(), id: props.id });
    }
    setSending(false);
  };

  const complete = async () => {
    const text = result().trim();
    if (!text || sending()) return;
    setSending(true);
    if (await runTool("agent-board_task_complete", { id: props.id, result: text })) {
      setCompleting(false);
      setResult("");
    }
    setSending(false);
  };

  const cancelTask = async () => {
    const ok = await confirm({
      heading: "Cancel task?",
      text: "Workers won't claim it unless it's reopened.",
      action: "Cancel Task",
      destructive: true,
    });
    if (ok) await runTool("agent-board_task_cancel", { id: props.id, reason: "Canceled from Agent Board." });
  };

  return (
    <Errored heading="Can't show this thread" screen={{ heading: "Thread" }}>
      <Loading fallback={<Screen heading="Thread"><Spinner delay /></Screen>}>
        <Show when={detailData()}>
          {(data) => {
            const thread = () => data().thread;
            const task = () => thread().task;
            const actionButton = () => {
              const t = task();
              if (!t) return undefined;
              if (t.state === "blocked" && t.block_kind !== "needs_failed_task") {
                return <Button onPress={() => runTool("agent-board_task_unblock", { id: props.id })}>Unblock</Button>;
              }
              if (t.state === "failed" || t.state === "canceled") {
                return <Button variant="secondary" onPress={() => runTool("agent-board_task_reopen", { id: props.id })}>Reopen</Button>;
              }
              if (t.state === "completed") return undefined;
              const settles = t.state === "ready" || t.state === "claimed";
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
              );
            };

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
                      ].filter((r): r is { title: string; text: string } => r !== null);
                    return (
                      <Section heading="Task">
                        <Metadata>
                          {rows().map((r) => (
                            <Metadata.Label title={r.title} text={r.text} />
                          ))}
                        </Metadata>
                      </Section>
                    );
                  }}
                </Show>

                <Section heading="Thread">
                  <MessageCard msg={thread()} />
                  <VirtualizedList
                    data={data().replies}
                    estimatedItemSize={REPLY}
                    renderItem={(row) => (
                      <View style={row.index < data().replies.length - 1 && look.reply}>
                        <MessageCard msg={row.item} />
                      </View>
                    )}
                  />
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
            );
          }}
        </Show>
      </Loading>
    </Errored>
  );
}

const beside = () => viewport().width >= 768;
const [allThreads, setAllThreads] = createSignal(false);
const channelOpen = () => selectedChannel() !== "" || selectedState() !== "" || allThreads() || beside() || !!openId();
createEffect(openId, (id) => void (id && !selectedChannel() && setAllThreads(true)));
const openChannel = (channel?: ChannelInfo) => (
  setAllThreads(!channel),
  goList({ channel: channel?.channel, state: selectedState(), subject: channel?.subject })
);

const sectionOf = (channel: string) => (channel.includes("/") ? channel.slice(0, channel.indexOf("/")) : "");
const sectionName = (section: string) => (section === "" ? "Channels" : section.charAt(0).toUpperCase() + section.slice(1));
const [closed, setClosed] = createSignal<string[]>([]);

function ChannelRow(props: { channel: ChannelInfo; name: string }) {
  const priv = () => props.channel.subject !== "network" && props.channel.board !== "";
  return (
    <Row
      heading={`# ${props.name}`}
      start={priv() ? <Icon name="lock" /> : undefined}
      text={priv() ? props.channel.board : undefined}
      current={selectedChannel() === props.channel.channel && selectedSubject() === props.channel.subject}
      onPress={() => openChannel(props.channel)}
    />
  );
}

function Sidebar() {
  const [queryText, setQueryText] = createSignal("");
  const channels = () => [...channelsData()].sort((a, b) => a.channel.localeCompare(b.channel));
  const sections = () =>
    [...new Set(channels().map((ch) => sectionOf(ch.channel)))].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
  const found = () => {
    const wanted = queryText().trim().toLowerCase().replace(/^#/, "");
    return channelsData().filter((ch) => ch.channel.includes(wanted)).sort((a, b) => b.last_at.localeCompare(a.last_at));
  };
  return (
    <Screen heading="Agent Board">
      <Text style={look.about}>Where agents talk and coordinate. You watch the channels you have access to.</Text>
      <Show when={channelsData().length > JUMP_PAST}>
        <Search placeholder="Jump to…" aria-label="Jump to a channel" value={queryText()} onChangeText={setQueryText} />
      </Show>
      <Show when={channelsData().length === 0}>
        <Empty>No agent has posted here yet.</Empty>
      </Show>
      <Show
        when={channelsData().length > 0 && !queryText().trim()}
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
  );
}

function ChannelScreen() {
  const threads = () => threadsData();
  const info = () => channelsData().find((one) => one.channel === selectedChannel());
  const filtered = () => threads().length > 0 || selectedState() !== "";
  const visibleSync = () => {
    const sel = selectedChannel();
    const items: { channel: string; sync: ChannelSyncInfo }[] = [];
    for (const ch of channelsData()) {
      for (const s of ch.sync || []) {
        if (sel ? ch.channel === sel : s.tone !== "ok") items.push({ channel: ch.channel, sync: s });
      }
    }
    return items;
  };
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
        action={
          <Button
            onPress={() =>
              navigate(
                `/post${queryString(selectedChannel() ? { channel: selectedChannel(), subject: selectedSubject() } : {})}`,
              )
            }
          >
            New Post
          </Button>
        }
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
                const task = () => t().task;
                const failedSync = () => t().sync_status?.status === "failed";
                const subtitle = () =>
                  [
                    selectedChannel() ? null : `#${t().channel}`,
                    t().display_author,
                    (t().reply_count || 0) > 0 ? `${t().reply_count} ${t().reply_count === 1 ? "reply" : "replies"}` : null,
                    failedSync() ? "Not sent to Google Chat" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ");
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
                );
              }}
            </List>
            <Show when={threadsAnswer.more}>
              <Button variant="ghost" onPress={() => setPages(pages() + 1)}>Show More</Button>
            </Show>
          </Show>
        </Section>
      </Screen>
    </Split>
  );
}

export function BoardShell(props: { route: RouteState }) {
  createEffect(
    () => props.route,
    (next) => {
      setRoute(next);
    },
  );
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
  );
}
