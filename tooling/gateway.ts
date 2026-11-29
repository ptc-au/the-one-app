// A local network's address, which forwards every connection to its edge, so the edge can go away for a while as it
// does while it's deployed (`tooling/network gap`): a deploy resets the connections it holds, and refuses new ones
// until the new version answers. Started by `tooling/network`.
//
//     bun gateway.ts <port> <edge's port> <folder>
//
// SIGUSR1 starts a gap as long as the seconds `<folder>/gap` says: every connection is reset, and a new one is
// refused (nothing listens), until it's over. Bytes are passed on as they are, so a WebSocket (the relay) goes through.
import { readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";

const [port, edge, folder] = process.argv.slice(2);
if (!port || !edge || !folder) throw new Error("bun gateway.ts <port> <edge's port> <folder>");

const open = new Set<Socket>();

// What's read on one side is written to the other, as fast as the other takes it: `pipe` waits for a side that's slow
// to read, where `Bun.listen`'s `write` drops what its socket's buffer couldn't take, and a response of megabytes
// (an app's native code) that a busy server read slowly lost its end.
const listen = (hostname: string) =>
  createServer((client) => {
    const upstream = connect({ host: hostname === "::1" ? "::1" : "127.0.0.1", port: Number(edge) });
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      open.add(socket);
      socket.on("close", () => {
        open.delete(socket);
        peer.end();
      });
      socket.on("error", () => socket.destroy());
    }
    client.pipe(upstream);
    upstream.pipe(client);
  }).listen(Number(port), hostname);

let listeners = [listen("127.0.0.1"), listen("::1")];
console.log(`READY ${port} -> ${edge}`);

process.on("SIGUSR1", () => {
  const seconds = Number(readFileSync(`${folder}/gap`, "utf8"));
  console.log(`gap of ${seconds} s: connections reset, new ones refused`);
  for (const listener of listeners) listener.close();
  for (const socket of open) socket.resetAndDestroy();
  setTimeout(() => {
    listeners = [listen("127.0.0.1"), listen("::1")];
    console.log("the gap is over");
  }, seconds * 1000);
});
const stop = () => process.exit(0);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
