// Notifications: what you've been told, newest first. Tapping one marks it read and opens the app it's from. Swipe on
// a phone, or press the clear button on a computer, to clear one; Older loads past the first page. A phone or
// a browser that isn't woken by them says so first, and why, and a browser turns them on here. Which apps may notify you
// is in Settings (settings.tsx).
import { createOptimisticStore, createSignal, refresh, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, changed, client, confirm, Empty, Errored, Icon, List, ListStyle, Loading, Menu, mutation, open, Row, Screen, Section, since, Spinner, styles, Text, toast, tokens, touch, View } from "ui";
import { clear as clearNotifications, inbox as fetchInbox, read as readNotifications } from "../../server/index.ts";
import { type Push, PushState } from "../push.tsx";

export const entrypoint = true;
export const tool = "inbox";
export const description = "What you've been told, newest first: tap one to read it and open its app, clear one, or load older ones";

/** What hasn't been read has a blue dot before it, as Mail's rows do, and a heavier weight. */
const look = styles({
  unread: { fontWeight: tokens.weight.medium },
  dot: { width: tokens.grid[2.5], height: tokens.grid[2.5], borderRadius: tokens.radius.full },
  blue: { backgroundColor: tokens.colour.blue },
});

type Received = Awaited<ReturnType<typeof fetchInbox>>["notifications"][number];
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const [older, setOlder] = createSignal<readonly Received[]>([]);
const [moreOlder, setMoreOlder] = createSignal<boolean | undefined>();
const [loadingOlder, setLoadingOlder] = createSignal(false);

const [inbox, setInbox] = createOptimisticStore(async () => {
  const [{ notifications, more }, { push, settings }] = await Promise.all([fetchInbox({}), client()]);
  return { notifications: notifications.map((one): Mutable<Received> => ({ ...one })), more: more === true, push: push as Push | undefined, settings: settings === true };
}, { notifications: [] as Mutable<Received>[], more: false, push: undefined as Push | undefined, settings: false });
changed(() => refresh(inbox));

/// Reading and clearing show at once, one or all, as the server holds them once it has them.
const read = mutation({
  guess: (id?: number) => {
    setOlder((items) => items.map((item) => (id === undefined || item.id === id ? { ...item, read: true } : item)));
    setInbox((now) => void now.notifications.forEach((item) => (item.read ||= id === undefined || item.id === id)));
  },
  write: (id?: number) => readNotifications(id === undefined ? {} : { id }),
  refresh: inbox,
});

const clear = mutation({
  guess: (id?: number) => {
    setOlder((items) => (id === undefined ? [] : items.filter((item) => item.id !== id)));
    if (id === undefined) setMoreOlder(false);
    setInbox((now) => void now.notifications.splice(0, now.notifications.length, ...(id === undefined ? [] : now.notifications.filter((item) => item.id !== id))));
  },
  write: (id?: number) => clearNotifications(id === undefined ? {} : { id }),
  refresh: inbox,
});

function tapped(notification: Received) {
  if (!notification.read) read(notification.id);
  if (notification.opens) open(notification.opens);
}

async function clearAll() {
  const question = { heading: "Clear all notifications?", text: "They're gone from every device of yours.", action: "Clear All", destructive: true };
  if (await confirm(question)) clear();
}

async function loadOlder(before: number) {
  setLoadingOlder(true);
  try {
    const { notifications, more } = await fetchInbox({ before });
    setOlder((items) => {
      const seen = new Set(items.map((item) => item.id));
      return [...items, ...notifications.filter((item) => !seen.has(item.id))];
    });
    setMoreOlder(more === true);
  } catch (error) {
    toast(error as Error);
  } finally {
    setLoadingOlder(false);
  }
}

const More = () => (
  <Menu.Root onSelect={(value) => (value === "read" ? read() : clearAll())}>
    <Menu.Trigger />
    <Menu.Positioner>
      <Menu.Content>
        <Menu.Item value="read">Mark All Read</Menu.Item>
        <Menu.Separator />
        <Menu.Item value="clear" destructive>Clear All</Menu.Item>
      </Menu.Content>
    </Menu.Positioner>
  </Menu.Root>
);

function Inbox() {
  const shown = (): readonly Received[] => {
    const first = inbox.notifications;
    const ids = new Set(first.map((item) => item.id));
    return [...first, ...older().filter((item) => !ids.has(item.id))];
  };
  const hasMore = () => (moreOlder() !== undefined ? moreOlder()! : inbox.more);
  return (
    <ListStyle value="insetGrouped">
      <Screen heading="Notifications" action={<Show when={shown().length}><More /></Show>}>
        <Show when={inbox.push}>{(push) => <PushState push={push()} settings={inbox.settings} again={() => refresh(inbox)} />}</Show>
        <Section>
          <Show when={shown().length} fallback={<Empty>No notifications.</Empty>}>
            <List each={shown()} keyed={(notification) => String(notification.id)}>
              {(notification) => {
                let last = notification();
                const item = () => (last = notification() ?? last);
                return (
                  <Row
                    start={<View style={[look.dot, !item().read && look.blue]} />}
                    heading={<Text style={!item().read && look.unread}>{item().title}</Text>}
                    text={[item().from, item().text].filter(Boolean).join(" · ")}
                    end={
                      <>
                        {since(item().at, "narrow")}
                        <Menu.Root onSelect={(value) => value === "clear" && clear(item().id)}>
                          <Menu.Positioner>
                            <Menu.Content>
                              <Menu.Item value="clear" destructive>Clear</Menu.Item>
                            </Menu.Content>
                          </Menu.Positioner>
                        </Menu.Root>
                      </>
                    }
                    action={
                      !touch() ? (
                        <Button variant="ghost" size="icon" aria-label={`Clear ${item().title}`} onPress={() => clear(item().id)}>
                          <Icon name="x" />
                        </Button>
                      ) : undefined
                    }
                    onPress={() => tapped(item())}
                  />
                );
              }}
            </List>
            <Show when={hasMore()}>
              <Button variant="outline" loading={loadingOlder()} onPress={() => loadOlder(shown().at(-1)!.id)}>
                Older
              </Button>
            </Show>
          </Show>
        </Section>
      </Screen>
    </ListStyle>
  );
}

export default function NotificationsInbox(_props: RouteSectionProps) {
  return (
    <Errored heading="Can't show your notifications" screen={{ heading: "Notifications" }}>
      <Loading fallback={<Screen heading="Notifications"><Spinner delay /></Screen>}>
        <Inbox />
      </Loading>
    </Errored>
  );
}
