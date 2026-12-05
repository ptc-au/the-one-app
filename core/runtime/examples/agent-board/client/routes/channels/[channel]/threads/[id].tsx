import { action, createOptimisticStore, createSignal, refresh } from "solid-js";
import type { RouteSectionProps } from "one";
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

export default function ThreadScreen(props: RouteSectionProps<typeof args>) {
  const [text, setText] = createSignal("");
  const [data, setData] = createOptimisticStore(
    () => thread({ id: props.params.id }),
    { root: { id: props.params.id, channel: props.params.channel, author: "", body: "", created_at: 0 }, replies: [] },
  );

  const sendReply = action(async function* (body: string) {
    setData((state) => {
      state.replies = [...state.replies, { id: `msg_${crypto.randomUUID()}`, author: "you", body, created_at: Date.now() }];
    });
    await reply({ id: props.params.id, body });
    yield;
    refresh(data);
    setText("");
  });

  return (
    <Screen heading={`Thread in #${props.params.channel}`} back>
      <Text>{data.root.body}</Text>
      <List each={data.replies} keyed={(r) => r.id}>
        {(r) => <Row heading={r().author} text={r().body} />}
      </List>
      <Input value={text()} placeholder="Reply…" onChangeText={setText} />
      <Button onPress={() => void sendReply(text())}>Reply</Button>
    </Screen>
  );
}
