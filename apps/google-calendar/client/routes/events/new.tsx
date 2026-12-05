// Screen `/events/new`: a new-event form prefilled from route params, adding only when the person presses Add.
import { action, createSignal, Show } from "solid-js";
import type { RouteSectionProps } from "one";
import { Button, Field, Input, leave, Metadata, open, Problem, reason, type RpcStatus, Screen, Section, Status, Switch, Textarea } from "ui";
import { create_event } from "../../../server/index.ts";

export const tool = "create_event";
export const description = "A form to add an event to Google Calendar, prefilled from its inputs";
export const args = {
  type: "object",
  properties: {
    account: { type: "string" },
    calendarId: { type: "string" },
    summary: { type: "string" },
    start: { type: "object", properties: { dateTime: { type: "string" }, date: { type: "string" }, timeZone: { type: "string" } } },
    end: { type: "object", properties: { dateTime: { type: "string" }, date: { type: "string" }, timeZone: { type: "string" } } },
    location: { type: "string" },
    description: { type: "string" },
    attendees: { type: "array", items: { type: "object", required: ["email"], properties: { email: { type: "string" }, optional: { type: "boolean" } } } },
    recurrence: { type: "array", items: { type: "string" } },
    sendUpdates: { type: "string", enum: ["all", "externalOnly", "none"] },
  },
} as const;

type When = { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string };
type Added = { readonly summary: string | null; readonly start: When | null; readonly htmlLink: string };

const day = (when?: When) => when?.date ?? when?.dateTime?.slice(0, 10) ?? "";
const clock = (when?: When) => when?.dateTime?.slice(11, 16) ?? "";
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export default function NewEvent(props: RouteSectionProps<typeof args>) {
  const given = props.params;
  const [summary, setSummary] = createSignal(given.summary ?? "");
  const [allDay, setAllDay] = createSignal(Boolean(given.start?.date));
  const [date, setDate] = createSignal(day(given.start));
  const [starts, setStarts] = createSignal(clock(given.start));
  const [ends, setEnds] = createSignal(clock(given.end));
  const [location, setLocation] = createSignal(given.location ?? "");
  const [notes, setNotes] = createSignal(given.description ?? "");
  const [guests, setGuests] = createSignal((given.attendees ?? []).map(({ email }) => email).join(", "));
  const [tell, setTell] = createSignal(given.sendUpdates === "all");
  const [adding, setAdding] = createSignal(false);
  const [problem, setProblem] = createSignal<Error>();
  const [added, setAdded] = createSignal<Added>();

  const ready = () => summary().trim() !== "" && /^\d{4}-\d{2}-\d{2}$/.test(date()) && (allDay() || /^\d{2}:\d{2}$/.test(starts()));
  const at = (t: string) => ({ dateTime: `${date()}T${t}:00`, ...(given.start?.timeZone ? { timeZone: given.start.timeZone } : {}) });

  const add = action(async function* () {
    setAdding(true);
    setProblem(undefined);
    const emails = guests().split(/[,\s]+/).filter(Boolean);
    try {
      const event = await create_event({
        account: given.account,
        calendarId: given.calendarId,
        summary: summary().trim(),
        start: allDay() ? { date: date() } : at(starts()),
        end: allDay() ? { date: nextDay(date()) } : ends() ? at(ends()) : undefined,
        location: location() || undefined,
        description: notes() || undefined,
        attendees: emails.length > 0 ? emails.map((email) => ({ email })) : undefined,
        recurrence: given.recurrence,
        sendUpdates: tell() && emails.length > 0 ? "all" : "none",
      });
      yield;
      setAdded(event);
    } catch (error) {
      setProblem(error as Error);
    } finally {
      setAdding(false);
    }
  });

  return (
    <Show
      when={added()}
      fallback={
        <Screen heading="New Event" action={<Button disabled={!ready() || adding()} onPress={() => add()}>Add</Button>}>
          <Show when={problem()}>
            {(why) => (
              <Problem
                heading="Couldn't add it"
                text={why()}
                action={
                  ["GOOGLE_ACCOUNT_NOT_SIGNED_IN", "GOOGLE_ACCOUNT_NEEDS_SIGN_IN"].includes(reason((why() as { status?: RpcStatus }).status) ?? "") ? (
                    <Button onPress={() => open("settings#section&app=vault&section=accounts")}>Sign In</Button>
                  ) : undefined
                }
              />
            )}
          </Show>
          <Section>
            <Field label="Title"><Input value={summary()} onChangeText={setSummary} /></Field>
            <Switch label="All day" value={allDay()} onValueChange={setAllDay} />
            <Field label="Date"><Input value={date()} onChangeText={setDate} placeholder="2026-11-25" /></Field>
            <Show when={!allDay()}>
              <>
                <Field label="Starts"><Input value={starts()} onChangeText={setStarts} placeholder="10:00" /></Field>
                <Field label="Ends" hint="An hour later if left out"><Input value={ends()} onChangeText={setEnds} placeholder="11:00" /></Field>
              </>
            </Show>
            <Field label="Location"><Input value={location()} onChangeText={setLocation} /></Field>
            <Field label="Guests" hint="Their email addresses"><Input value={guests()} onChangeText={setGuests} inputMode="email" /></Field>
            <Show when={guests().trim()}>
              <Switch label="Email the guests" value={tell()} onValueChange={setTell} />
            </Show>
            <Field label="Notes"><Textarea value={notes()} onChangeText={setNotes} /></Field>
          </Section>
        </Screen>
      }
    >
      {(event) => (
        <Screen heading="Added" action={<Button onPress={() => leave()}>Done</Button>}>
          <Status heading={event().summary ?? "Event"} text="It's in your calendar." />
          <Metadata>
            <Metadata.Label title="When" text={event().start?.dateTime?.replace("T", " ").slice(0, 16) ?? event().start?.date ?? ""} />
          </Metadata>
          <Button variant="secondary" onPress={() => open(event().htmlLink)}>Open in Google Calendar</Button>
        </Screen>
      )}
    </Show>
  );
}
