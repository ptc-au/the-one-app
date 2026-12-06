// Screen `/` — the draft claim at a glance, and the way to each of its screens.
import { createMemo, Show } from "solid-js";
import { List, Row, Screen, Section, navigate } from "ui";
import { draft, submit } from "../../server/index.ts";

export const entrypoint = true;
export const description = "Your draft expense claim: its receipts, finance's replies, and what's left to fill in";

export default function Draft() {
  const draftRows = createMemo(() => draft({}));
  const checklist = createMemo(() => submit({}));
  return (
    <Screen heading="Claims">
      <List>
        <Row
          heading="Receipts"
          text={`${draftRows()?.receipts.length ?? 0} in the draft`}
          onPress={() => navigate("/receipts")}
        />
        <Row
          heading="Submit"
          text={checklist()?.ready ? "Ready to send" : `${checklist()?.missingIds.length ?? 0} receipts still need details`}
          onPress={() => navigate("/submit")}
        />
        <Row heading="History" text="Submitted and paid claims" onPress={() => navigate("/claims")} />
        <Row heading="Your details" text="Name, RC and approver" onPress={() => navigate("/details")} />
      </List>
      <Show when={(draftRows()?.replies.length ?? 0) > 0}>
        <Section heading="Finance replied">
          <List each={draftRows()?.replies ?? []} keyed={(reply) => reply.id}>
            {(reply) => (
              <Row
                heading={reply().subject ?? "Reply"}
                meta={reply().claim_id}
                onPress={() => navigate(`/claims/${encodeURIComponent(reply().claim_id)}`)}
              />
            )}
          </List>
        </Section>
      </Show>
    </Screen>
  );
}
