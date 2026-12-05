import { Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { BoardShell } from "../../../board.tsx";

export const tool = "thread";
export const description = "One thread in full, with its replies and its task, beside the channel list.";
export const args = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", description: "Thread root ID" },
    channel: { type: "string", description: "The list beside it: its channel path or trailing-/ subtree" },
    state: { type: "string", description: "The list beside it: its tasks' state" },
    subject: { type: "string", description: "Board subject" },
  },
} as const;

// The layout of `reply`, beside it in `[id]/`: the thread with its reply filled in is that route's to draw.
export default function ThreadRoute(props: RouteSectionProps<typeof args>) {
  return (
    <Show
      when={props.children !== undefined}
      fallback={<BoardShell route={{ id: props.params.id, channel: props.params.channel, state: props.params.state, subject: props.params.subject }} />}
    >
      {props.children as never}
    </Show>
  );
}
