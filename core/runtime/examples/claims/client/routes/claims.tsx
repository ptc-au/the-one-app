// Layout route `/claims` — submitted and paid claims, with the one chosen drawn beside them.
import { createMemo } from "solid-js";
import type { RouteSectionProps } from "one";
import { List, Row, Screen, navigate } from "ui";
import { history } from "../../server/index.ts";

export const description = "Past submitted and paid expense claims, and one of them when chosen";

export default function Claims(props: RouteSectionProps) {
  const data = createMemo(() => history({}));
  return (
    <Screen heading="Claims">
      <List each={data()?.claims ?? []} keyed={(claim) => claim.id}>
        {(claim) => (
          <Row
            heading={claim().id}
            text={claim().status}
            meta={`${(claim().total_cents / 100).toFixed(2)}`}
            onPress={() => navigate(`/claims/${encodeURIComponent(claim().id)}`)}
          />
        )}
      </List>
      {props.children}
    </Screen>
  );
}
