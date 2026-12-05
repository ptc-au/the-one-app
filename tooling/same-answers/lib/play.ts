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
export async function play(corpus: Corpus, bin: string, home: string, url?: string): Promise<Played> {
  const clients = new Map<string, Client>();
  const client = async ({ as, for: subject }: Step) => {
    const key = `${as}/${subject ?? ""}`;
    if (!clients.has(key)) clients.set(key, url ? Client.http(url, as, subject) : await new Client(bin, { ONE_HOME: home, ONE_AS: as, ...(subject && { ONE_SUBJECT: subject }) }).start());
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
    if (step.commit) {
      const { execFileSync } = await import("node:child_process");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(`${step.commit.repo}/NEWER-${index}.md`, `step ${index}\n`);
      const git = (...args: string[]) => execFileSync("git", ["-C", step.commit!.repo, "-c", "user.name=a", "-c", "user.email=a@a", ...args]);
      git("add", "-A");
      git("commit", "--quiet", "-m", `newer ${index}`);
    }
    const args = await resolve(step.args, answers, send);
    // A call that never answers is the step's answer, and the play goes on.
    let answer = await who.call(step.tool, args).catch((e: Error) => ({ error: e.message }) as unknown as Answer);
    for (let tries = 0; step.until && at(step.until.path, answer) === step.until.isNot; tries++) {
      if (tries === 120) throw new Error(`step ${index}: ${step.until.path} was still ${JSON.stringify(step.until.isNot)} after a minute`);
      await new Promise((done) => setTimeout(done, 500));
      answer = await who.call(step.tool, args);
    }
    for (let tries = 0; step.wait; tries++) {
      const waited = await who.call(step.wait.tool, step.wait.args);
      if (at(step.wait.path, waited) === step.wait.is) break;
      if (tries === 120) throw new Error(`step ${index}: ${step.wait.path} was still ${JSON.stringify(at(step.wait.path, waited))} after a minute`);
      await new Promise((done) => setTimeout(done, 500));
    }
    answers.push(answer);
    played.answers.push({ step: index, as: step.as, tool: step.tool, answer });
  }
  for (const each of clients.values()) each.stop();
  return played;
}
