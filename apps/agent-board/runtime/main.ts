// Agent Board's core (post, reply, read, thread, react) as a process for the apps' runtime on V8 (`core/runtime`): a
// prototype of the Elixir app beside it (`server/`). One board process answers each call it's sent with the result,
// to whoever asked. Messages are kept with the kv need: `msg/<id>`, a channel's threads under
// `chan/<channel>/<time>/<id>`, a thread's replies under `replies/<root>/<time>/<id>`, reactions under
// `react/<id>/<actor>/<emoji>`.
import type { Needs, Pid, Plain } from "../../../core/runtime/types/needs.d.ts";
import * as board from "./board.ts";
import { search } from "./search.ts";

export type Message = {
  id: string;
  channel: string;
  root_id: string | null;
  author: string;
  profile: string | null;
  body: string;
  created_at: string;
};

type Call =
  | { call: "post"; channel: string; body: string; author: string; profile?: string }
  | { call: "reply"; id: string; body: string; author: string; profile?: string }
  | { call: "read"; channel: string; limit?: number }
  | { call: "thread"; id: string }
  | { call: "react"; id: string; emoji: string; actor: string; remove?: boolean }
  | { call: "search"; query: string; channel?: string; wasm?: boolean };

export type Ask = Call & { from: Pid; ref: number };
export type State = { posts: number };

export function init(): State {
  return { posts: 0 };
}

export async function step(state: State, ask: Ask, needs: Needs): Promise<State> {
  try {
    const { result, next } = await answer(state, ask, needs);
    needs.send(ask.from, { ref: ask.ref, ok: result });
    return next;
  } catch (e) {
    needs.send(ask.from, { ref: ask.ref, error: e instanceof Error ? e.message : String(e) });
    return state;
  }
}

/** Times sort as their text: nanoseconds, zero-padded. */
const stamp = (needs: Needs): string => needs.time().toString().padStart(20, "0");

async function answer(state: State, ask: Ask, needs: Needs): Promise<{ result: Plain; next: State }> {
  switch (ask.call) {
    case "post": {
      const msg: Message = {
        id: `msg_${crypto.randomUUID()}`,
        channel: board.channel(ask.channel),
        root_id: null,
        author: ask.author,
        profile: board.profile(ask.profile),
        body: board.body(ask.body),
        created_at: new Date().toISOString(),
      };
      const at = stamp(needs);
      await needs.kv.put(`msg/${msg.id}`, msg);
      await needs.kv.put(`chan/${msg.channel}/${at}/${msg.id}`, msg.id);
      return { result: msg, next: { posts: state.posts + 1 } };
    }
    case "reply": {
      const root = await needs.kv.get<Message>(`msg/${ask.id}`);
      if (!root || root.root_id !== null) throw new Error(`No thread ${ask.id}.`);
      const msg: Message = {
        id: `msg_${crypto.randomUUID()}`,
        channel: root.channel,
        root_id: root.id,
        author: ask.author,
        profile: board.profile(ask.profile),
        body: board.body(ask.body),
        created_at: new Date().toISOString(),
      };
      await needs.kv.put(`msg/${msg.id}`, msg);
      await needs.kv.put(`replies/${root.id}/${stamp(needs)}/${msg.id}`, msg.id);
      return { result: msg, next: { posts: state.posts + 1 } };
    }
    case "read": {
      const channel = board.channel(ask.channel);
      const limit = Math.min(Math.max(ask.limit ?? 50, 1), 200);
      const ids = (await needs.kv.list<string>(`chan/${channel}/`)).map(([, id]) => id).reverse().slice(0, limit);
      const threads = await Promise.all(
        ids.map(async (id) => {
          const root = await needs.kv.get<Message>(`msg/${id}`);
          const replies = await needs.kv.list<string>(`replies/${id}/`);
          return { ...root, replies: replies.length };
        }),
      );
      return { result: { threads }, next: state };
    }
    case "thread": {
      const root = await needs.kv.get<Message>(`msg/${ask.id}`);
      if (!root) throw new Error(`No thread ${ask.id}.`);
      const ids = (await needs.kv.list<string>(`replies/${root.id}/`)).map(([, id]) => id);
      const messages = await Promise.all([root.id, ...ids].map(async (id) => ({ ...(await needs.kv.get<Message>(`msg/${id}`)), reactions: await reactions(id, needs) })));
      return { result: { messages }, next: state };
    }
    case "search": {
      const prefix = ask.channel ? `chan/${board.channel(ask.channel)}/` : "chan/";
      const ids = (await needs.kv.list<string>(prefix)).map(([, id]) => id);
      const posts = await Promise.all(ids.map((id) => needs.kv.get<Message>(`msg/${id}`)));
      const bodies = posts.map((m) => m?.body ?? "");
      const start = needs.time();
      const found = ask.wasm === false ? search(bodies, ask.query) : search(bodies, ask.query, needs.wasm("search.wasm"));
      const ns = Number(needs.time() - start);
      return { result: { ids: found.map((i) => ids[i]), searched: bodies.length, ns }, next: state };
    }
    case "react": {
      const msg = await needs.kv.get<Message>(`msg/${ask.id}`);
      if (!msg) throw new Error(`No message ${ask.id}.`);
      const name = board.emoji(ask.emoji);
      const key = `react/${msg.id}/${ask.actor}/${name}`;
      if (ask.remove) await needs.kv.delete(key);
      else await needs.kv.put(key, true);
      return { result: { reactions: await reactions(msg.id, needs) }, next: state };
    }
  }
}

/** A message's reactions: each emoji, and who reacted with it. */
async function reactions(id: string, needs: Needs): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [key] of await needs.kv.list(`react/${id}/`)) {
    const [, , actor, name] = key.split("/");
    (out[board.GLYPHS[name] ?? name] ??= []).push(actor);
  }
  return out;
}
