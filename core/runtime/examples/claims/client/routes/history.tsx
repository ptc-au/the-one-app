// Screen route `/history` — Past submitted and paid claims.
import { createMemo } from "solid-js";
import type { RouteProps } from "one";
import { List, Row, Screen } from "ui";
import { history } from "../../server/index.ts";

export const description = "Browse past submitted and paid expense claims";

export default function HistoryScreen(props: RouteProps) {
  const data = createMemo(() => history({}));
  return (
    <Screen heading="History" back>
      <List each={data()?.claims ?? []} keyed={(c) => c.id}>
        {(c) => (
          <Row
            heading={c().id}
            text={c().status}
            onPress={() => props.navigate(`/claims/${encodeURIComponent(c().id)}`)}
          />
        )}
      </List>
    </Screen>
  );
}
