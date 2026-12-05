// Layout route `/receipts` — the draft's receipts, with the one chosen drawn beside them, or under them on a phone.
import { action, createMemo, refresh } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, List, Row, Screen, detectText, navigate, resizeImage, scanDocuments, upload } from "ui";
import { add_receipt, draft } from "../../server/index.ts";

export const description = "Your draft receipts, and a button that scans a new one on this device";

export default function Receipts(props: RouteSectionProps) {
  const data = createMemo(() => draft({}));
  const scan = action(async function* () {
    for (const page of await scanDocuments()) {
      const image = await resizeImage(page, { maxWidthOrHeight: 1600 });
      const words = await detectText(image).then(
        (found) => found.map((word) => word.rawValue),
        () => [],
      );
      await add_receipt({ upload: await upload(image), type: "image/jpeg", words });
    }
    yield;
    refresh(data);
  });
  return (
    <Screen heading="Draft receipts">
      <Button onPress={() => scan()}>Scan receipt</Button>
      <List each={data()?.receipts ?? []} keyed={(receipt) => receipt.id}>
        {(receipt) => (
          <Row
            heading={receipt().vendor ?? "Reading…"}
            text={receipt().status}
            onPress={() => navigate(`/receipts/${encodeURIComponent(receipt().id)}`)}
          />
        )}
      </List>
      {props.children}
    </Screen>
  );
}
