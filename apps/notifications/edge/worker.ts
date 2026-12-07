// Notifications' edge function. A server acting for the network asks it to wake phones and browsers
// (`/notifications/send`) with what it encrypted to each, which this can't read either, and it does, through the push services whose keys only it holds (`senders.ts`). A browser
// asks it for the key it subscribes with (`/notifications/key`).
import { problem } from "../../../core/edge/status.ts";
import { send, type Device, type Keys } from "./senders.ts";

/** Its bindings: who the network's own are (the edge's `Network` entrypoint, given to every app's part), and its keys. */
interface NotificationsEnv extends Keys {
  NETWORK: {
    verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
    servers(): Promise<string[]>;
  };
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/notifications/key" && request.method === "GET") return Response.json({ vapid: env.VAPID_PUBLIC_KEY ?? null });
    if (pathname !== "/notifications/send" || request.method !== "POST") {
      return problem(404, "Notifications are sent at /notifications/send");
    }
    const body = await request.text();
    if (request.headers.get("one-internal-edge") !== "1") {
      const server = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
      if (!server || !(await env.NETWORK.servers()).includes(server)) {
        return problem(403, "Only a server acting for the network sends notifications");
      }
    }
    const { devices }: { devices: Device[] } = JSON.parse(body);
    return Response.json(await send(env, devices));
  },
} satisfies ExportedHandler<NotificationsEnv>;
