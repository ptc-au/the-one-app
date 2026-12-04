// Which posts have every word of a query, ignoring case: in JavaScript, or in WebAssembly (`search/`, built from Rust)
// when it's handed the module.

export function search(bodies: string[], query: string, module?: WebAssembly.Module): number[] {
  const words = query.toLowerCase().split(" ").filter((w) => w.length > 0);
  if (!module) {
    const found: number[] = [];
    bodies.forEach((body, i) => {
      const lower = body.toLowerCase();
      if (words.every((w) => lower.includes(w))) found.push(i);
    });
    return found;
  }
  const encoder = new TextEncoder();
  const posts = encoder.encode(bodies.join("\0"));
  const q = encoder.encode(words.join(" "));
  const exports = new WebAssembly.Instance(module).exports as {
    memory: WebAssembly.Memory;
    base: () => number;
    search: (posts: number, postsLen: number, query: number, queryLen: number, out: number) => number;
  };
  const base = exports.base();
  const out = Math.ceil((base + posts.length + q.length) / 4) * 4;
  const end = out + 4 * bodies.length;
  const grow = Math.ceil((end - exports.memory.buffer.byteLength) / 65536);
  if (grow > 0) exports.memory.grow(grow);
  new Uint8Array(exports.memory.buffer, base, posts.length).set(posts);
  new Uint8Array(exports.memory.buffer, base + posts.length, q.length).set(q);
  const n = exports.search(base, posts.length, base + posts.length, q.length, out);
  return Array.from(new Uint32Array(exports.memory.buffer, out, n));
}
