import { Client, type Answer } from "./mcp.ts";
import { at, png, type Corpus, type Step } from "./steps.ts";

export type Played = { app: string; seed: number; answers: { step: number; as: string; tool: string; answer: Answer }[] };

async function resolve(value: any, answers: Answer[], send: (app: string, bytes: Uint8Array, type: string) => Promise<string>): Promise<any> {
  if (Array.isArray(value)) return Promise.all(value.map((item) => resolve(item, answers, send)));
  if (value === null || typeof value !== "object") return value;
  if ("$from" in value) return at(value.path, answers[value.$from]) ?? "<no such answer>";
  if ("$in" in value) return new Date(Date.now() + value.$in * 1000).toISOString();
  if ("$upload" in value) return send(value.$upload.app, await png(value.$upload.png), "image/png");
  return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, inside]) => [key, await resolve(inside, answers, send)])));
}

// Plays a corpus against the network ONE_HOME is a client of, one call after another, as each step's user.
export async function play(corpus: Corpus, bin: string, home: string): Promise<Played> {
  const clients = new Map<string, Client>();
  const client = async ({ as, for: subject }: Step) => {
    const key = `${as}/${subject ?? ""}`;
    if (!clients.has(key)) clients.set(key, await new Client(bin, { ONE_HOME: home, ONE_AS: as, ...(subject && { ONE_SUBJECT: subject }) }).start());
    return clients.get(key)!;
  };
  const answers: Answer[] = [];
  const played: Played = { app: corpus.app, seed: corpus.seed, answers: [] };
  for (const [index, step] of corpus.steps.entries()) {
    const who = await client(step);
    const send = async (app: string, bytes: Uint8Array, type: string) => {
      const target: any = (await who.call("upload", { app })).structuredContent;
      const response = await fetch(target.url, { method: target.method, headers: { ...target.headers, "content-type": type }, body: bytes });
      if (!response.ok) throw new Error(`step ${index}: the upload was refused, ${response.status}`);
      return target.upload;
    };
    const answer = await who.call(step.tool, await resolve(step.args, answers, send));
    answers.push(answer);
    played.answers.push({ step: index, as: step.as, tool: step.tool, answer });
  }
  for (const each of clients.values()) each.stop();
  return played;
}
