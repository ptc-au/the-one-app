// Google Calendar's corpus, against the emulated Google a local network has (`tooling/network google`), which has no
// events: a journey that makes events as the owner and alice, reads them back, changes and deletes them, and the errors
// for calendars and events that aren't there, then calls made from every tool's schema.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const events: unknown[] = ["evt_missing"];
  const week = { timeMin: "2026-12-07T00:00:00Z", timeMax: "2026-12-14T00:00:00Z" };

  b.add("owner", "google-calendar_calendars");
  b.add("owner", "google-calendar_calendars", { account: "owner@example.com" });
  b.add("owner", "google-calendar_calendars", { account: "nobody@example.com" });
  b.add("owner", "google-calendar_events", week);
  b.add("owner", "google-calendar_events");

  // Adding.
  const dentist = b.add("owner", "google-calendar_create_event", { summary: "Dentist", start: { dateTime: "2026-12-08T09:30:00+11:00" } });
  const lunch = b.add("owner", "google-calendar_create_event", {
    summary: "Lunch",
    start: { dateTime: "2026-12-09T12:00:00", timeZone: "Australia/Sydney" },
    end: { dateTime: "2026-12-09T13:00:00", timeZone: "Australia/Sydney" },
    location: "The cafe",
    description: "Catch up.",
    attendees: [{ email: "alice@example.com" }, { email: "bob@example.com", optional: true }],
    sendUpdates: "none",
  });
  const holiday = b.add("owner", "google-calendar_create_event", { summary: "Holiday", start: { date: "2026-12-10" } });
  const standup = b.add("owner", "google-calendar_create_event", { summary: "Standup", start: { dateTime: "2026-12-07T09:00:00" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3"] });
  const aliceEvent = b.add("alice", "google-calendar_create_event", { summary: "Alice's run", start: { dateTime: "2026-12-08T06:00:00Z" }, end: { dateTime: "2026-12-08T07:00:00Z" } });
  events.push(from(dentist, "structuredContent.id"), from(lunch, "structuredContent.id"), from(holiday, "structuredContent.id"), from(standup, "structuredContent.id"));

  // Reading it back.
  const listed = b.add("owner", "google-calendar_events", week);
  b.add("owner", "google-calendar_events", { ...week, q: "Lunch" });
  b.add("owner", "google-calendar_events", { ...week, maxResults: 1 });
  b.add("owner", "google-calendar_events", { ...week, maxResults: 1, pageToken: from(listed, "structuredContent.nextPageToken") });
  b.add("owner", "google-calendar_events", { calendarId: "primary", timeMin: "2026-12-08", timeMax: "2026-12-09" });
  b.add("owner", "google-calendar_events", { q: "nothing matches this", ...week });
  b.add("owner", "google-calendar_events", { timeMin: "not a time" });
  b.add("owner", "google-calendar_events", { calendarId: "nobody@example.com", ...week });
  b.add("owner", "google-calendar_event", { eventId: from(dentist, "structuredContent.id") });
  b.add("owner", "google-calendar_event", { eventId: from(lunch, "structuredContent.id"), calendarId: "primary" });
  b.add("owner", "google-calendar_event", { eventId: from(standup, "structuredContent.id") });
  b.add("owner", "google-calendar_event", { eventId: "evt_missing" });
  b.add("owner", "google-calendar_event", { eventId: from(dentist, "structuredContent.id"), calendarId: "nobody@example.com" });
  b.add("owner", "google-calendar_event", {});
  b.add("alice", "google-calendar_events", week);
  b.add("alice", "google-calendar_event", { eventId: from(aliceEvent, "structuredContent.id") });
  b.add("alice", "google-calendar_event", { eventId: from(dentist, "structuredContent.id") });
  b.add("bob", "google-calendar_events", week);
  b.add("bob", "google-calendar_event", { eventId: from(lunch, "structuredContent.id") });

  // The screen for a new event, which only reads its inputs.
  b.add("owner", "google-calendar_events_new");
  b.add("owner", "google-calendar_events_new", { summary: "Prefilled", start: { dateTime: "2026-12-11T10:00:00" }, location: "Room 2", attendees: [{ email: "alice@example.com" }] });
  b.add("alice", "google-calendar_events_new", { calendarId: "primary", start: { date: "2026-12-12" }, sendUpdates: "none" });

  // Changing and deleting.
  b.add("owner", "google-calendar_update_event", { eventId: from(dentist, "structuredContent.id"), summary: "Dentist (moved)", start: { dateTime: "2026-12-08T10:30:00+11:00" } });
  b.add("owner", "google-calendar_update_event", { eventId: from(lunch, "structuredContent.id"), location: "The park", attendees: [{ email: "alice@example.com" }] });
  b.add("owner", "google-calendar_update_event", { eventId: from(holiday, "structuredContent.id"), end: { date: "2026-12-12" } });
  b.add("owner", "google-calendar_update_event", { eventId: from(standup, "structuredContent.id"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2"] });
  b.add("owner", "google-calendar_update_event", { eventId: "evt_missing", summary: "Nothing" });
  b.add("owner", "google-calendar_update_event", { eventId: from(dentist, "structuredContent.id"), start: { dateTime: "garbage" } });
  b.add("owner", "google-calendar_update_event", { summary: "No id" });
  b.add("alice", "google-calendar_update_event", { eventId: from(dentist, "structuredContent.id"), summary: "Alice can't" });
  b.add("owner", "google-calendar_event", { eventId: from(dentist, "structuredContent.id") });
  b.add("owner", "google-calendar_events", week);
  b.add("owner", "google-calendar_delete_event", { eventId: from(holiday, "structuredContent.id") });
  b.add("owner", "google-calendar_delete_event", { eventId: from(holiday, "structuredContent.id") });
  b.add("owner", "google-calendar_event", { eventId: from(holiday, "structuredContent.id") });
  b.add("owner", "google-calendar_delete_event", { eventId: "evt_missing" });
  b.add("owner", "google-calendar_delete_event", { eventId: from(lunch, "structuredContent.id"), sendUpdates: "none" });
  b.add("alice", "google-calendar_delete_event", { eventId: from(aliceEvent, "structuredContent.id") });
  b.add("alice", "google-calendar_delete_event", { eventId: from(standup, "structuredContent.id") });
  b.add("owner", "google-calendar_events", week);

  // Errors on adding.
  b.add("owner", "google-calendar_create_event", { start: { dateTime: "2026-12-08T09:30:00Z" } });
  b.add("owner", "google-calendar_create_event", { summary: "No start" });
  b.add("owner", "google-calendar_create_event", { summary: "Bad time", start: { dateTime: "yesterday" } });
  b.add("owner", "google-calendar_create_event", { summary: "Bad zone", start: { dateTime: "2026-12-08T09:30:00", timeZone: "Mars/Base" } });
  b.add("owner", "google-calendar_create_event", { summary: "Nobody's", calendarId: "nobody@example.com", start: { date: "2026-12-10" } });
  b.add("owner", "google-calendar_create_event", { summary: "Wrong calendar", account: "nobody@example.com", start: { date: "2026-12-10" } });
  b.add("owner", "google-calendar_create_event", { summary: "Ends first", start: { dateTime: "2026-12-08T10:00:00Z" }, end: { dateTime: "2026-12-08T09:00:00Z" } });

  const counts = shares(weights, tools.map((tool) => tool.name), 60, 4);
  const time = () => ({ dateTime: `2026-12-${String(b.int(7, 20)).padStart(2, "0")}T${String(b.int(8, 17)).padStart(2, "0")}:00:00Z` });
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "eventId") return b.chance(0.2) ? "evt_missing" : b.pick(events);
    if (name === "account") return b.chance(0.8) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    if (name === "calendarId") return b.chance(0.8) ? skip : b.pick(["primary", "alice@example.com", "nobody@example.com"]);
    if (name === "start" || name === "end") return time();
    if (name === "timeMin") return "2026-12-07T00:00:00Z";
    if (name === "timeMax") return "2026-12-21T00:00:00Z";
    if (name === "summary") return sentence(b, 2);
    if (name === "q") return b.pick(["Lunch", "Dentist", "nothing"]);
    if (name === "maxResults") return b.int(1, 5);
    if (name === "pageToken") return skip;
    if (name === "sendUpdates") return "none";
    if (name === "attendees") return [{ email: b.pick(["alice@example.com", "bob@example.com"]) }];
    if (name === "recurrence") return ["RRULE:FREQ=DAILY;COUNT=2"];
    return undefined;
  });
  return b.corpus();
}
