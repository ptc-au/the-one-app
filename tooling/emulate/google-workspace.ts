// What Google's emulator (emulate's `google`) has none of, as one more emulator that's asked in its place: Docs, Sheets
// and Slides (`docs.ts`, `sheets.ts`, `slides.ts`), Calendar's events (`calendar.ts`: emulate's can't change one), and
// Gmail's profile with the counts of the mailbox. Each of a user's documents is theirs alone (a call as another user is
// refused, 403), and is a file in their Drive, so google-drive lists it. Who a call is comes from Google's emulator,
// which knows the token. The state is in memory, as emulate's is: it starts empty (but for one event) with each start.
import { defineEmulator } from "emulate";
import calendar, { seed } from "./calendar.ts";
import docs from "./docs.ts";
import sheets from "./sheets.ts";
import slides from "./slides.ts";

export type Context = {
  app: any;
  state: any;
  who: (c: any) => Promise<string | Response>;
  error: (status: number, code: string, message: string) => object;
  google: (c: any, path: string, search?: string, init?: RequestInit) => Promise<Response>;
  drive: (c: any, name: string, mimeType: string) => Promise<string>;
};

const error = (status: number, code: string, message: string) => ({ error: { code: status, status: code, message } });

export default defineEmulator({
  name: "google-workspace",
  state: () => ({ docs: {}, sheets: {}, slides: {}, events: seed() }),
  setup({ app, state }) {
    // Google's emulator, asked as the caller is: with the token it was given.
    const google: Context["google"] = (c, path, search = "", init = {}) =>
      fetch(process.env.GOOGLE_EMULATOR + path + search, {
        ...init,
        headers: { authorization: c.req.raw.headers.get("authorization") ?? "", "content-type": "application/json" },
      });

    // Whose token it is, or the answer Google gives for none.
    const who: Context["who"] = async (c) => {
      const answer = await google(c, "/oauth2/v2/userinfo");
      const found = answer.ok ? await answer.json() : {};
      return found.email ?? c.json(error(401, "UNAUTHENTICATED", "Request had invalid authentication credentials."), 401);
    };

    // A new document is a file in its owner's Drive, whose id it takes.
    const drive: Context["drive"] = async (c, name, mimeType) => {
      const answer = await google(c, "/drive/v3/files", "", { method: "POST", body: JSON.stringify({ name, mimeType }) });
      if (!answer.ok) throw new Error(`Drive made no file for ${name}: ${answer.status}`);
      return (await answer.json()).id;
    };

    const context = { app, state, who, error, google, drive };
    docs(context);
    sheets(context);
    slides(context);
    calendar(context);

    // Gmail's profile: the address, and how many messages and threads the mailbox holds, as the emulator's lists count them.
    app.get("/gmail/v1/users/me/profile", async (c) => {
      const user = await who(c);
      if (user instanceof Response) return user;
      const count = async (what: "messages" | "threads") => {
        let total = 0;
        for (let page = ""; ; ) {
          const answer = await (await google(c, `/gmail/v1/users/me/${what}`, `?maxResults=500&includeSpamTrash=true${page && `&pageToken=${page}`}`)).json();
          total += (answer[what] ?? []).length;
          if (!answer.nextPageToken) return total;
          page = answer.nextPageToken;
        }
      };
      const history = await (await google(c, "/gmail/v1/users/me/history", "?startHistoryId=0")).json().catch(() => ({}));
      return c.json({ emailAddress: user, messagesTotal: await count("messages"), threadsTotal: await count("threads"), historyId: history.historyId ?? "1" });
    });
  },
});
