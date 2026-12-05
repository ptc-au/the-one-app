import { createMemo } from "solid-js";
import { List, navigate, Row } from "ui";
import { channels } from "../server/index.ts";

/** The board's channels, each opening its messages. */
export function ChannelList() {
  const data = createMemo(() => channels({}));
  return (
    <List each={data()?.channels ?? []} keyed={(c) => c.channel}>
      {(c) => (
        <Row
          heading={`#${c().channel}`}
          text={`${c().count} posts`}
          onPress={() => navigate(`/channels/${encodeURIComponent(c().channel)}`)}
        />
      )}
    </List>
  );
}
