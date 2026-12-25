import type { Context, FetchOptions, Tool } from "../one";

const API = "https://www.googleapis.com/drive/v3";
const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
// Until someone connects an account, there is no secret. People see this message, so it says what to do.
async function account(ctx: Context) {
  try {
    return await ctx.secret.handle("account");
  } catch (error: any) {
    if (/no secret connected/.test(error.message)) throw new Error("Connect your Google account to use Google Drive");
    throw error;
  }
}

async function google(ctx: Context, path: string, query: Record<string, unknown> = {}, options: FetchOptions = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) for (const v of Array.isArray(value) ? value : [value]) params.append(key, String(v));
  }
  const res = await ctx.http.fetch(`${API}${path}?${params}`, {
    ...options,
    headers: { authorization: `Bearer ${await account(ctx)}`, ...(options.body ? { "content-type": "application/json" } : {}) },
  });
  if (res.status >= 400) {
    // An error that isn't JSON is a web page, which nobody can read here.
    let reason = "it couldn't answer, try again soon";
    try { reason = JSON.parse(res.body).error.message; } catch {}
    if (res.status === 401 || (res.status === 403 && /scope/i.test(reason))) throw new Error("Connect your Google account again to use Google Drive");
    throw new Error(`Google said ${res.status}: ${reason}`);
  }
  return res;
}
const json = async (...args: Parameters<typeof google>) => JSON.parse((await google(...args)).body);

const FIELDS = "id,name,mimeType,modifiedTime,size,webViewLink,owners(displayName)";
const FOLDER = "application/vnd.google-apps.folder";
// Lets results include shared drives, not only My Drive.
const SHARED = { supportsAllDrives: true };

const file = (f: any) => ({
  id: f.id, name: f.name, type: f.mimeType, folder: f.mimeType === FOLDER, modified: f.modifiedTime,
  size: f.size === undefined ? undefined : Number(f.size), owner: f.owners?.[0]?.displayName, url: f.webViewLink,
});
const quote = (s: string) => `'${s.replace(/[\\']/g, "\\$&")}'`;

async function find(q: string, args: any, ctx: Context, orderBy?: string) {
  const found = await json(ctx, "/files", {
    q: `${q} and trashed = false`, orderBy, pageSize: args.limit ?? 30, pageToken: args.page, fields: `nextPageToken,files(${FIELDS})`,
    ...SHARED, includeItemsFromAllDrives: true, corpora: "allDrives",
  });
  return { files: found.files.map(file), next: found.nextPageToken ?? null };
}

const info = (id: string, ctx: Context) => json(ctx, `/files/${encodeURIComponent(id)}`, { fields: FIELDS, ...SHARED });

// How each kind of Google file is read as text.
const AS_TEXT: Record<string, string> = {
  "application/vnd.google-apps.document": "text/markdown",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

async function readDoc(args: any, ctx: Context) {
  const f = await info(args.id, ctx);
  const path = `/files/${encodeURIComponent(args.id)}`;
  let content: string;
  if (AS_TEXT[f.mimeType]) content = (await google(ctx, `${path}/export`, { mimeType: AS_TEXT[f.mimeType] })).body;
  else if (/^text\/|json|xml|javascript|yaml/.test(f.mimeType)) content = (await google(ctx, path, { alt: "media", ...SHARED })).body;
  else throw new Error(`${f.name} is ${f.mimeType}, which has no text to read. Its url opens it`);
  const start = args.offset ?? 0;
  const end = start + (args.length ?? 50_000);
  return { ...file(f), text: content.slice(start, end), next_offset: end < content.length ? end : null };
}

const FORMATS: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv", md: "text/markdown", txt: "text/plain",
};

async function exportFile(args: any, ctx: Context) {
  const f = await info(args.id, ctx);
  if (!f.mimeType.startsWith("application/vnd.google-apps.")) throw new Error(`${f.name} is already a ${f.mimeType} file; only Google files are exported`);
  const type = FORMATS[args.format];
  const res = await google(ctx, `/files/${encodeURIComponent(args.id)}/export`, { mimeType: type }, { base64: true });
  const name = `${f.name}.${args.format}`;
  return { name, type, blob: (await ctx.blobs.put(res.body)).hash };
}

const page = { limit: { type: "integer", minimum: 1, maximum: 100, default: 30 }, page: text("`next` from the last page") };

const search = (args: any, ctx: Context) => find(`(name contains ${quote(args.query)} or fullText contains ${quote(args.query)})`, args, ctx);
const listAll = (args: any, ctx: Context) => find(`${quote(args.folder ?? "root")} in parents`, args, ctx, "folder,name");

const tools = (): Tool[] => [
  { name: "search", description: "Find files by the words in their name or text.", input_schema: object({ query: text("What to look for"), ...page }, ["query"]) },
  { name: "list", description: "List a folder, folders first.", input_schema: object({ folder: text("A folder's id. Default: My Drive"), ...page }) },
  { name: "read_doc", description: "Read a Google Doc as Markdown, a Sheet's first tab as CSV, a Slides deck as text, or a text file.", input_schema: object({ id: text("The file's id"), offset: { type: "integer", minimum: 0, default: 0 }, length: { type: "integer", minimum: 1, maximum: 200000, default: 50000 } }, ["id"]) },
  { name: "export", description: "Save a Google Doc, Sheet or Slides deck as another format. Google's limit is 10 MB.", input_schema: object({ id: text("The file's id"), format: { type: "string", enum: Object.keys(FORMATS) } }, ["id", "format"]) },
];

export { tools, search, listAll as list, readDoc as read_doc, exportFile as export };
