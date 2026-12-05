// Screen `/details` — the person's claim details, typed here and saved in one write.
import { action, createStore, refresh } from "solid-js";
import { Button, Input, Screen } from "ui";
import { details, update_details } from "../../server/index.ts";

export const description = "Your claim details: name, email, RC and approver";

export default function Details() {
  const [shown, setShown] = createStore(
    () => details({}),
    {
      name: null as string | null,
      email: null as string | null,
      rc: null as string | null,
      approver_email: null as string | null,
      drive_folder_id: null as string | null,
    },
  );

  const save = action(async function* () {
    await update_details({
      name: shown.name ?? undefined,
      email: shown.email ?? undefined,
      rc: shown.rc ?? undefined,
      approver_email: shown.approver_email ?? undefined,
    });
    yield;
    refresh(shown);
  });

  return (
    <Screen heading="Your details" back>
      <Input value={shown.name ?? ""} placeholder="Name" onChangeText={(name) => setShown((form) => { form.name = name; })} />
      <Input
        value={shown.email ?? ""}
        placeholder="Email"
        inputMode="email"
        onChangeText={(email) => setShown((form) => { form.email = email; })}
      />
      <Input value={shown.rc ?? ""} placeholder="RC" onChangeText={(rc) => setShown((form) => { form.rc = rc; })} />
      <Input
        value={shown.approver_email ?? ""}
        placeholder="Approver's email"
        inputMode="email"
        onChangeText={(approver_email) => setShown((form) => { form.approver_email = approver_email; })}
      />
      <Button onPress={() => save()}>Save</Button>
    </Screen>
  );
}
