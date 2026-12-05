// Screen `/receipts/[id]` — one draft receipt, edited here and saved in one write.
import { action, createStore, refresh } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, Input, Screen, navigate } from "ui";
import { receipt, remove_receipt, update_receipt } from "../../../server/index.ts";

export const description = "One receipt in your draft claim: its vendor, amount, category and status";
export const args = {
  type: "object",
  properties: { id: { type: "string", description: "The receipt's id" } },
  required: ["id"],
} as const;

/** What an amount typed as dollars and cents is in cents, or none where it isn't one. */
const cents = (amount: string) => {
  const dollars = Number(amount);
  return amount.trim() === "" || Number.isNaN(dollars) ? null : Math.round(dollars * 100);
};

export default function Receipt(props: RouteSectionProps<typeof args>) {
  const [shown, setShown] = createStore(
    () => receipt({ id: props.params.id }),
    {
      id: props.params.id,
      vendor: null as string | null,
      amount_cents: null as number | null,
      category: null as string | null,
      status: "reading",
    },
  );

  const save = action(async function* () {
    await update_receipt({
      id: props.params.id,
      vendor: shown.vendor ?? undefined,
      amount_cents: shown.amount_cents ?? undefined,
      category: shown.category ?? undefined,
    });
    yield;
    refresh(shown);
  });

  const remove = action(async function* () {
    await remove_receipt({ id: props.params.id });
    yield;
    navigate("/receipts");
  });

  return (
    <Screen heading={shown.vendor ?? "Receipt"} back>
      <Input value={shown.vendor ?? ""} placeholder="Vendor" onChangeText={(vendor) => setShown((form) => { form.vendor = vendor; })} />
      <Input value={shown.category ?? ""} placeholder="Category" onChangeText={(category) => setShown((form) => { form.category = category; })} />
      <Input
        value={shown.amount_cents === null ? "" : (shown.amount_cents / 100).toFixed(2)}
        placeholder="Amount"
        inputMode="decimal"
        onChangeText={(amount) => setShown((form) => { form.amount_cents = cents(amount); })}
      />
      <Button onPress={() => save()}>Save</Button>
      <Button variant="outline" onPress={() => remove()}>Remove</Button>
    </Screen>
  );
}
