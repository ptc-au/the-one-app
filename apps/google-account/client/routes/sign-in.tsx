// Signing a Google account in, as a page: what `sign_in` answered, or where a link opened it, a button that starts one.
// Google can't be signed in to in a frame, so the person's own browser does it (`ServiceSignIn`).
import { action, createSignal, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, open, Screen, ServiceSignIn, toolResult } from "ui";
import { sign_in } from "../../server/index.ts";

export const tool = "sign_in";
export const description = "Sign in a Google account";
export const args = { type: "object", properties: { account: { type: "string", description: "The account's address, to suggest it to Google" } } } as const;

export default function SignIn(props: RouteSectionProps<typeof args>) {
  const [started, setStarted] = createSignal<string>();
  const url = () => started() ?? (toolResult()?.structuredContent as { url?: string } | undefined)?.url;
  const start = action(async function* () {
    const { url } = await sign_in({ account: props.params.account });
    setStarted(url);
    yield;
    await open(url);
  });
  return (
    <Screen heading="Google account">
      <Show when={url()} fallback={<Button onPress={() => start()}>Sign in with Google</Button>} keyed>
        {(url) => <ServiceSignIn url={url} />}
      </Show>
    </Screen>
  );
}
