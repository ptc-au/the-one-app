// A client of a network as one user, over the MCP the `one` CLI speaks on stdio (`one mcp`): the same calls an agent
// makes. One child per (user, subject), and calls go one at a time, so a corpus plays in its order.
import { spawn, type ChildProcess } from "node:child_process";

// Who's calling, as an MCP client says it: over HTTP, with each call, where no session keeps what `initialize` said.
const CLIENT = { name: "same-answers", version: "0" };

export type Answer = { error?: unknown; isError?: boolean; structuredContent?: unknown; text?: string; page?: unknown };

export class Client {
  child!: ChildProcess;
  next = 1;
  waiting = new Map<number, (message: any) => void>();
  constructor(bin: string, env: Record<string, string>) {
    this.child = spawn(bin, ["mcp"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    let buffer = "";
    this.child.stdout!.on("data", (data) => {
      buffer += data;
      for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        this.waiting.get(message.id)?.(message);
        this.waiting.delete(message.id);
      }
    });
  }
  // Over HTTP instead, to a server that answers MCP's JSON-RPC for a network being built, which takes the user as
  // `_meta.as` (the V8 runtime's `serve`): `url` is its `/mcp`.
  static http(url: string, as: string, subject?: string): Client {
    const client = Object.create(Client.prototype) as Client;
    client.request = async (method, params: any = {}) => {
      const body = { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { ...params._meta, as, ...(subject && { subject }), "io.modelcontextprotocol/clientInfo": CLIENT } } };
      // As long as a call over the CLI is waited for (`request`), so one that hangs is an answer, not the end of the play.
      const signal = AbortSignal.timeout(120_000);
      const answer = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
      return answer.json();
    };
    client.start = async () => client;
    client.stop = () => {};
    return client;
  }
  request(method: string, params?: unknown): Promise<any> {
    const id = this.next++;
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} took over 2 minutes`)), 120_000);
      this.waiting.set(id, (message) => (clearTimeout(timer), resolve(message)));
    });
  }
  async start() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT });
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return this;
  }
  async tools(): Promise<any[]> {
    return (await this.request("tools/list")).result.tools;
  }
  // What an app answers to a call. `_meta.session` (revision counters) and `_meta.server` (a hash) are the network's
  // own bookkeeping, not the app's answer: they are left out.
  async call(name: string, args: unknown): Promise<Answer> {
    // A name with a slash is a method of MCP's own (`events/poll`, `tasks/get`), asked as it is: its result is the answer.
    if (name.includes("/")) {
      const message = await this.request(name, args);
      return message.error ? { error: message.error } : { structuredContent: message.result };
    }
    const message = await this.request("tools/call", { name, arguments: args });
    if (message.error) return { error: message.error };
    const { content, structuredContent, isError, _meta } = message.result;
    const { session: _s, server: _v, ...page } = _meta ?? {};
    const text = (content ?? []).map((part: any) => part.text ?? `<${part.type}>`).join("\n");
    return { ...(isError && { isError }), ...(structuredContent !== undefined ? { structuredContent } : { text }), ...(isError && structuredContent !== undefined && { text }), page };
  }
  stop() {
    this.child.kill();
  }
}
