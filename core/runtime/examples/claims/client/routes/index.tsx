// Screen route `/` — Draft receipts screen (MCP Apps tool).
import { createMemo } from "solid-js";
import { action, type RouteProps } from "one";
import { Button, List, Row, Screen } from "ui";
import { draft, scan_receipt } from "../../server/index.ts";

export const description = "View your draft expense claim and receipts";

export default function DraftScreen(props: RouteProps) {
  const data = createMemo(() => draft({}));
  const scan = action(async () => {
    await scan_receipt({});
  });

  return (
    <Screen heading="Claims">
      <Button loading={scan.pending()} onPress={() => scan()}>Scan Receipt</Button>
      <List each={data()?.receipts ?? []} keyed={(r) => r.id}>
        {(r) => (
          <Row
            heading={r().vendor ?? "Reading…"}
            text={r().status}
            onPress={() => props.navigate(`/receipts/${encodeURIComponent(r().id)}`)}
          />
        )}
      </List>
    </Screen>
  );
}
