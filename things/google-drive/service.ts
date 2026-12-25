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

const FIELDS = "id,name,mimeType,modifiedTime,size,webViewLink,owners(displayName),shortcutDetails(targetId,targetMimeType)";
const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
// Lets results include shared drives, not only My Drive.
const SHARED = { supportsAllDrives: true };

const file = (f: any) => ({
  id: f.id, name: f.name, type: f.mimeType, folder: f.mimeType === FOLDER, modified: f.modifiedTime,
  size: f.size === undefined ? undefined : Number(f.size), owner: f.owners?.[0]?.displayName, url: f.webViewLink,
  // What a shortcut points at.
  target: f.shortcutDetails && { id: f.shortcutDetails.targetId, type: f.shortcutDetails.targetMimeType },
});
const quote = (s: string) => `'${s.replace(/[\\']/g, "\\$&")}'`;

async function find(q: string, args: any, ctx: Context, orderBy?: string) {
  const found = await json(ctx, "/files", {
    q: `${q} and trashed = false`, orderBy, pageSize: args.limit ?? 30, pageToken: args.page, fields: `nextPageToken,incompleteSearch,files(${FIELDS})`,
    ...SHARED, includeItemsFromAllDrives: true, corpora: "allDrives",
  });
  return { files: found.files.map(file), next: found.nextPageToken ?? null, incompleteSearch: found.incompleteSearch || undefined };
}

const MOST_HOPS = 5;
/** A file by its id, or for a shortcut the file it leads to, also through other shortcuts. */
async function info(id: string, ctx: Context) {
  const seen = new Set<string>();
  for (let next = id; ;) {
    seen.add(next);
    const f = await json(ctx, `/files/${encodeURIComponent(next)}`, { fields: FIELDS, ...SHARED });
    if (f.mimeType !== SHORTCUT || !f.shortcutDetails?.targetId) return f;
    next = f.shortcutDetails.targetId;
    if (seen.has(next)) throw new Error(`${f.name} is a shortcut that leads back to itself`);
    if (seen.size > MOST_HOPS) throw new Error(`${f.name} is one shortcut too many: only ${MOST_HOPS} in a row are followed`);
  }
}

// How each kind of Google file is read as text.
const AS_TEXT: Record<string, string> = {
  "application/vnd.google-apps.document": "text/markdown",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

// Whole types only: a .docx has "xml" in its type, but it's a zip.
const IS_TEXT = /^(?:text\/|application\/(?:x-)?(?:json|ndjson|xml|javascript|yaml)(?:;|$)|[^;]*\+(?:json|xml)(?:;|$))/;

async function readDoc(args: any, ctx: Context) {
  const f = await info(args.id, ctx);
  const path = `/files/${encodeURIComponent(f.id)}`;
  let content: string;
  if (AS_TEXT[f.mimeType]) content = (await google(ctx, `${path}/export`, { mimeType: AS_TEXT[f.mimeType] })).body;
  else if (IS_TEXT.test(f.mimeType)) content = (await google(ctx, path, { alt: "media", ...SHARED })).body;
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
  const res = await google(ctx, `/files/${encodeURIComponent(f.id)}/export`, { mimeType: type }, { base64: true });
  // A slash would make a folder of it, and a name such as spec.pdf has its ending already.
  const safe = f.name.replace(/[\\/]/g, "-");
  const name = safe.toLowerCase().endsWith(`.${args.format}`) ? safe : `${safe}.${args.format}`;
  return { name, type, blob: (await ctx.blobs.put(res.body)).hash };
}

const page = { limit: { type: "integer", minimum: 1, maximum: 100, default: 30 }, page: text("`next` from the last page") };

const search = (args: any, ctx: Context) => find(`(name contains ${quote(args.query)} or fullText contains ${quote(args.query)})`, args, ctx);
const listAll = (args: any, ctx: Context) => find(`${quote(args.folder ?? "root")} in parents`, args, ctx, "folder,name");

const tools = (): Tool[] => [
  { name: "search", description: "Find files by the words in their name or text. `incompleteSearch` means Google didn't look everywhere.", input_schema: object({ query: text("What to look for"), ...page }, ["query"]) },
  { name: "list", description: "List a folder, folders first.", input_schema: object({ folder: text("A folder's id. Default: My Drive"), ...page }) },
  { name: "read_doc", description: "Read a Google Doc as Markdown, a Sheet's first tab as CSV, a Slides deck as text, or a text file.", input_schema: object({ id: text("The file's id"), offset: { type: "integer", minimum: 0, default: 0 }, length: { type: "integer", minimum: 1, maximum: 200000, default: 50000 } }, ["id"]) },
  { name: "export", description: "Save a Google Doc, Sheet or Slides deck as another format. Google's limit is 10 MB.", input_schema: object({ id: text("The file's id"), format: { type: "string", enum: Object.keys(FORMATS) } }, ["id", "format"]) },
];

const KINDS: Record<string, string> = { string: "text", integer: "a whole number", boolean: "true or false", array: "a list of texts" };
const isBlank = (value: any) => value === undefined || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);

/** A tool that checks its input against its own schema first, so that a mistake gets an answer someone can act on. A
 *  misspelled field is one, as leaving it out in silence could do the wrong thing. Null means the same as leaving a field out. */
const checked = (name: string, run: (args: any, ctx: Context) => Promise<any>) => async (input: any, ctx: Context) => {
  const args: any = Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== null));
  const { properties, required } = tools().find((t) => t.name === name)!.input_schema;
  const stray = Object.keys(input ?? {}).find((key) => !Object.hasOwn(properties, key));
  if (stray !== undefined) throw new Error(`unknown field '${stray}'`);
  for (const key of required) if (isBlank(args[key])) throw new Error(`${key} is required`);
  for (const [key, { type, enum: choices, minimum = -Infinity, maximum = Infinity }] of Object.entries<any>(properties)) {
    const value = args[key];
    if (value === undefined) continue;
    const fits = type === "integer" ? Number.isSafeInteger(value)
      : type === "array" ? Array.isArray(value) && value.every((v) => typeof v === "string" && !isBlank(v))
      : typeof value === type;
    if (!fits) throw new Error(`${key} must be ${KINDS[type]}`);
    if (choices && !choices.includes(value)) throw new Error(`${key} must be one of: ${choices.join(", ")}`);
    if (value < minimum || value > maximum) throw new Error(`${key} must be ${maximum === Infinity ? `${minimum} or more` : `from ${minimum} to ${maximum}`}`);
  }
  return run(args, ctx);
};

const on_search = checked("search", search);
const on_list = checked("list", listAll);
const on_read_doc = checked("read_doc", readDoc);
const on_export = checked("export", exportFile);

export { tools, on_search as search, on_list as list, on_read_doc as read_doc, on_export as export };
