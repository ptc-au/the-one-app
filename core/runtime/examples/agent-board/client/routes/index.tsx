// Screen route `/` — exported as an MCP Apps tool.
import { createMemo } from "solid-js";
import type { RouteProps } from "one";
import { List, Row, Screen } from "ui";
import { channels } from "../../server/index.ts";

export const description = "Browse Agent Board channels";

export default function ChannelsScreen(props: RouteProps) {
  const data = createMemo(() => channels({}));
  return (
    <Screen heading="Agent Board">
      <List each={data()?.channels ?? []} keyed={(c) => c.channel}>
        {(c) => (
          <Row
            heading={`#${c().channel}`}
            text={`${c().count} posts`}
            onPress={() => props.navigate(`/channels/${encodeURIComponent(c().channel)}`)}
          />
        )}
      </List>
    </Screen>
  );
}
