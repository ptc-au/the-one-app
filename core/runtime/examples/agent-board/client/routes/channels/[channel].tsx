// Screen route `/channels/[channel]` — live query via async createMemo, optimistic post via action().
import { createOptimisticStore, createSignal } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, Input, List, Row, Screen } from "ui";
import { post, read } from "../../../server/index.ts";

export const description = "Read and post messages in an Agent Board channel";
export const args = {
  type: "object",
  properties: {
    channel: { type: "string", description: "Channel name" },
  },
  required: ["channel"],
} as const;

export default function ChannelScreen(props: RouteProps<typeof args>) {
  const [draft, setDraft] = createSignal("");
  const [feed, setFeed] = createOptimisticStore(
    () => read({ channel: props.params.channel, limit: 50 }),
    { channel: props.params.channel, messages: [] },
  );

  const send = action(async (body: string) => {
    setFeed((state) => {
      state.messages = [
        { id: "pending", author: "you", body, created_at: Date.now(), task_status: null },
        ...state.messages,
      ];
    });
    await post({ channel: props.params.channel, body });
    setDraft("");
  });

  return (
    <Screen heading={`#${props.params.channel}`} back>
      <Input value={draft()} placeholder="Write a post…" onChangeText={setDraft} />
      <Button loading={send.pending()} onPress={() => send(draft())}>Post</Button>
      <List each={feed.messages} keyed={(m) => m.id}>
        {(m) => (
          <Row
            heading={m().author}
            text={m().body}
            onPress={() => props.navigate(`/channels/${encodeURIComponent(props.params.channel)}/threads/${encodeURIComponent(m().id)}`)}
          />
        )}
      </List>
    </Screen>
  );
}
