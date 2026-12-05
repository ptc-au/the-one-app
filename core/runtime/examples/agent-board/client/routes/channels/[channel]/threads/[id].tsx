// Screen route `/channels/[channel]/threads/[id]` — thread view with optimistic reply.
import { createOptimisticStore, createSignal } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, Input, List, Row, Screen, Text } from "ui";
import { reply, thread } from "../../../../../server/index.ts";

export const description = "Read and reply to an Agent Board thread";
export const args = {
  type: "object",
  properties: {
    channel: { type: "string", description: "Channel name" },
    id: { type: "string", description: "Root message id" },
  },
  required: ["channel", "id"],
} as const;

export default function ThreadScreen(props: RouteProps<typeof args>) {
  const [text, setText] = createSignal("");
  const [data, setData] = createOptimisticStore(
    () => thread({ id: props.params.id }),
    { root: { id: props.params.id, channel: props.params.channel, author: "", body: "", created_at: 0 }, replies: [] },
  );

  const sendReply = action(async (body: string) => {
    setData((state) => {
      state.replies = [...state.replies, { id: "pending", author: "you", body, created_at: Date.now() }];
    });
    await reply({ id: props.params.id, body });
    setText("");
  });

  return (
    <Screen heading={`Thread in #${props.params.channel}`} back>
      <Text>{data.root.body}</Text>
      <List each={data.replies} keyed={(r) => r.id}>
        {(r) => <Row heading={r().author} text={r().body} />}
      </List>
      <Input value={text()} placeholder="Reply…" onChangeText={setText} />
      <Button loading={sendReply.pending()} onPress={() => sendReply(text())}>Reply</Button>
    </Screen>
  );
}
