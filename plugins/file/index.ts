/// <reference path="../plugin-api.d.ts" />

const MIME_BY_EXTENSION: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", css: "text/css",
  js: "text/javascript", ts: "text/typescript", json: "application/json", toml: "application/toml",
  yaml: "application/yaml", yml: "application/yaml", xml: "application/xml", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic",
  pdf: "application/pdf", zip: "application/zip", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
  mp4: "video/mp4", mov: "video/quicktime",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const MAGIC: [string, string][] = [
  ["\x89PNG", "image/png"], ["\xff\xd8\xff", "image/jpeg"], ["GIF8", "image/gif"], ["%PDF-", "application/pdf"],
];

// The first bytes win over the name, because a name can lie. Office files are zips, so for those the name is all we have.
function detectMime(name: string, base64: string): string {
  const head = atob(base64.slice(0, 24));
  for (const [magic, mime] of MAGIC) if (head.startsWith(magic)) return mime;
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  const extension = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";
  return MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

function isText(mime: string): boolean {
  return mime.startsWith("text/") || mime === "image/svg+xml" || /^application\/(json|toml|yaml|xml)$/.test(mime);
}

function toBase64(text: string): string {
  return new TextEncoder().encode(text).toBase64();
}

function sizeOf(base64: string): number {
  return (base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}

function checkName(name: string): string {
  const clean = name.trim();
  if (!clean || clean === "." || clean === ".." || /[\/\\\x00-\x1f]/.test(clean)) {
    throw new Error("A name can't be empty or have slashes in it.");
  }
  return clean;
}

export default {
  id: "file",
  setup(ctx) {
    async function open(file: Thing): Promise<string> {
      const base64 = await ctx.blobs.get(file.config.blob);
      if (base64 === null) throw new Error(`${file.title} is missing its contents.`);
      return base64;
    }

    async function upload(parent_id: string, name: string, base64: string) {
      const title = checkName(name);
      if (base64.length % 4 || !/^[A-Za-z0-9+\/]*={0,2}$/.test(base64)) throw new Error(`${title} couldn't be saved: its bytes aren't valid base64.`);
      const blob = await ctx.blobs.put(base64);
      return ctx.thing.create({
        type_id: "file",
        parent_id,
        title,
        config: { blob, size: sizeOf(base64), mime: detectMime(title, base64) },
      });
    }

    ctx.thing.register({
      type_id: "file",
      title: "File",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "Open and download", role: "viewer" },
        { permission: "write", title: "Change", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: { blob: { type: "string" }, size: { type: "integer" }, mime: { type: "string" } },
        required: ["blob", "size", "mime"],
      },
      tools: [
        {
          name: "file_read",
          description: "Read a text file. Returns its text and a version to pass to file_write.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            if (!isText(thing.config.mime)) throw new Error(`${thing.title} isn't text. Use file_download.`);
            const bytes = Uint8Array.fromBase64(await open(thing));
            return { text: new TextDecoder().decode(bytes), version: thing.config.blob };
          },
        },
        {
          name: "file_write",
          description: "Replace a file's text. Fails if the file changed since the version you read.",
          permission: "write",
          input_schema: {
            type: "object",
            properties: { text: { type: "string" }, version: { type: "string" } },
            required: ["text", "version"],
          },
          async handler({ text, version }, { call: { thing } }) {
            if (version !== thing.config.blob) throw new Error("This file changed since you read it. Read it again first.");
            const base64 = toBase64(text);
            const blob = await ctx.blobs.put(base64);
            await ctx.thing.update(thing.id, {
              config: { blob, size: sizeOf(base64), mime: detectMime(thing.title, base64) },
            });
            return { version: blob, size: sizeOf(base64) };
          },
        },
        {
          name: "file_download",
          description: "Get a file's bytes as base64. Use offset and length to get a big file in parts.",
          permission: "read",
          input_schema: {
            type: "object",
            properties: { offset: { type: "integer", minimum: 0 }, length: { type: "integer", minimum: 1 } },
          },
          async handler({ offset, length }, { call: { thing } }) {
            const { size, mime } = thing.config;
            const base64 = await open(thing);
            if (offset === undefined && length === undefined) return { base64, size, mime };
            const start = offset ?? 0;
            const part = Uint8Array.fromBase64(base64).slice(start, start + (length ?? size));
            return { base64: part.toBase64(), size, mime };
          },
        },
      ],
      methods: {},
    });

    ctx.thing.register({
      type_id: "folder",
      title: "Folder",
      is_workspace: true,
      leaf: false,
      permissions: [
        { permission: "read", title: "See what's inside", role: "viewer" },
        { permission: "write", title: "Add files", role: "editor" },
      ],
      config_schema: { type: "object", properties: {} },
      tools: [
        {
          name: "folder_list",
          description: "List the files and folders in a folder.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const inside = await ctx.thing.list({ parent_id: thing.id });
            return inside
              .filter((item) => item.type_id === "file" || item.type_id === "folder")
              .map((item) => ({
                id: item.id,
                name: item.title,
                kind: item.type_id,
                size: item.config.size ?? null,
                mime: item.config.mime ?? null,
              }));
          },
        },
        {
          name: "folder_upload",
          description: "Add a file to a folder. Pass text, or base64 for anything else.",
          permission: "write",
          input_schema: {
            type: "object",
            properties: { name: { type: "string" }, text: { type: "string" }, base64: { type: "string" } },
            required: ["name"],
            oneOf: [{ required: ["text"] }, { required: ["base64"] }],
          },
          async handler({ name, text, base64 }, { call: { thing } }) {
            if (text === undefined && base64 === undefined) throw new Error("Pass the file's text, or its bytes as base64.");
            const file = await upload(thing.id, name, base64 ?? toBase64(text));
            return { id: file.id, name: file.title, size: file.config.size, mime: file.config.mime };
          },
        },
        {
          name: "folder_create",
          description: "Make a folder inside this one.",
          permission: "write",
          input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
          async handler({ name }, { call: { thing } }) {
            const folder = await ctx.thing.create({
              type_id: "folder", parent_id: thing.id, title: checkName(name), config: {},
            });
            return { id: folder.id, name: folder.title };
          },
        },
      ],
      methods: {},
    });

    ctx.share.register({
      title: "Save to the One App",
      types: ["*/*"],
      async handler({ items }, { call: { thing } }) {
        const files = [];
        for (const item of items) files.push(await upload(thing.id, item.name, item.base64));
        return { ids: files.map((file) => file.id) };
      },
    });
  },
} satisfies OnePlugin;
