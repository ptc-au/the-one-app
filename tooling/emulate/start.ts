// Starts the outside services a local network's apps reach, as emulators (https://emulate.dev, Apache-2.0), and
// says where they are in `<folder>/outside.json`, which the network's server reads (`tooling/network.ex`): a request
// to one of `rewrite`'s addresses is sent to its emulator instead, so no app changes. Run by `tooling/network`.
//
//     bun start.ts <folder> <gateway port>
//
// Not emulated: Docs, Sheets and Slides (emulate has none), Pub/Sub's own API (a push is all an app sees of it).
import { createEmulator } from "emulate";
import google from "./google-chat.ts";
import { writeFileSync } from "node:fs";

const [folder, gateway] = process.argv.slice(2);
if (!folder || !gateway) throw new Error("bun start.ts <folder> <gateway port>");

const free = () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = server.port as number;
  server.stop(true);
  return port;
};
const [googlePort, chatPort, githubPort, aiPort] = [free(), free(), free(), free()];
const at = (port: number) => `http://127.0.0.1:${port}`;

// The people of a network being built are owner, alice and bob, who each have a Google account here.
const users = ["owner", "alice", "bob"].map((name) => ({ email: `${name}@example.com`, name: name[0].toUpperCase() + name.slice(1), email_verified: true }));
const client = { client_id: "emulated.apps.googleusercontent.com", client_secret: "GOCSPX-emulated", name: "Google client", redirect_uris: [`http://localhost:${gateway}/vault/callback`] };

const running = [
  await createEmulator({
    service: "google",
    port: googlePort,
    seed: {
      google: {
        users,
        oauth_clients: [client],
        messages: [
          { id: "msg_hello", user_email: "owner@example.com", from: "alice@example.com", to: "owner@example.com", subject: "Lunch on Friday?", body_text: "Are you free for lunch on Friday?", label_ids: ["INBOX", "UNREAD"], date: "2026-11-27T01:00:00.000Z" },
        ],
        calendars: users.map((user) => ({ id: "primary", user_email: user.email, summary: user.email, primary: true, selected: true, time_zone: "UTC" })),
        calendar_events: [{ id: "evt_standup", user_email: "owner@example.com", calendar_id: "primary", summary: "Stand-up", start_date_time: "2026-11-30T09:00:00.000Z", end_date_time: "2026-11-30T09:15:00.000Z" }],
        drive_items: [{ id: "drv_notes", user_email: "owner@example.com", name: "Notes", mime_type: "application/vnd.google-apps.folder", parent_ids: ["root"] }],
      },
    },
  }),
  await createEmulator({ service: "github", port: githubPort }),
  await createEmulator({ service: "ai", port: aiPort }),
  await createEmulator({ service: google, port: chatPort, seed: undefined }),
];

// The address an app calls, and where it goes instead. The longest one that starts a URL is used.
const rewrite = {
  "https://accounts.google.com/o/oauth2/v2/auth": `${at(googlePort)}/o/oauth2/v2/auth`,
  // The service account's token (a Chat app's) is the Chat emulator's; any other grant it hands on to Google's.
  "https://oauth2.googleapis.com/token": `${at(chatPort)}/token`,
  "https://openidconnect.googleapis.com/v1/userinfo": `${at(googlePort)}/oauth2/v2/userinfo`,
  "https://gmail.googleapis.com/": `${at(googlePort)}/`,
  "https://gmail.googleapis.com/gmail/v1/users/me/profile": `${at(chatPort)}/gmail/v1/users/me/profile`,
  // Google's emulator leaves out the time zone an events list says: Calendar goes by the one that adds it.
  "https://www.googleapis.com/calendar/": `${at(chatPort)}/calendar/`,
  "https://www.googleapis.com/drive/": `${at(googlePort)}/drive/`,
  "https://www.googleapis.com/upload/drive/": `${at(googlePort)}/upload/drive/`,
  "https://chat.googleapis.com/": `${at(chatPort)}/`,
  "https://workspaceevents.googleapis.com/": `${at(chatPort)}/`,
  "https://api.github.com/": `${at(githubPort)}/`,
  "https://api.openai.com/": `${at(aiPort)}/`,
  "https://api.anthropic.com/": `${at(aiPort)}/`,
};
const emulators = { google: at(googlePort), "google-chat": at(chatPort), github: at(githubPort), ai: at(aiPort) };
// Where Google's token endpoint hands a grant it isn't the Chat emulator's.
process.env.GOOGLE_EMULATOR = at(googlePort);

writeFileSync(`${folder}/outside.json`, JSON.stringify({ rewrite, emulators }, null, 2));
console.log(`READY ${JSON.stringify(emulators)}`);

const stop = async () => {
  await Promise.all(running.map((emulator) => emulator.close()));
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
