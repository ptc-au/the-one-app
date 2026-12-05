// Images: photos and PDF pages made small, cropped and drawn on, for an app that requires it. It has no tools: an app
// imports its functions and they run in that app, the raster code (`../raster`, Rust built as WebAssembly) off the
// scheduler's threads in a Worker.
//
//   import { render } from "../../../images/v8/server/index.ts";
//   const { data, width, height } = await render(photo, { max: 1600 });
//
// `raster.wasm` is built by the deploy: `cargo build -p raster-wasm --target wasm32-unknown-unknown --profile web`,
// then `wasm-opt -Oz --all-features --strip-debug` into this folder.
import { defineApp, RefusedError } from "one";
import type { Answer, Request } from "./raster.worker.ts";

export const app = defineApp({
  name: "images",
  title: "Images",
  subtitle: "Photos and PDF pages, made small",
  about: "Opens photos and the pages of PDFs for the apps that need them smaller, cropped or joined.",
  category: "Admin",
  icon: "icon.svg",
});

export interface RenderOptions {
  /** A PDF's page, from 0. */
  readonly page?: number;
  /** A PDF page's long side in pixels, before it's cropped (1600). */
  readonly render?: number;
  /** What to keep, `[left, top, right, bottom]` as fractions of the picture from its top left. */
  readonly crop?: readonly number[];
  /** The long side it's made smaller to; only ever smaller unless `enlarge`. */
  readonly max?: number;
  /** Made bigger to `max` too. */
  readonly enlarge?: boolean;
  /** JPEG quality (85). */
  readonly quality?: number;
  /** Rectangles, as `crop` is, drawn over in dark grey before it's cropped. */
  readonly cover?: readonly (readonly number[])[];
}

const DEFAULTS = { page: 0, render: 1600, crop: [], max: 0, enlarge: false, quality: 85, cover: [] };

async function ask(request: Request): Promise<Extract<Answer, { ok: true }>> {
  const worker = new Worker(new URL("./raster.worker.ts", import.meta.url), { type: "module" });
  try {
    const answer = await new Promise<Answer>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<Answer>) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(event.message));
      worker.postMessage(request);
    });
    if (!answer.ok) throw new RefusedError(answer.why);
    return answer;
  } finally {
    worker.terminate();
  }
}

/**
 * A photo (JPEG, PNG or WebP, turned upright as its camera recorded) or a page of a PDF (`page`, drawn with its long
 * side `render` pixels) as a JPEG, cropped, drawn over and made smaller as `options` say.
 */
export async function render(file: Uint8Array, options: RenderOptions = {}) {
  const { data, width, height } = await ask({ call: "render", file, options: { ...DEFAULTS, ...options } });
  return { data, width, height };
}

/** A PDF's pages, each whether it's typed: it shows text, not only a scan. */
export async function pdf(file: Uint8Array): Promise<boolean[]> {
  return Array.from((await ask({ call: "pdf", file })).data, (typed) => typed === 1);
}

// A JPEG's size and whether it's grey, from its frame header.
function frame(jpeg: Uint8Array): { width: number; height: number; gray: boolean } {
  if (jpeg[0] === 0xff && jpeg[1] === 0xd8) {
    for (let at = 2; at + 4 <= jpeg.length; ) {
      if (jpeg[at] !== 0xff) break;
      const marker = jpeg[at + 1]!;
      const size = (jpeg[at + 2]! << 8) | jpeg[at + 3]!;
      if (marker >= 0xc0 && marker <= 0xc2) {
        return {
          height: (jpeg[at + 5]! << 8) | jpeg[at + 6]!,
          width: (jpeg[at + 7]! << 8) | jpeg[at + 8]!,
          gray: jpeg[at + 9] === 1,
        };
      }
      if (size < 2) break;
      at += 2 + size;
    }
  }
  throw new RefusedError("Only photos can be joined.");
}

/** JPEGs as one PDF, a page each, A4 wide and as tall as its photo. */
export function pdfOf(photos: readonly Uint8Array[]): Uint8Array {
  const text = new TextEncoder();
  const frames = photos.map(frame);
  const objects: [number, (Uint8Array | string)[]][] = [];
  photos.forEach((photo, i) => {
    const n = 3 + i * 3;
    const { width, height, gray } = frames[i]!;
    const h = Math.round((595 * height) / width);
    const draw = `q 595 0 0 ${h} 0 0 cm /P Do Q`;
    objects.push(
      [n, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 ${h}] /Resources << /XObject << /P ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`]],
      [n + 1, [`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`]],
      [
        n + 2,
        [
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${gray ? "DeviceGray" : "DeviceRGB"} /BitsPerComponent 8 /Filter /DCTDecode /Length ${photo.length} >>\nstream\n`,
          photo,
          "\nendstream",
        ],
      ],
    );
  });
  const kids = photos.map((_, i) => `${3 + i * 3} 0 R`).join(" ");
  const body: [number, (Uint8Array | string)[]][] = [
    [1, ["<< /Type /Catalog /Pages 2 0 R >>"]],
    [2, [`<< /Type /Pages /Kids [${kids}] /Count ${photos.length} >>`]],
    ...objects,
  ];
  const parts: Uint8Array[] = [text.encode("%PDF-1.4\n")];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  for (const [n, content] of body) {
    const object = [`${n} 0 obj\n`, ...content, "\nendobj\n"].map((p) => (typeof p === "string" ? text.encode(p) : p));
    offsets.push(at);
    for (const piece of object) {
      parts.push(piece);
      at += piece.length;
    }
  }
  const table = offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  const count = offsets.length + 1;
  parts.push(text.encode(`xref\n0 ${count}\n0000000000 65535 f \n${table}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let to = 0;
  for (const piece of parts) {
    out.set(piece, to);
    to += piece.length;
  }
  return out;
}
