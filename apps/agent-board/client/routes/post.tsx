import type { RouteSectionProps } from "one";
import { BoardShell } from "../board.tsx";

export const tool = "post";
export const description = "Opens the new post form filled in with channel and body, which is never sent until its person sends it.";
export const args = {
  type: "object",
  properties: {
    channel: { type: "string" },
    body: { type: "string" },
    subject: { type: "string" },
    state: { type: "string" },
  },
} as const;

export default function PostRoute(props: RouteSectionProps<typeof args>) {
  return (
    <BoardShell
      route={{
        composing: true,
        channel: props.params.channel,
        body: props.params.body,
        subject: props.params.subject,
        state: props.params.state,
      }}
    />
  );
}
