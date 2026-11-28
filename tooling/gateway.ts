// A local network's address, which forwards every connection to its edge, so the edge can go away for a while as it
// does while it's deployed (`tooling/network gap`): a deploy resets the connections it holds, and refuses new ones
// until the new version answers. Started by `tooling/network`.
//
//     bun gateway.ts <port> <edge's port> <folder>
//
// SIGUSR1 starts a gap as long as the seconds `<folder>/gap` says: every connection is reset, and a new one is
// refused (nothing listens), until it's over. Bytes are passed on as they are, so a WebSocket (the relay) goes through.
import { readFileSync } from "node:fs";
import type { Socket } from "bun";

const [port, edge, folder] = process.argv.slice(2);
if (!port || !edge || !folder) throw new Error("bun gateway.ts <port> <edge's port> <folder>");

type Pair = { peer?: Socket<Pair>; queued: Uint8Array[] };
const open = new Set<Socket<Pair>>();

// What's read on one side is written to the other, held until the other side is connected.
const side = {
  data(socket: Socket<Pair>, data: Buffer) {
    const peer = socket.data.peer;
    if (peer) peer.write(data);
    else socket.data.queued.push(data);
  },
  close(socket: Socket<Pair>) {
    open.delete(socket);
    socket.data.peer?.end();
  },
  error(socket: Socket<Pair>) {
    socket.end();
  },
};

const listen = (hostname: string) =>
  Bun.listen<Pair>({
    hostname,
    port: Number(port),
    socket: {
      ...side,
      async open(socket) {
        open.add(socket);
        socket.data = { queued: [] };
        try {
          const upstream = await Bun.connect<Pair>({
            hostname: hostname === "::1" ? "::1" : "127.0.0.1",
            port: Number(edge),
            data: { peer: socket, queued: [] },
            socket: { ...side, open: (it) => open.add(it) },
          });
          socket.data.peer = upstream;
          for (const data of socket.data.queued) upstream.write(data);
          socket.data.queued = [];
        } catch {
          socket.end();
        }
      },
    },
  });

let listeners = [listen("127.0.0.1"), listen("::1")];
console.log(`READY ${port} -> ${edge}`);

process.on("SIGUSR1", () => {
  const seconds = Number(readFileSync(`${folder}/gap`, "utf8"));
  console.log(`gap of ${seconds} s: connections reset, new ones refused`);
  for (const listener of listeners) listener.stop(true);
  for (const socket of open) socket.terminate();
  open.clear();
  setTimeout(() => {
    listeners = [listen("127.0.0.1"), listen("::1")];
    console.log("the gap is over");
  }, seconds * 1000);
});
const stop = () => process.exit(0);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
