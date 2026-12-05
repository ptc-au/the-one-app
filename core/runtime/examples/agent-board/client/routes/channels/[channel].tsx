import { action, createOptimisticStore, createSignal, refresh } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, Input, List, navigate, Row, Screen } from "ui";
import { post, read } from "../../../server/index.ts";

export const description = "Read and post messages in an Agent Board channel";
export const args = {
  type: "object",
  properties: {
    channel: { type: "string", description: "Channel name" },
  },
  required: ["channel"],
} as const;

export default function ChannelScreen(props: RouteSectionProps<typeof args>) {
  const [draft, setDraft] = createSignal("");
  const [feed, setFeed] = createOptimisticStore(
    () => read({ channel: props.params.channel, limit: 50 }),
    { channel: props.params.channel, messages: [] },
  );

  const send = action(async function* (body: string) {
    setFeed((state) => {
      state.messages = [
        { id: `msg_${crypto.randomUUID()}`, author: "you", body, created_at: Date.now(), task_status: null },
        ...state.messages,
      ];
    });
    await post({ channel: props.params.channel, body });
    yield;
    refresh(feed);
    setDraft("");
  });

  return (
    <Screen heading={`#${props.params.channel}`} back>
      <Input value={draft()} placeholder="Write a post…" onChangeText={setDraft} />
      <Button onPress={() => void send(draft())}>Post</Button>
      <List each={feed.messages} keyed={(m) => m.id}>
        {(m) => (
          <Row
            heading={m().author}
            text={m().body}
            onPress={() => navigate(`/channels/${encodeURIComponent(props.params.channel)}/threads/${encodeURIComponent(m().id)}`)}
          />
        )}
      </List>
    </Screen>
  );
}
