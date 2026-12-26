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

// A file made outside this plugin can have any `mime` in its config, or none.
function isText(mime: unknown): boolean {
  return typeof mime === "string" && (mime.startsWith("text/") || mime === "image/svg+xml" || /^application\/(json|toml|yaml|xml)$/.test(mime));
}

// The type of something we know is text, whatever its name says. Otherwise file_read would refuse it.
function textMime(name: string, base64: string): string {
  const mime = detectMime(name, base64);
  return isText(mime) ? mime : "text/plain";
}

// A file somebody just made has no contents yet, and counts as empty text.
function isEmpty(file: Thing): boolean {
  return !file.config.blob;
}

function mimeOf(file: Thing): any {
  return isEmpty(file) ? textMime(file.title, "") : file.config.mime;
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
  async setup(ctx) {
    // Anyone who can edit a file can put any blob id in its config. So this keeps which contents each file was really
    // given, and a file never opens another one's.
    await ctx.db.exec("CREATE TABLE IF NOT EXISTS contents (thing_id TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (thing_id, blob))");
    await ctx.db.exec("CREATE TABLE IF NOT EXISTS adopted (id INTEGER PRIMARY KEY)");

    const own = (thing_id: string, blob: string) => ctx.db.exec("INSERT OR IGNORE INTO contents (thing_id, blob) VALUES (?, ?)", [thing_id, blob]);

    // Files from before that table keep the contents they have. It's a job because a plugin can't use its own Things
    // until setup is done. Its row in `adopted` comes last, so a job that was cut short runs again.
    ctx.jobs.on("file.adopt", async () => {
      for (const file of await ctx.thing.list({ type_id: "file" })) {
        if (typeof file.config.blob === "string") await own(file.id, file.config.blob);
      }
      await ctx.db.exec("INSERT OR IGNORE INTO adopted (id) VALUES (1)");
    });
    if (!(await ctx.db.query("SELECT id FROM adopted")).length) await ctx.jobs.schedule({ name: "file.adopt", key: "all", at: Date.now(), payload: null });

    async function open(file: Thing): Promise<string> {
      if (isEmpty(file)) return "";
      const [owned] = await ctx.db.query("SELECT 1 FROM contents WHERE thing_id = ? AND blob = ?", [file.id, file.config.blob]);
      if (!owned) throw new Error(`${file.title} can't be opened: its contents weren't saved with file_write or folder_upload.`);
      const base64 = await ctx.blobs.get(file.config.blob);
      if (base64 === null) throw new Error(`${file.title} is missing its contents.`);
      return base64;
    }

    async function upload(parent_id: string, name: string, base64: string, guess = detectMime) {
      const title = checkName(name);
      if (base64.length % 4 || !/^[A-Za-z0-9+\/]*={0,2}$/.test(base64)) throw new Error(`${title} couldn't be saved: its bytes aren't valid base64.`);
      const blob = await ctx.blobs.put(base64);
      const file = await ctx.thing.create({
        type_id: "file",
        parent_id,
        title,
        config: { blob, size: sizeOf(base64), mime: guess(title, base64) },
      });
      await own(file.id, blob);
      return file;
    }

    ctx.thing.register({
      type_id: "file",
      title: "File",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "Open and download", role: "viewer" },
        { permission: "write", title: "Change", role: "editor", agents: true },
      ],
      config_schema: {
        type: "object",
        properties: { blob: { type: "string" }, size: { type: "integer" }, mime: { type: "string" } },
      },
      tools: [
        {
          name: "file_read",
          description: "Read a text file. Returns its text, and a version and a revision to pass to file_write. A new file is empty, at revision 0.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const mime = mimeOf(thing);
            if (!isText(mime)) throw new Error(`${thing.title} isn't text. Use file_download.`);
            const bytes = Uint8Array.fromBase64(await open(thing));
            return { text: new TextDecoder().decode(bytes), version: thing.config.blob ?? "", revision: isEmpty(thing) ? 0 : thing.revision, mime };
          },
        },
        {
          name: "file_write",
          description: "Replace a file's text. Pass the version or the revision from file_read, and it fails if the file changed since. A new file needs neither.",
          permission: "write",
          input_schema: {
            type: "object",
            properties: { text: { type: "string" }, version: { type: "string" }, revision: { type: "integer" }, expected_revision: { type: "integer", description: "The same as revision." } },
            required: ["text"],
          },
          async handler({ text, version, revision, expected_revision }, { call: { thing } }) {
            if (!isText(mimeOf(thing))) throw new Error(`${thing.title} isn't text, so its text can't be replaced.`);
            const read = revision ?? expected_revision;
            if (!isEmpty(thing) && version == null && read == null) throw new Error("Pass the version or the revision from file_read, so you don't undo someone else's change.");
            if (version != null && version !== (thing.config.blob ?? "")) throw new Error("This file changed since you read it. Read it again first.");
            const base64 = toBase64(text);
            const blob = await ctx.blobs.put(base64);
            await own(thing.id, blob);
            // Between that check and this save another device can save too. Core refuses a revision that isn't the newest.
            const saved = await ctx.thing.update(thing.id, {
              config: { blob, size: sizeOf(base64), mime: textMime(thing.title, base64) },
              revision: isEmpty(thing) ? read || thing.revision : read ?? thing.revision,
            });
            return { version: blob, size: sizeOf(base64), revision: saved.revision };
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
            const mime = mimeOf(thing);
            const base64 = await open(thing);
            // From the contents, because anyone who can edit the file can change the size in its config.
            const size = sizeOf(base64);
            if (offset == null && length == null) return { base64, size, mime };
            const start = offset ?? 0;
            const bytes = Uint8Array.fromBase64(base64);
            const part = bytes.slice(start, start + (length ?? bytes.length));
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
                size: item.config.size ?? (item.type_id === "file" && isEmpty(item) ? 0 : null),
                mime: (item.type_id === "file" ? mimeOf(item) : item.config.mime) ?? null,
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
          },
          async handler({ name, text, base64 }, { call: { thing } }) {
            if (text == null && base64 == null) throw new Error("Pass the file's text, or its bytes as base64.");
            if (text != null && base64 != null) throw new Error("Pass either text or base64, not both.");
            const file = await (text == null ? upload(thing.id, name, base64) : upload(thing.id, name, toBase64(text), textMime));
            return { id: file.id, name: file.title, size: file.config.size, mime: file.config.mime };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
