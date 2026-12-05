// Screen `/claims/[id]` — one submitted claim, with marking it paid shown at once.
import { action, createOptimisticStore, refresh, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, Screen, Text, seen } from "ui";
import { claim, mark_paid } from "../../../server/index.ts";

export const description = "One submitted expense claim, and a button to mark it paid";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "The claim's id" } },
  required: ["id"],
} as const;

export default function Claim(props: RouteSectionProps<typeof args>) {
  const [shown, setShown] = createOptimisticStore(
    () => claim({ id: props.params.id }),
    { id: props.params.id, status: "sent", total_cents: 0, paid_at: null as number | null },
  );

  const pay = action(async function* () {
    setShown((guess) => {
      guess.status = "paid";
      guess.paid_at = Date.now();
    });
    await mark_paid({ id: props.params.id });
    yield;
    refresh(shown);
  });

  return (
    <Screen heading={`Claim ${shown.id}`} back>
      <Text>{`${shown.status === "paid" ? "Paid" : "Sent"} · ${(shown.total_cents / 100).toFixed(2)}`}</Text>
      <Show when={shown.paid_at !== null && shown.status === "paid"}>
        <Text>{`Marked paid ${seen(shown.paid_at ?? 0)}`}</Text>
      </Show>
      <Show when={shown.status !== "paid"}>
        <Button onPress={() => pay()}>Mark paid</Button>
      </Show>
    </Screen>
  );
}
