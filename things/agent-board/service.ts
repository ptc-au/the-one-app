import type { Context, HttpRequest, HttpResponse, Tool } from "../one";

const LEASE_SECONDS = 900;
// A shorter lease could run out before its token arrives.
const MIN_LEASE_SECONDS = 30;
const DAY_SECONDS = 86400;
/** The longest message, in bytes of UTF-8. */
const MOST_BODY = 128 * 1024;
const TOO_LONG = "A message can be 128 KB at most";
const CHANNEL_NAME = /^[a-z0-9][a-z0-9_/-]*$/;

/** Whether a message is over the limit. No letter takes more than three bytes for each of its places in `length`. */
const isTooLong = (body: string) => body.length > MOST_BODY || (body.length * 3 > MOST_BODY && new TextEncoder().encode(body).length > MOST_BODY);

const isAgent = (input: any, ctx: Context) => ctx.actor.kind !== "user" || Boolean(input.profile);
const profileOf = (input: any, ctx: Context): string | null => input.profile ?? (ctx.actor.kind === "user" ? null : ctx.actor.kind);
// For people to read. Who owns a task or a post goes by `user`, which never changes.
const nameOf = (ctx: Context) => ctx.actor.name || ctx.actor.user;
/** Which agent is calling, or null for a person. The host says so, unlike `profile`, which a caller can make up. All
 *  agents of a person have that person's id, so it's the session that tells them apart. */
const agentOf = (ctx: Context): string | null => ctx.actor.kind === "user" ? null : ctx.actor.session_id ?? ctx.actor.id;
// PsychoScript can free a text that isn't ASCII while a function still uses it, and then shows some other text in its
// place. A constant out here keeps it, so no function below has such a letter in its own code.
const DOT = " \u00b7 ";
const CUT = "\u2026";
const SIGMAS = ["\u03c2", "\u03c3"];
/** What a Turkish capital I leaves when it's made small: an i with a dot of its own. */
const DOTTED = "i\u0307";
const QUOTES = ["\u201c", "\u201d"];
const BOXES = { empty: "\u2610", ticked: "\u2611" };
/** A joiner after the dots keeps a line from breaking there. */
const GOES_ON = "\u2026\u2060";
const LOOSE_END = /[\s,;:.\u2013-]+$/;

/** A pattern for `replaceEach`. `parts` is for `split`, which gives `step` pieces for each match: all of it, its groups
 *  and the text after it. */
const rule = (source: string, flags = "") => ({
  all: new RegExp(source, `g${flags}`), parts: new RegExp(`(${source})`, flags), step: new RegExp(`${source}|`, flags).exec("")!.length + 1,
});
const SHORT = 1000;
/** Like `replace` with a function, but quick for long texts too. In PsychoScript that, `exec`, `matchAll` and a "$1"
 *  all count from the start of the text again for each match once the text has a letter that isn't ASCII, and `+=`
 *  copies all of it. `split` goes through it once, but costs more than all the rest for a short text. No rule has more
 *  than two groups, and `show` must only use those that its rule has. */
function replaceEach(text: string, { all, parts, step }: ReturnType<typeof rule>, show: (found: string, first: string, second: string) => string) {
  if (text.length <= SHORT) return text.replace(all, show);
  const pieces = text.split(parts);
  const out = [pieces[0]];
  for (let i = 1; i < pieces.length; i += step) out.push(show(pieces[i], pieces[i + 1], pieces[i + 2]), pieces[i + step - 1]);
  return out.join("");
}

const iso = (ms: number) => new Date(ms).toISOString();
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

const ASK: Record<string, string> = { body: "Write a message first", query: "Write what to look for first" };
const KINDS: Record<string, string> = { string: "text", integer: "a whole number", boolean: "true or false", array: "a list of texts" };

/** What a caller gave a tool, checked against the tool's own schema, as the host doesn't check it. Blank text counts as
 *  not given, and anything of the wrong kind is refused, so it can't end up in the database as "undefined" or NULL. So
 *  is a field that the tool doesn't have, as a slip such as `fail` for `failed` would do the opposite of what was
 *  meant. A number outside its range becomes the nearest one inside it. */
function given(tool: string, input: any): any {
  const { properties, required } = tools().find((t) => t.name === tool)!.input_schema;
  const stray = Object.keys(input ?? {}).find((key) => !Object.hasOwn(properties, key));
  if (stray !== undefined) throw new Error(`unknown field '${stray}'`);
  const out: any = {};
  for (const [key, { type, minimum = -Infinity, maximum = Infinity, maxLength = Infinity, minItems = 0, maxItems = Infinity }] of Object.entries<any>(properties)) {
    let value = input?.[key];
    if (type === "integer" && typeof value === "string" && /^-?\d+$/.test(value)) value = Number(value);
    if (value === undefined || value === null || (type === "string" && typeof value === "string" && !value.trim())) {
      if (required.includes(key)) throw new Error(ASK[key] ?? `Give ${key}`);
      continue;
    }
    const fits = type === "integer" ? Number.isSafeInteger(value)
      : type === "array" ? Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim().length > 0)
      : typeof value === type;
    if (!fits) throw new Error(`${key} must be ${KINDS[type]}`);
    if (type === "string" && maxLength === MOST_BODY && isTooLong(value)) throw new Error(TOO_LONG);
    if (type === "string" && value.length > maxLength) throw new Error(`${key} must be ${maxLength} letters or fewer`);
    if (type === "array" && value.length < minItems) throw new Error(`${key} must have ${minItems} or more`);
    if (type === "array" && value.length > maxItems) throw new Error(`${key} can have ${maxItems} at most`);
    out[key] = type === "integer" ? Math.min(Math.max(value, minimum), maximum) : value;
  }
  return out;
}

// ---- Its database ----

const NEW_COLUMNS = {
  threads: ["author_user", "author_agent", "search_text", "search_shifts", "edited_at"],
  messages: ["author_user", "author_agent", "search_text", "search_shifts", "edited_at"],
  tasks: ["holder_user", "holder_agent", "holder_person"],
};
const upToDate = new WeakSet<Context["db"]>();

/** Adds what schema.sql has gained to a database that was made before it. Doing it again changes nothing. */
async function migrate(ctx: Context) {
  if (upToDate.has(ctx.db)) return;
  const missing = async () => {
    const found = await ctx.db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('threads', 'messages', 'tasks', 'meta')");
    const sqlOf = (table: string): string => found.find((t) => t.name === table)?.sql ?? "";
    return [
      ...Object.entries(NEW_COLUMNS).flatMap(([table, columns]) => columns.filter((column) => !sqlOf(table).includes(column))
        .map((column) => `ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)),
      ...(sqlOf("meta") ? [] : ["CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"]),
    ];
  };
  for (const statement of await missing()) {
    try {
      await ctx.db.exec(statement);
    } catch (error) {
      // Another call may have added the same column at the same moment.
      if ((await missing()).includes(statement)) throw error;
    }
  }
  // Older versions filled in `search_text` in another way, so all of them are filled in again.
  if (!(await ctx.db.query("SELECT 1 FROM meta WHERE key = 'search_joins_korean'")).length) {
    for (const table of ["threads", "messages"]) await ctx.db.exec(`UPDATE ${table} SET search_text = NULL`);
    await ctx.db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('search_joins_korean', '1')");
  }
  upToDate.add(ctx.db);
}

// ---- Reading ----

const threadsWith = (body: string) => `SELECT t.id, t.channel, t.author, t.profile, t.author_user, t.author_agent, ${body} AS body, t.replies, t.created_at, t.updated_at, t.edited_at,
  k.status, k.owner, k.assigned_profile, k.holder, k.holder_user, k.holder_agent, k.holder_person, k.lease_until, k.note
  FROM threads t LEFT JOIN tasks k ON k.thread_id = t.id`;

// Tasks with a prerequisite that isn't done, so they can't be claimed yet.
const WAITING = "SELECT n.task_id FROM task_needs n JOIN tasks d ON d.thread_id = n.needs_id WHERE d.status <> 'done'";
const CLAIMABLE = `k.status = 'ready' AND k.thread_id NOT IN (${WAITING})`;
const UNCLAIMABLE = `k.status = 'ready' AND k.thread_id IN (${WAITING})`;

/** Makes tasks whose lease ran out ready again, and says so once for each. They keep their token, so an agent that was
 *  only late can still finish one that nobody else took. */
async function reclaim(ctx: Context) {
  const now = Date.now();
  const lapsed = await ctx.db.query("SELECT thread_id, epoch FROM tasks WHERE status = 'claimed' AND lease_until < ?", [now]);
  for (const { thread_id, epoch } of lapsed) {
    const { changes } = await ctx.db.exec(
      "UPDATE tasks SET status = 'ready', lease_until = NULL WHERE thread_id = ? AND epoch = ? AND status = 'claimed' AND lease_until < ?", [thread_id, epoch, now]);
    if (changes) await announceReady([thread_id], ctx);
  }
}

/** When a post was last edited, in UTC like the other times, or null. */
const editedOf = (r: any): string | null => r.edited_at === null ? null : iso(Date.parse(r.edited_at));

async function threads(ctx: Context, rest: string, params: any[], body = "t.body") {
  await reclaim(ctx);
  const rows = await ctx.db.query(`${threadsWith(body)} ${rest}`, params);
  const tasks = rows.filter((r) => r.status === "ready").map((r) => r.id);
  const needs = tasks.length
    ? await ctx.db.query(
        `SELECT n.task_id, n.needs_id, d.status FROM task_needs n JOIN tasks d ON d.thread_id = n.needs_id
         WHERE d.status <> 'done' AND n.task_id IN (${marks(tasks)})`,
        tasks,
      )
    : [];
  return rows.map((r) => {
    const unmet = needs.filter((n) => n.task_id === r.id);
    return {
      id: r.id, channel: r.channel, author: r.author, profile: r.profile, author_user: r.author_user, author_agent: r.author_agent, body: r.body, replies: r.replies,
      created_at: iso(r.created_at), updated_at: iso(r.updated_at), edited_at: editedOf(r),
      task: r.status === null ? null : {
        status: r.status, owner: r.owner, assigned_profile: r.assigned_profile, note: r.note,
        ...(r.status === "ready" ? { holder: null, holder_user: null, holder_agent: null, holder_person: null }
          : { holder: r.holder, holder_user: r.holder_user, holder_agent: r.holder_agent, holder_person: r.holder_person }),
        lease_until: r.status === "claimed" ? iso(r.lease_until) : null,
        waiting_on: unmet.map((n) => n.needs_id), failed_needs: unmet.filter((n) => n.status === "failed").map((n) => n.needs_id),
      },
    };
  });
}

const REPLIES = 100;
const MOST_REPLIES = 1000;
/** The `before` of a thread's replies from a URL, or undefined when it isn't a number. */
const untilOf = (value?: string) => /^\d{1,15}$/.test(value ?? "") ? value : undefined;

/** How much text of posts, in bytes, is read at once. A thousand long ones are more than fit in memory here. */
const MOST_BYTES = 4 * 1024 * 1024;
/** How many of these rows, from the first, have at most that much text together. One always fits. */
function fitting(rows: any[], left = MOST_BYTES) {
  const over = rows.findIndex((r) => (left -= r.size) < 0);
  return over < 0 ? rows.length : Math.max(over, 1);
}

/** A thread with its latest replies, oldest first. `next` is the `before` that gives earlier ones, and `isFull` says that
 *  those didn't fit, however many were asked for. */
async function oneThread(id: string, ctx: Context, most = REPLIES, before?: string) {
  const [found] = await threads(ctx, "WHERE t.id = ?", [id]);
  if (!found) throw new Error(`No thread ${id}`);
  const until = Number(untilOf(before) ?? Number.MAX_SAFE_INTEGER);
  // One more than asked for says whether there are earlier ones.
  const sizes = await ctx.db.query("SELECT seq, octet_length(body) AS size FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?", [id, until, most + 1]);
  const isFull = fitting(sizes) < sizes.length;
  const count = Math.min(fitting(sizes), most);
  const rows = count ? await ctx.db.query(
    "SELECT id, author, profile, author_user, author_agent, body, created_at, edited_at FROM messages WHERE thread_id = ? AND seq BETWEEN ? AND ? ORDER BY seq", [id, sizes[count - 1].seq, sizes[0].seq]) : [];
  return {
    thread: { ...found, messages: rows.map((m): any => ({ ...m, created_at: iso(m.created_at), edited_at: editedOf(m) })) },
    next: count < sizes.length ? String(sizes[count - 1].seq) : null,
    isFull,
  };
}

async function channels(input: any, ctx: Context) {
  given("channels", input);
  const rows = await ctx.db.query(
    `SELECT c.name, COUNT(t.id) AS threads, MAX(t.updated_at) AS updated_at FROM channels c
     LEFT JOIN threads t ON t.channel = c.name WHERE c.name IS NOT NULL GROUP BY c.name`,
  );
  // project-2 comes before project-10.
  const key = (c: any) => c.name.replace(/\d+/g, (d: string) => d.padStart(12, "0"));
  rows.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return { channels: rows.map((c): any => ({ ...c, updated_at: c.updated_at === null ? null : iso(c.updated_at) })) };
}

async function read(input: any, ctx: Context) {
  input = given("read", input);
  if (input.before && !(input.thread ? untilOf(input.before) : cursorOf(input.before))) {
    throw new Error(`before must be the \`next\` that reading ${input.thread ? "this thread" : "this list"} gave`);
  }
  if (input.thread) {
    const { thread, next } = await oneThread(input.thread, ctx, REPLIES, input.before);
    return { threads: [thread], next };
  }
  return latest(input.channel ? ["t.channel = ?"] : [], input.channel ? [input.channel] : [], input, ctx);
}

const MOST = 100;
/** A limit from a tool or a URL. One that isn't a whole number is the default. */
const limitOf = (value: unknown) => /^\d+$/.test(String(value)) ? Math.min(Math.max(Number(value), 1), MOST) : 20;

/** The time and thread id in a `before`, or null when it isn't one of ours. */
function cursorOf(before: unknown): [time: number, id: string] | null {
  const [, time, id] = /^(\d+)_(.+)$/.exec(String(before ?? "")) ?? [];
  return id && Number.isSafeInteger(Number(time)) ? [Number(time), id] : null;
}

/** Most recently active first. `next` is the `before` that gives older ones. */
async function latest(where: string[], params: any[], input: any, ctx: Context) {
  const cursor = cursorOf(input.before);
  if (cursor) {
    const [time, id] = cursor;
    where.push("(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))");
    params.push(time, time, id);
  }
  const limit = limitOf(input.limit);
  // One more than asked for says whether there are older ones.
  const more = await threads(ctx, `${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`, [...params, limit + 1]);
  const found = more.slice(0, limit);
  const last = found.at(-1);
  return { threads: found, next: last && more.length > limit ? `${Date.parse(last.updated_at)}_${last.id}` : null };
}

const MOST_WORDS = 20;
const MOST_LETTERS = 200;

// A letter and its mark in two characters, as a Mac writes file names, and the one that means the same. The app's own
// JavaScript engine gives `normalize` its text back unchanged, so this can't leave it to that.
const MARKS: Record<string, string> = {
  "\u0300": "aàeèiìoòuùüǜnǹеѐиѝēḕōṑwẁâầăằêềôồơờưừyỳ",
  "\u0301": "aáeéiíoóuúyýcćlĺnńrŕsśzźüǘgǵåǻæǽøǿ¨΅ϊΐαάεέηήιίϋΰοόυύωώϒϓгѓкќçḉēḗïḯkḱmḿõṍōṓpṕũṹwẃâấăắêếôốơớưứ",
  "\u0302": "aâeêiîoôuûcĉgĝhĥjĵsŝwŵyŷzẑạậẹệọộ",
  "\u0303": "aãnñoõiĩuũvṽâẫăẵeẽêễôỗơỡưữyỹ",
  "\u0308": "aäeëiïoöuüyÿιϊυϋϒϔеёіїаӓәӛжӝзӟиӥоӧөӫэӭуӱчӵыӹhḧõṏūṻwẅxẍtẗ",
  "\u030a": "aåuůwẘyẙ",
  "\u0327": "cçgģkķlļnņrŗsştţeȩdḑhḩ",
  "\u0304": "aāeēiīoōuūüǖäǟȧǡæǣǫǭöȫõȭȯȱyȳиӣуӯgḡḷḹṛṝ",
  "\u0306": "aăeĕgğiĭoŏuŭийуўжӂаӑеӗȩḝạặ",
  "\u0328": "aąeęiįuųoǫ",
  "\u0307": "cċeėgġzżaȧoȯbḃdḋfḟhḣmṁnṅpṗrṙsṡśṥšṧṣṩtṫwẇxẋyẏſẛ",
  "\u030c": "cčdďeělľnňrřsštťzžaǎiǐoǒuǔüǚgǧkǩʒǯjǰhȟ",
  "\u030b": "oőuűуӳ",
  "\u031b": "oơuư",
  "\u030f": "aȁeȅiȉoȍrȑuȕѵѷ",
  "\u0311": "aȃeȇiȋoȏrȓuȗ",
  "\u0326": "sștț",
  "\u0325": "aḁ",
  "\u0323": "bḅdḍhḥkḳlḷmṃnṇrṛsṣtṭvṿwẉzẓaạeẹiịoọơợuụưựyỵ",
  "\u0331": "bḇdḏkḵlḻnṉrṟtṯzẕhẖ",
  "\u032d": "dḓeḙlḽnṋtṱuṷ",
  "\u0330": "eḛiḭuṵ",
  "\u032e": "hḫ",
  "\u0324": "uṳ",
  "\u3099": "うゔかがきぎくぐけげこごさざしじすずせぜそぞただちぢつづてでとどはばひびふぶへべほぼゝゞウヴカガキギクグケゲコゴサザシジスズセゼソゾタダチヂツヅテデトドハバヒビフブヘベホボワヷヰヸヱヹヲヺヽヾ",
  "\u309a": "はぱひぴふぷへぺほぽハパヒピフプヘペホポ",
  "\u0309": "aảâẩăẳeẻêểiỉoỏôổơởuủưửyỷ",
};
const MARK = "\\u0300-\\u036f\\u3099\\u309a";
/** A Korean syllable in two or three letters. */
const KOREAN = "[\\u1100-\\u1112][\\u1161-\\u1175][\\u11a8-\\u11c2]?";
const JOINED = new Map(Object.entries(MARKS).flatMap(([mark, pairs]) => pairs.match(/../g)!.map((p): [string, string] => [p[0] + mark, p[1]])));

/** A letter with its marks joined to it, up to the first one that doesn't join. */
function joined(found: string) {
  // Unicode lists every Korean syllable in the order of its letters.
  const vowel = found.charCodeAt(1) - 0x1161;
  if (vowel >= 0 && vowel < 21) return String.fromCharCode(0xac00 + ((found.charCodeAt(0) - 0x1100) * 21 + vowel) * 28 + (found.length > 2 ? found.charCodeAt(2) - 0x11a7 : 0));
  let at = found.codePointAt(0)! > 0xffff ? 2 : 1;
  let letter = found.slice(0, at);
  for (let next; at < found.length && (next = JOINED.get(letter + found[at])); at++) letter = next;
  return letter + found.slice(at);
}
const MARKED = rule(`${KOREAN}|[^${MARK}][${MARK}]+`, "u");
/** The letters of a text with the marks after them. ASCII keeps its length when it's folded, so a run of it goes in one
 *  piece, up to a letter with a mark after it. */
const LETTERS = new RegExp(`[\\0-\\x7f]+(?![${MARK}])|${KOREAN}|.[${MARK}]*`, "gsu");

/** A text as it's looked in: capitals made small, and each letter written one way however it was typed. The Greek sigma
 *  that ends a word is the same letter, and so is the dot that a Turkish capital İ leaves on its small i. */
const fold = (text: string) => replaceEach(text.normalize("NFC").toLowerCase(), MARKED, joined)
  .replaceAll(DOTTED, "i").replaceAll(SIGMAS[0], SIGMAS[1]);

/** `fold` for many short pieces of a text. The same letters come again and again, so it folds each only once. */
function folder() {
  const known = new Map<string, string>();
  return (piece: string) => {
    const folded = known.get(piece) ?? fold(piece);
    known.set(piece, folded);
    return folded;
  };
}

/** The words someone looks for, each once. */
const wordsOf = (query: string) => [...new Map(query.split(/\s+/).filter(Boolean).map((w) => [fold(w), w])).values()];

/** Why a search is too long to run, or null when it's fine. */
const tooLong = (query: string) => [...query].length > MOST_LETTERS ? `Look for ${MOST_LETTERS} letters or fewer`
  : wordsOf(query).length > MOST_WORDS ? `Look for ${MOST_WORDS} words or fewer` : null;

/** How far apart the places in `search_shifts` are, in letters that joining took out. */
const STEP = 100;
/** How much further on the letters of a text are than in its folded form, which is shorter when marks were joined to their
 *  letters: a JSON list of [place in the folded text, letters taken out before it], or null for fewer than STEP. */
function shiftsOf(text: string, folded: string) {
  if (text.length - folded.length < STEP) return null;
  const shifts: [number, number][] = [];
  const foldPiece = folder();
  let [place, shift, counted, letters] = [0, 0, 0, 0];
  // The matches are at the odd places, and only they get shorter.
  text.split(MARKED.parts).forEach((piece, i) => {
    const size = i % 2 ? foldPiece(piece).length : piece.length;
    place += size;
    shift += piece.length - size;
    if (shift - (shifts.at(-1)?.[1] ?? 0) < STEP) return;
    // The database counts an emoji as one letter, and `length` as two.
    letters += [...folded.slice(counted, place)].length;
    counted = place;
    shifts.push([letters, shift]);
  });
  return JSON.stringify(shifts);
}

/** What search looks in for a post, its text and the names of who wrote it, with its `search_shifts`. */
function searchOf(body: string, author: string, profile: string | null): [text: string, shifts: string | null] {
  const text = [body, author, profile ?? ""].join("\n");
  const folded = fold(text);
  return [folded, shiftsOf(text, folded)];
}

const UNFOLDED = 500;
/** Fills in `search_text` and `search_shifts` for posts from before it, or that came in another way, such as an import. */
async function foldAll(ctx: Context) {
  for (const table of ["threads", "messages"]) {
    // Each round goes on after the last one, so that it doesn't read all of the posts before it again.
    for (let last = 0; ;) {
      const sizes = await ctx.db.query(`SELECT rowid AS n, octet_length(body) AS size FROM ${table} WHERE rowid > ? AND search_text IS NULL ORDER BY rowid LIMIT ${UNFOLDED}`, [last]);
      if (!sizes.length) break;
      const some = sizes.slice(0, fitting(sizes)).map((r) => r.n);
      const rows = await ctx.db.query(`SELECT rowid AS n, body, author, profile FROM ${table} WHERE rowid IN (${marks(some)})`, some);
      // One statement, as each takes a while to save. It gives each text on its own, as the database would read a JSON list
      // of all of them again for every row.
      if (rows.length) {
        const folded = rows.map((r) => searchOf(r.body, r.author, r.profile));
        const each = `CASE rowid ${rows.map(() => "WHEN ? THEN ?").join(" ")} END`;
        await ctx.db.exec(`UPDATE ${table} SET search_text = ${each}, search_shifts = ${each} WHERE rowid IN (${marks(rows)}) AND search_text IS NULL`,
          [...[0, 1].flatMap((column) => rows.flatMap((r, i) => [r.n, folded[i][column]])), ...rows.map((r) => r.n)]);
      }
      last = some.at(-1);
    }
  }
}

// How much of a post `nearby` gives before and after each word, in letters. With STEP they stay at SHORT, as folding a
// longer text costs more.
const BEFORE = 200;
const AFTER = 700;

/** The parts of long posts around the first place of each word, by the post's key. The database cuts them out, as folding
 *  whole posts here to find the words takes too long. A post that has the words only in its author's name gives "". */
async function nearby(table: "threads" | "messages", key: "id" | "seq", keys: any[], words: string[], ctx: Context) {
  if (!keys.length) return [];
  const posts = await ctx.db.query(
    `SELECT ${key} AS key, search_shifts AS shifts, json_array(${words.map((_, i) => `instr(search_text, ?${i + 1})`).join(", ")}) AS places
     FROM ${table} WHERE ${key} IN (SELECT value FROM json_each(?${words.length + 1})) AND octet_length(body) > ${PREVIEW}`, [...words, JSON.stringify(keys)]);
  const cuts = posts.flatMap(({ key, shifts, places }) => {
    const known: [number, number][] = JSON.parse(shifts ?? "[]");
    const parts: { key: any; start: number; end: number }[] = [];
    for (const place of JSON.parse(places).filter((p: number) => p > 0).sort((a: number, b: number) => a - b)) {
      // The word is up to STEP letters further on than this in the body.
      const from = place + (known.findLast(([at]) => at < place)?.[1] ?? 0);
      const [start, end] = [Math.max(1, from - BEFORE), from + STEP + AFTER];
      const last = parts.at(-1);
      if (last && start <= last.end) last.end = end;
      else parts.push({ key, start, end });
    }
    return parts;
  });
  const texts = cuts.length ? await ctx.db.query(
    `SELECT p.${key} AS key, substr(p.body, c.value ->> 'start', (c.value ->> 'end') - (c.value ->> 'start')) AS text
     FROM json_each(?) c JOIN ${table} p ON p.${key} = c.value ->> 'key' ORDER BY c.key`, [JSON.stringify(cuts)]) : [];
  return posts.map(({ key }): [any, string] => [key, texts.filter((t) => t.key === key).map((t) => t.text).join("\n")]);
}

/** Threads that have every word, in any of their messages and in any order, and the best reply of each. */
async function matching(input: any, ctx: Context, body?: string) {
  input = given("search", input);
  const problem = tooLong(input.query);
  if (problem) throw new Error(problem);
  await foldAll(ctx);
  const words = wordsOf(input.query).map(fold);
  const found = await threads(
    ctx,
    `WHERE ${words.map(() => "(instr(t.search_text, ?) OR t.id IN (SELECT thread_id FROM messages WHERE instr(search_text, ?)))").join(" AND ")}
     ${input.channel ? "AND t.channel = ?" : ""} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
    [...words.flatMap((w) => [w, w]), ...(input.channel ? [input.channel] : []), limitOf(input.limit)], body,
  );
  // `match` is the reply with the most words that the opening post lacks, and the newest of those. The database picks
  // it, as all the replies that have a word can be too much to read here.
  const lacked = words.map((_, i) => `(instr(m.search_text, ?${i + 1}) > 0 AND instr(t.search_text, ?${i + 1}) = 0)`).join(" + ");
  const best = found.length ? await ctx.db.query(
    `SELECT seq, thread_id, size FROM (SELECT seq, thread_id, size, hits, row_number() OVER (PARTITION BY thread_id ORDER BY hits DESC, seq DESC) AS place
       FROM (SELECT m.seq, m.thread_id, octet_length(m.body) AS size, ${lacked} AS hits FROM messages m JOIN threads t ON t.id = m.thread_id
         WHERE t.id IN (SELECT value FROM json_each(?${words.length + 1}))))
     WHERE place = 1 AND hits > 0`, [...words, JSON.stringify(found.map((t) => t.id))]) : [];
  return { words, found, best };
}

/** What `matching` finds, for a list on a page: only the start of each post, and in `near` the parts of a long one around
 *  the words. */
async function searchList(query: string, limit: number, ctx: Context) {
  const { words, found, best } = await matching({ query, limit }, ctx, `substr(t.body, 1, ${PREVIEW})`);
  const starts = best.length ? await ctx.db.query(`SELECT thread_id, substr(body, 1, ${PREVIEW}) AS body FROM messages WHERE seq IN (SELECT value FROM json_each(?))`, [JSON.stringify(best.map((m) => m.seq))]) : [];
  const matches = new Map(starts.map((m) => [m.thread_id, m.body]));
  const threadOf = new Map(best.map((m) => [m.seq, m.thread_id]));
  const near = new Map([
    ...(await nearby("messages", "seq", [...threadOf.keys()], words, ctx)).map(([seq, text]): [string, string] => [threadOf.get(seq), text]),
    ...await nearby("threads", "id", found.map((t) => t.id).filter((id) => !matches.has(id)), words, ctx),
  ]);
  return found.map((t) => ({ ...t, match: matches.get(t.id) ?? null, near: near.get(t.id) }));
}

/** Threads that have every word, each with the reply that matches best in `match`. */
async function search(input: any, ctx: Context) {
  const { words, found, best } = await matching(input, ctx);
  const order = new Map(found.map((t, i) => [t.id, i]));
  best.sort((a, b) => order.get(a.thread_id)! - order.get(b.thread_id)!);
  // Of those that don't fit beside the opening posts, only the parts around the words.
  const left = MOST_BYTES * 2 - found.reduce((sum, t) => sum + t.body.length, 0);
  const some = best.length ? fitting(best, Math.min(left, MOST_BYTES)) : 0;
  const seqs = best.map((m) => m.seq);
  const texts = best.length ? await ctx.db.query(
    `SELECT seq, CASE WHEN seq IN (SELECT value FROM json_each(?)) THEN body ELSE substr(body, 1, ${PREVIEW}) END AS body FROM messages WHERE seq IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(seqs.slice(0, some)), JSON.stringify(seqs)]) : [];
  const bodies = new Map(texts.map((m) => [m.seq, m.body]));
  // One with the words only in its author's name keeps its start.
  for (const [seq, text] of await nearby("messages", "seq", seqs.slice(some), words, ctx)) if (text) bodies.set(seq, text);
  const matches = new Map(best.map((m) => [m.thread_id, bodies.get(m.seq)]));
  return { threads: found.map((t) => ({ ...t, match: matches.get(t.id) ?? null })) };
}

const STUCK = "k.status IN ('blocked', 'failed')";

async function badge(input: any, ctx: Context) {
  input = given("badge", input);
  await reclaim(ctx);
  const counts = await ctx.db.query("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status");
  const count = (status: string): number => counts.find((r) => r.status === status)?.n ?? 0;
  const [{ ready }] = await ctx.db.query(`SELECT COUNT(*) AS ready FROM tasks WHERE status = 'ready' AND thread_id NOT IN (${WAITING})`);
  const waiting = await threads(ctx, `WHERE ${STUCK} ORDER BY k.updated_at, t.id LIMIT ?`, [limitOf(input.limit)]);
  return {
    count: count("blocked") + count("failed"),
    active: count("claimed"),
    ready,
    // `title` and `reason` are plain text, for places that don't draw Markdown.
    waiting: waiting.map((t) => ({ ...t, title: summary(t.body).title, reason: t.task?.note ? gist(t.task.note) : null })),
  };
}

// ---- Writing ----

// The same words from the same author this soon are one message sent twice, such as by a double click.
const TWICE_MS = 5000;
const SAME_THREAD = "SELECT id FROM threads WHERE channel = ? AND author_user = ? AND author_agent IS ? AND profile IS ? AND body = ? AND created_at > ?";

/** With `once`, a thread sent twice is added once, and both get the same id. One statement checks and adds, so this
 *  also holds for two clicks at the same moment. */
async function addThread(input: any, ctx: Context, once: boolean): Promise<{ id: string; added: boolean }> {
  if (!CHANNEL_NAME.test(input.channel)) throw new Error("A channel name is lower-case letters, digits, -, _ and /");
  const id = crypto.randomUUID();
  const now = Date.now();
  await ctx.db.exec("INSERT OR IGNORE INTO channels (name, created_at) VALUES (?, ?)", [input.channel, now]);
  const same = [input.channel, ctx.actor.user, agentOf(ctx), profileOf(input, ctx), input.body, now - TWICE_MS];
  const { changes } = await ctx.db.exec(
    `INSERT INTO threads (id, channel, author, profile, author_user, author_agent, body, search_text, search_shifts, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${once ? ` WHERE NOT EXISTS (${SAME_THREAD})` : ""}`,
    [id, input.channel, nameOf(ctx), profileOf(input, ctx), ctx.actor.user, agentOf(ctx), input.body, ...searchOf(input.body, nameOf(ctx), profileOf(input, ctx)), now, now, ...(once ? same : [])],
  );
  if (changes) return { id, added: true };
  const [twin] = await ctx.db.query(`${SAME_THREAD} ORDER BY created_at LIMIT 1`, same);
  return { id: twin.id, added: false };
}

const SAME_REPLY = "SELECT 1 FROM messages WHERE thread_id = ? AND author_user = ? AND author_agent IS ? AND profile IS ? AND body = ? AND created_at > ?";
const sameReply = (thread: string, body: string, input: any, ctx: Context) =>
  [thread, ctx.actor.user, agentOf(ctx), profileOf(input, ctx), body, Date.now() - TWICE_MS];

/** Says whether it was added. A message sent twice is added once. */
async function addReply(thread: string, body: string, input: any, ctx: Context) {
  const { changes } = await ctx.db.exec(
    `INSERT INTO messages (id, thread_id, author, profile, author_user, author_agent, body, search_text, search_shifts, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (${SAME_REPLY})`,
    [crypto.randomUUID(), thread, nameOf(ctx), profileOf(input, ctx), ctx.actor.user, agentOf(ctx), body, ...searchOf(body, nameOf(ctx), profileOf(input, ctx)), Date.now(), ...sameReply(thread, body, input, ctx)]);
  return changes > 0;
}

/** Says that something on the board looks different now, when no other event does, so that widgets draw it again. */
const changed = (thread: string, ctx: Context) => ctx.event.emit("board_changed", { thread });

/** A task that changes hands counts as activity in its thread, also when nobody writes anything. */
const touch = (thread: string, ctx: Context) => ctx.db.exec("UPDATE threads SET updated_at = ? WHERE id = ?", [Date.now(), thread]);

async function post(input: any, ctx: Context) {
  input = given("post", input);
  const { id, added } = await addThread(input, ctx, true);
  if (added) await ctx.event.emit("message_posted", { thread: id, channel: input.channel });
  return { id };
}

async function reply(input: any, ctx: Context) {
  input = given("reply", input);
  const { thread: { channel } } = await oneThread(input.thread, ctx);
  if (await addReply(input.thread, input.body, input, ctx)) await ctx.event.emit("message_posted", { thread: input.thread, channel });
  return { thread: input.thread };
}

/** A post by its id: a thread, for its opening post, or a reply in one. */
async function onePost(id: string, ctx: Context) {
  const [thread] = await ctx.db.query("SELECT id, id AS thread_id, author, profile, author_user, author_agent, body FROM threads WHERE id = ?", [id]);
  if (thread) return { ...thread, opens: true } as any;
  const [message] = await ctx.db.query("SELECT id, thread_id, author, profile, author_user, author_agent, body FROM messages WHERE id = ?", [id]);
  if (!message) throw new Error(`No post ${id}`);
  return { ...message, opens: false } as any;
}

/** People can change what they or their agents wrote, and an agent only what it wrote itself. This goes by what the host
 *  says about the caller, never by `profile`. A post from before the board kept ids goes by its author's name, and as
 *  nothing says which agent wrote one of those, no agent can change it. */
function canEdit(post: any, ctx: Context) {
  const agent = agentOf(ctx);
  if (post.author_user === null) return agent === null && post.author === nameOf(ctx);
  return post.author_user === ctx.actor.user && (agent === null || post.author_agent === agent);
}
/** Someone who looks after the board can also delete what others wrote, such as a secret. */
const canDelete = (post: any, ctx: Context) =>
  canEdit(post, ctx) || (agentOf(ctx) === null && ["editor", "admin"].includes(ctx.actor.role ?? ""));

async function edit_post(input: any, ctx: Context) {
  input = given("edit_post", input);
  const post = await onePost(input.id, ctx);
  if (!canEdit(post, ctx)) throw new Error("Only whoever wrote a post can edit it");
  // Saving the same text again isn't an edit.
  await ctx.db.exec(`UPDATE ${post.opens ? "threads" : "messages"} SET body = ?, search_text = ?, search_shifts = ?, edited_at = ? WHERE id = ? AND body <> ?`,
    [input.body, ...searchOf(input.body, post.author, post.profile), ctx.now, post.id, input.body]);
  if (!post.opens) await changeNote(post, input.body, ctx);
  await changed(post.thread_id, ctx);
  return { id: post.id, thread: post.thread_id };
}

/** A task keeps its latest note, which is also a reply. What's taken out of one has to go from the other. */
const changeNote = (post: any, note: string | null, ctx: Context) =>
  ctx.db.exec("UPDATE tasks SET note = ? WHERE thread_id = ? AND note = ?", [note, post.thread_id, post.body]);

async function delete_post(input: any, ctx: Context) {
  input = given("delete_post", input);
  const post = await onePost(input.id, ctx);
  if (!canDelete(post, ctx)) throw new Error("Only whoever wrote a post, or an editor of this board, can delete it");
  if (!post.opens) {
    await changeNote(post, null, ctx);
    await ctx.db.exec("DELETE FROM messages WHERE id = ? AND thread_id = ?", [post.id, post.thread_id]);
    // Without the reply, the thread was last active at its latest other reply, or when its task last changed hands.
    await ctx.db.exec(
      `UPDATE threads SET replies = (SELECT COUNT(*) FROM messages WHERE thread_id = threads.id),
         updated_at = MAX(created_at, COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = threads.id), 0),
           COALESCE((SELECT k.updated_at FROM tasks k WHERE k.thread_id = threads.id), 0)) WHERE id = ?`, [post.thread_id]);
    await changed(post.thread_id, ctx);
    return { id: post.id, thread: post.thread_id };
  }
  const [task] = await ctx.db.query("SELECT status FROM tasks WHERE thread_id = ?", [post.id]);
  if (task) await blockDependents(post.id, ctx);
  await ctx.db.exec("DELETE FROM messages WHERE thread_id = ?", [post.id]);
  await ctx.db.exec("DELETE FROM task_needs WHERE task_id = ? OR needs_id = ?", [post.id, post.id]);
  await ctx.db.exec("DELETE FROM tasks WHERE thread_id = ?", [post.id]);
  // The thread goes last, so that this can be tried again if it stops halfway.
  await ctx.db.exec("DELETE FROM threads WHERE id = ?", [post.id]);
  await (task ? ctx.event.emit("task_deleted", { task: post.id }) : changed(post.id, ctx));
  return { id: post.id, thread: null };
}

/** Unfinished tasks that need an unfinished one. */
const DEPENDENTS = (columns: string) => `SELECT ${columns} FROM task_needs n JOIN tasks d ON d.thread_id = n.needs_id JOIN tasks k ON k.thread_id = n.task_id
  WHERE n.needs_id = ? AND d.status <> 'done' AND k.status <> 'done'`;
const NEED_DELETED = "A task that this one needed was deleted before it was done. Unblock this one if it can go ahead without it.";

/** Before an unfinished task is deleted, says so in every unfinished task that needs it, and blocks those that are
 *  ready. Nobody did its work, so a person decides whether they can go ahead. One that already waits for a person keeps
 *  its own question, and whoever answers that sees this under it. */
async function blockDependents(id: string, ctx: Context) {
  const dependents = await ctx.db.query(DEPENDENTS("n.task_id"), [id]);
  for (const { task_id } of dependents) {
    const { changes } = await ctx.db.exec(
      "UPDATE tasks SET status = 'blocked', note = ?, token = NULL, lease_until = NULL, updated_at = ? WHERE thread_id = ? AND status = 'ready'",
      [NEED_DELETED, Date.now(), task_id]);
    await touch(task_id, ctx);
    await addReply(task_id, NEED_DELETED, {}, ctx);
    await (changes ? ctx.event.emit("task_blocked", { task: task_id }) : changed(task_id, ctx));
  }
}

// An agent may well want several tasks with the same words, such as one for each reviewer, so only the page's form asks
// for `once`.
const task_create = async (input: any, ctx: Context) => createTask(given("task_create", input), ctx, false);

async function createTask(input: any, ctx: Context, once: boolean) {
  const needs: string[] = [...new Set<string>(input.needs ?? [])];
  if (needs.length) {
    const found = await ctx.db.query(`SELECT thread_id FROM tasks WHERE thread_id IN (${marks(needs)})`, needs);
    const missing = needs.filter((n) => !found.some((r) => r.thread_id === n));
    if (missing.length) throw new Error(`No task ${missing.join(", ")}`);
  }
  // The task's own row goes in last, so nobody can claim it before what it needs is there.
  const { id } = await addThread(input, ctx, once);
  if (needs.length) {
    await ctx.db.exec(`INSERT INTO task_needs (task_id, needs_id) VALUES ${needs.map(() => "(?, ?)").join(", ")}`, needs.flatMap((n) => [id, n]));
  }
  const now = Date.now();
  // The second half of a double click finds the row there already.
  const { changes } = await ctx.db.exec("INSERT OR IGNORE INTO tasks (thread_id, owner, assigned_profile, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [id, ctx.actor.user, input.assigned_profile ?? null, now, now]);
  if (changes) await announceReady([id], ctx);
  return { id };
}

/** Says which of these tasks can be claimed now, and gives how many can. */
async function announceReady(ids: string[], ctx: Context) {
  if (!ids.length) return 0;
  const rows = await ctx.db.query(
    `SELECT thread_id FROM tasks WHERE status = 'ready' AND thread_id IN (${marks(ids)}) AND thread_id NOT IN (${WAITING})`, ids);
  for (const r of rows) await ctx.event.emit("task_ready", { task: r.thread_id });
  return rows.length;
}

const leaseOf = (input: any) => Date.now() + Math.min(Math.max(input.lease_seconds ?? LEASE_SECONDS, MIN_LEASE_SECONDS), DAY_SECONDS) * 1000;

/** Gives a task to the caller, under `name`. */
const HOLD = "status = 'claimed', holder = ?, holder_user = ?, holder_agent = ?, holder_person = ?, token = ?, lease_until = ?, epoch = epoch + 1, note = NULL, updated_at = ?";
const holdParams = (name: string, token: string, until: number, ctx: Context) => [name, ctx.actor.user, agentOf(ctx), nameOf(ctx), token, until, Date.now()];

// One UPDATE picks the task and takes it, so two agents can never claim the same one.
async function task_claim(input: any, ctx: Context) {
  input = given("task_claim", input);
  await reclaim(ctx);
  const who = profileOf(input, ctx) ?? ctx.actor.user;
  const token = crypto.randomUUID();
  const where = [CLAIMABLE, "k.owner = ?"];
  const params: any[] = [input.from ?? ctx.actor.user];
  if (input.id) { where.push("k.thread_id = ?"); params.push(input.id); }
  else { where.push("(k.assigned_profile IS NULL OR k.assigned_profile = ?)"); params.push(who); }
  if (input.channel) { where.push("t.channel = ?"); params.push(input.channel); }
  const { changes } = await ctx.db.exec(
    `UPDATE tasks SET ${HOLD}
     WHERE thread_id = (SELECT k.thread_id FROM tasks k JOIN threads t ON t.id = k.thread_id
       WHERE ${where.join(" AND ")} ORDER BY k.created_at, k.thread_id LIMIT 1)`,
    [...holdParams(profileOf(input, ctx) ?? nameOf(ctx), token, leaseOf(input), ctx), ...params],
  );
  if (!changes) {
    if (input.id) throw new Error(`Task ${input.id} can't be claimed: read it to see its status and what it's waiting on`);
    return { task: null };
  }
  const [mine] = await ctx.db.query("SELECT thread_id, epoch FROM tasks WHERE token = ?", [token]);
  await touch(mine.thread_id, ctx);
  await changed(mine.thread_id, ctx);
  return { task: (await oneThread(mine.thread_id, ctx)).thread, epoch: mine.epoch, token };
}

const LOST = "claim_lost: someone else holds this task now, or it was settled";

async function task_renew(input: any, ctx: Context) {
  input = given("task_renew", input);
  const until = leaseOf(input);
  const extend = async (status: string) => (await ctx.db.exec(
    "UPDATE tasks SET status = 'claimed', lease_until = ? WHERE thread_id = ? AND epoch = ? AND token = ? AND status = ?",
    [until, input.id, input.epoch, input.token, status])).changes > 0;
  if (!(await extend("claimed"))) {
    // One whose lease ran out is ready until now.
    if (!(await extend("ready"))) throw new Error(LOST);
    await changed(input.id, ctx);
  }
  return { lease_until: iso(until) };
}

// An agent needs the token of the latest claim, which goes when the task is settled or given back. One whose lease ran
// out still succeeds if nobody else claimed the task since. A person can settle a task of their own at any time.
async function settle(status: "done" | "failed" | "blocked", input: any, ctx: Context) {
  const agent = isAgent(input, ctx);
  if (agent && !(input.epoch && input.token)) throw new Error("Give the epoch and token from task_claim");
  const { changes } = await ctx.db.exec(
    `UPDATE tasks SET status = ?, note = ?, token = NULL, lease_until = NULL, updated_at = ? WHERE thread_id = ? AND ${
      agent ? "epoch = ? AND token = ?" : "status <> 'done' AND owner = ?"}`,
    [status, input.note ?? null, Date.now(), input.id, ...(agent ? [input.epoch, input.token] : [ctx.actor.user])],
  );
  if (!changes) throw new Error(agent ? LOST : `Task ${input.id} isn't an open task of yours`);
  await touch(input.id, ctx);
  if (input.note) await addReply(input.id, input.note, input, ctx);
  await ctx.event.emit(`task_${status}`, { task: input.id });
  if (status === "done") {
    const next = await ctx.db.query("SELECT task_id FROM task_needs WHERE needs_id = ?", [input.id]);
    await announceReady(next.map((r) => r.task_id), ctx);
  }
  return { id: input.id, status };
}

const task_complete = async (input: any, ctx: Context) => {
  input = given("task_complete", input);
  return settle(input.failed ? "failed" : "done", input, ctx);
};
const task_block = async (input: any, ctx: Context) => settle("blocked", given("task_block", input), ctx);

/** Makes a task ready again if `where` still holds, and says whether it did. Of two people who try at once, one does.
 *  It's held for a moment while the note goes in, so whoever claims it next sees the note. If this stops halfway, the
 *  lease runs out and the task is ready anyway. */
async function makeReady(where: string, params: any[], input: any, ctx: Context) {
  const token = crypto.randomUUID();
  const { changes } = await ctx.db.exec(`UPDATE tasks SET ${HOLD} WHERE thread_id = ? AND ${where}`,
    [...holdParams(nameOf(ctx), token, Date.now() + 10_000, ctx), input.id, ...params],
  );
  if (!changes) return false;
  await touch(input.id, ctx);
  if (input.note) await addReply(input.id, input.note, input, ctx);
  await ctx.db.exec("UPDATE tasks SET status = 'ready', holder = NULL, holder_user = NULL, holder_agent = NULL, holder_person = NULL, token = NULL, lease_until = NULL WHERE thread_id = ? AND token = ?", [input.id, token]);
  // One that still waits on another task can't be claimed, but it no longer waits for a person.
  if (!(await announceReady([input.id], ctx))) await changed(input.id, ctx);
  return true;
}

async function task_unblock(input: any, ctx: Context) {
  input = given("task_unblock", input);
  if (isAgent(input, ctx)) throw new Error("Only a person can unblock a task");
  if (!(await makeReady("status IN ('blocked', 'failed') AND owner = ?", [ctx.actor.user], input, ctx))) {
    const { thread: { task } } = await oneThread(input.id, ctx);
    if (task?.status !== "blocked" && task?.status !== "failed") throw new Error(`Task ${input.id} isn't blocked or failed`);
    throw new Error(`Task ${input.id} isn't yours to unblock. Reply in its thread instead`);
  }
  return { id: input.id, status: "ready" };
}

async function task_release(input: any, ctx: Context) {
  input = given("task_release", input);
  const agent = isAgent(input, ctx);
  if (agent && !(input.epoch && input.token)) throw new Error("Give the epoch and token from task_claim");
  const released = await makeReady(agent ? "epoch = ? AND token = ?" : "status = 'claimed' AND owner = ?",
    agent ? [input.epoch, input.token] : [ctx.actor.user], input, ctx);
  if (!released) throw new Error(agent ? LOST : `Task ${input.id} isn't a claimed task of yours`);
  return { id: input.id, status: "ready" };
}

async function task_reopen(input: any, ctx: Context) {
  input = given("task_reopen", input);
  if (isAgent(input, ctx)) throw new Error("Only a person can reopen a task");
  if (!(await makeReady("status = 'done' AND owner = ?", [ctx.actor.user], input, ctx))) throw new Error(`Task ${input.id} isn't a done task of yours`);
  return { id: input.id, status: "ready" };
}

// ---- The page ----
// Plain links and forms on one URL: ?channel=, ?thread=, ?q= or ?new=1. No scripts, and the CSP allows none.

const esc = (s: unknown) => {
  const text = String(s ?? "");
  if (!/[&<>"']/.test(text)) return text;
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
};
const unescape = (html: string) =>
  html.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The reader's own date and time. Core says their offset in `now`. */
function local(time: string, ctx: Context) {
  const [, sign, h, m] = /([+-])(\d\d):(\d\d)$/.exec(ctx.now) ?? ["", "+", "00", "00"];
  const minutes = (sign === "-" ? -1 : 1) * (Number(h) * 60 + Number(m));
  const d = new Date(Date.parse(time) + minutes * 60_000);
  const hour = d.getUTCHours();
  return {
    day: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`, weekday: DAYS[d.getUTCDay()], year: d.getUTCFullYear(),
    clock: `${hour % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}${minutes ? "" : " UTC"}`,
  };
}

/** How long ago, or the date once that says more, or else `word`. Hovering gives the exact time. */
function when(time: string, ctx: Context, word?: string) {
  const { day, weekday, year, clock } = local(time, ctx);
  const now = Date.parse(ctx.now) || Date.now();
  const s = Math.max(0, Math.floor((now - Date.parse(time)) / 1000));
  const shown = s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago`
    : s < 604800 ? `${Math.floor(s / 86400)}d ago` : year === local(iso(now), ctx).year ? day : `${day} ${year}`;
  return `<time datetime="${esc(time)}" title="${weekday} ${day} ${year}, ${clock}">${word ?? shown}</time>`;
}

const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** A name for people to read: `claude-code` is Claude Code, `users/kim` is Kim, and an id is nobody's name. */
function human(name: string | null | undefined) {
  const last = String(name ?? "").trim().replace(/^.*\//s, "");
  if (!last || /^[0-9a-f-]{20,}$/i.test(last)) return "Someone";
  if (/[A-Z\s]/.test(last)) return last;
  return last.replace(/@.*/s, "").replace(/[-_.]+/g, " ").trim().replace(/(^| )./g, (start) => start.toUpperCase()) || "Someone";
}

// Markdown, as agents write it. Everything is escaped before any tag goes in, and only http, https and mailto become links.
const LINK = "https?:\\/\\/(?:[^\\s()<>]|\\([^\\s()<>]*\\))+"; // An address may hold pairs of brackets.
const URL_OR_MAIL = `(?:${LINK}|mailto:[^\\s()<>@:]+@[^\\s()<>]+)`;
const TITLE = "(?:\\s+\"[^\"\\n]*\")?";
const RULES = {
  imageLink: rule(`\\[!\\[([^\\[\\]\\n]*)\\]\\([^\\s()]*${TITLE}\\)\\]\\((${LINK})${TITLE}\\)`),
  image: rule(`!\\[([^\\[\\]\\n]*)\\]\\((?:(${LINK})|[^\\s()]*)${TITLE}\\)`),
  link: rule(`\\[([^\\[\\]\\n]+)\\]\\((${URL_OR_MAIL})${TITLE}\\)`),
  bare: rule(URL_OR_MAIL.replaceAll("<>", "<>\\u0001\\u0002")),
  // Stars inside a word are sums and globs, such as 2*3*4.
  stars: rule("(^|[^\\p{L}\\p{N}*])\\*([^*\\s]|[^*\\s][^*]*[^*\\s])\\*(?![\\p{L}\\p{N}*])", "u"),
  lines: rule("(^|[\\s(])_([^_\\s]|[^_\\s][^_]*[^_\\s])_(?=[\\s).,;:!?]|$)"),
  literals: rule("`+|\\\\"),
  /** Three stars are both bold and slanted. More are only bold. */
  both: rule("(?<!\\*)\\*{3}(?!\\*)"),
  bold: rule("\\*{2,}"),
  struck: rule("~~"),
  /** What `inline` puts in place of HTML it has already made. */
  kept: rule("\\u0001(\\d+)\\u0002"),
};
const anchor = (url: string, kind = "") => `<a${kind} href="${esc(url)}" target="_blank" rel="noopener noreferrer">`;

// Drawing Markdown takes time by its lines, how deep they are nested and how many marks they have, not by its size
// alone. So it counts what it does, at 0.1 microseconds or less for each, and stops when a page has done enough.
const LINE_COST = 200;
const INLINE_COST = 90;
/** For a line that is only looked at, such as one of code. */
const LOOK_COST = 15;
/** For a piece of code, a link, an escaped mark, or a mark of bold, struck or slanted words. */
const MARK_COST = 60;
/** What one page may spend on its posts, one post on a page of many, and the previews of those that need more. */
const PAGE_WORK = 4_500_000;
const POST_WORK = 2_500_000;
const PREVIEW_WORK = 500_000;
/** What's left to spend. Titles and lists are short, so only the text of posts has a limit. */
let work = Infinity;
const TOO_MUCH = "too much Markdown";
function spend(cost: number) {
  work -= cost;
  if (work < 0) throw new Error(TOO_MUCH);
}

/** A text as HTML, or null when that takes more than `most`. Also gives what it took. */
function drawn(text: string, most: number): [html: string | null, cost: number] {
  work = most;
  try {
    const html = markdown(text);
    return [html, most - work];
  } catch (error: any) {
    if (error.message !== TOO_MUCH) throw error;
    return [null, most];
  } finally {
    work = Infinity;
  }
}

// In the app's own JavaScript engine every `split`, `matchAll` and `[...x]` takes about as long as drawing a whole line
// does, so what runs for each line goes without them.

/** A text cut at each match of a rule without groups. The matches are at the odd places. */
function cut(text: string, { all, parts }: ReturnType<typeof rule>) {
  if (text.length > SHORT) return text.split(parts);
  const pieces: string[] = [];
  let from = 0;
  text.replace(all, (mark, at) => {
    pieces.push(text.slice(from, at), mark);
    from = at + mark.length;
    return "";
  });
  pieces.push(text.slice(from));
  return pieces;
}

/** Gives each escaped mark to `show`, and each piece of code with the backticks around it. A backslash is only an escape
 *  outside code, so whichever comes first wins. Code ends at the next run of as many backticks. */
function literals(text: string, show: (mark: string, code?: string) => string) {
  if (!text.includes("`") && !text.includes("\\")) return text;
  const pieces = cut(text, RULES.literals);
  // Where the runs of each length are, and which of those comes next. Most code ends at the very next run, and needs none
  // of this.
  let runs: Map<number, { at: number[]; next: number }> | undefined;
  const nextRun = (length: number, after: number) => {
    if (!runs) {
      runs = new Map();
      for (let i = 1; i < pieces.length; i += 2) {
        if (pieces[i] === "\\") continue;
        const same = runs.get(pieces[i].length);
        if (same) same.at.push(i);
        else runs.set(pieces[i].length, { at: [i], next: 0 });
      }
    }
    const same = runs.get(length);
    while (same && same.at[same.next] <= after) same.next++;
    return same?.at[same.next];
  };
  const out = [pieces[0]];
  for (let i = 1; i < pieces.length; i += 2) {
    let mark = pieces[i];
    if (mark === "\\") {
      const after = pieces[i + 1];
      if (after || i + 2 > pieces.length - 1) {
        spend(LOOK_COST);
        if (/^[!-/:-@[-`{-~]/.test(after)) {
          spend(MARK_COST);
          out.push(show(mark + after[0]), after.slice(1));
        } else out.push(mark, after);
        continue;
      }
      // It escapes the mark right after it, which leaves the rest of a run of backticks.
      i += 2;
      spend(MARK_COST);
      out.push(show(mark + pieces[i][0]));
      mark = pieces[i].slice(1);
      if (!mark) { out.push(pieces[i + 1]); continue; }
    }
    const end = pieces[i + 2] === mark ? i + 2 : nextRun(mark.length, i);
    if (end === undefined) {
      spend(LOOK_COST);
      out.push(mark, pieces[i + 1]);
      continue;
    }
    spend(MARK_COST);
    let code = pieces[i + 1];
    if (end > i + 2) {
      const inside: string[] = [];
      for (let n = i + 1; n < end; n++) inside.push(pieces[n]);
      code = inside.join("");
    }
    out.push(show(mark, code), pieces[end + 1]);
    i = end;
  }
  return out.join("");
}

/** The text without the letters at its end that `test` fits. */
function trimEnd(text: string, test: RegExp) {
  let end = text.length;
  while (end && test.test(text[end - 1])) end--;
  return text.slice(0, end);
}

/** Puts a tag around what's between two marks, such as ** or ~~. A mark only starts one before a letter, and only ends
 *  one after a letter. It goes through the text once, as someone may well post thousands of marks that never end. */
function paired(html: string, mark: string, marks: ReturnType<typeof rule>, open: string, close: string) {
  if (!html.includes(mark)) return html;
  const size = mark.length;
  const pieces = cut(html, marks);
  spend((pieces.length >> 1) * MARK_COST);
  const extra = (i: number) => pieces[i].slice(size);
  const isSpace = (c = " ") => !c.trim();
  let from = 0;
  for (let i = 1; i < pieces.length; i += 2) {
    const wide = pieces[i].length > size;
    if (from && (wide || !isSpace(pieces[i - 1].at(-1)))) {
      pieces[from] = open + extra(from);
      pieces[i] = extra(i) + close;
      from = 0;
    // Stars after a digit are sums, such as 2**3.
    } else if (!from && (wide || !isSpace(pieces[i + 1][0])) && (pieces[i][0] !== "*" || size > 2 || !/\d$/.test(pieces[i - 1].slice(-1)))) from = i;
  }
  return pieces.join("");
}

/** Pays for each `mark` in a text, before a pattern looks at them all. */
function spendOnEach(html: string, mark: string) {
  for (let at = html.indexOf(mark); at >= 0; at = html.indexOf(mark, at + 1)) spend(MARK_COST);
}

/** Bold, struck and slanted words, in text that's escaped already. Most text has few of these marks, so each is only
 *  looked for when it's there. */
function emphasis(html: string) {
  html = paired(html, "***", RULES.both, "<strong><em>", "</em></strong>");
  html = paired(html, "**", RULES.bold, "<strong>", "</strong>");
  html = paired(html, "~~", RULES.struck, "<s>", "</s>");
  const slanted = (_: string, before: string, text: string) => `${before}<em>${text}</em>`;
  spendOnEach(html, "*");
  if (html.includes("*")) html = replaceEach(html, RULES.stars, slanted);
  spendOnEach(html, "_");
  return html.includes("_") ? replaceEach(html, RULES.lines, slanted) : html;
}

function inline(text: string): string {
  spend(INLINE_COST + text.length);
  // Nothing in it is Markdown or an address.
  if (!/[\\`*_~[:\u0001-\u0003]/.test(text)) return esc(text);
  // No code, link or address either.
  if (!/[\\`[:\u0001-\u0003]/.test(text)) return emphasis(esc(text));
  const kept: string[] = [];
  const keep = (html: string) => {
    spend(MARK_COST);
    return `\u0001${kept.push(html) - 1}\u0002`;
  };
  const restore = (html: string): string => replaceEach(html, RULES.kept, (_, i) => {
    const html = kept[Number(i)];
    return html.includes("\u0001") ? restore(html) : html;
  });
  const image = (alt: string, url?: string) => {
    const label = `Image${alt.trim() ? `: ${esc(alt.trim())}` : ""}`;
    return keep(url ? `${anchor(url, ' class="image"')}${label}</a>` : `<span class="image">${label}</span>`);
  };
  /** Gives each bare address to `show`, without the punctuation that ends its sentence. */
  const addresses = (s: string, show: (url: string) => string) => !s.includes(":") ? s : replaceEach(s, RULES.bare, (found) => {
    const url = trimEnd(found, /[.,;:!?'"*_~]/);
    return `${keep(show(url))}${found.slice(url.length)}`;
  });
  // A link can't hold another, so an address or image in its label is only text.
  const unlinked = (label: string) => replaceEach(addresses(label, esc), RULES.kept, (_, i) =>
    keep(kept[Number(i)].replace(/^<a class="image"[^>]*>(.*)<\/a>$/, '<span class="image">$1</span>')));
  let marked = literals(text.replace(/[\u0001-\u0003]/g, ""),
    (mark, code) => keep(code === undefined ? esc(mark[1]) : `<code>${esc(code.trim() || code)}</code>`));
  if (marked.includes("](")) {
    marked = replaceEach(marked, RULES.imageLink, (_, alt, url) => image(alt, url));
    marked = replaceEach(marked, RULES.image, (_, alt, url) => image(alt, url));
    marked = replaceEach(marked, RULES.link, (_, label, url) => `${keep(anchor(url))}${unlinked(label)}${keep("</a>")}`);
  }
  marked = addresses(marked, (url) => `${anchor(url)}${esc(url.replace(/^mailto:/, ""))}</a>`);
  return restore(emphasis(esc(marked)));
}

/** The words of one line, without its Markdown marks. */
const plain = (line: string): string => words(inline(line));
const words = (html: string) => unescape(html.replace(/<[^>]+>/g, "")).trim();

const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
// Backticks later in the line make it code in a sentence, not the start of a block.
const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_END = /^\s*(`{3,}|~{3,})\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** Whether a line may start something other than a paragraph. */
const STARTS_BLOCK = /^\s*(?:#{1,6}\s|>|`{3}|~{3}|(?:[-*+]|\d{1,9}[.)])\s|[-*_][-*_\s]*$)/;
/** Words with nothing in them that Markdown or HTML could mean something by. */
const PLAIN = /^[A-Za-z][^\\`*_~[:&<>"'\u0001-\u0003]*$/;
/** A heading's marks and its text, without the marks that may end it after a space. */
function headingOf(line: string): [marks: string, text: string] | null {
  const [, marks, all] = /^(#{1,6})\s+(\S.*)$/.exec(line) ?? [];
  if (!marks) return null;
  const text = trimEnd(all, /\s/);
  const open = trimEnd(text, /#/);
  return [marks, /\s$/.test(open.slice(-1)) ? trimEnd(open, /\s/) : text];
}
/** Splits a table's row. A pipe in code, or after a backslash, is text. */
function cells(row: string) {
  const line = literals(row, (mark, code) =>
    (code === undefined ? mark : mark + code + mark).replaceAll("\\|", "|").replaceAll("|", "\u0003")).trim().replace(/^\||\|$/g, "");
  const found: string[] = [];
  for (let at = 0; at <= line.length;) {
    const end = line.indexOf("|", at);
    found.push(inline(line.slice(at, end < 0 ? line.length : end).replaceAll("\u0003", "|").trim()));
    at = end < 0 ? line.length + 1 : end + 1;
  }
  return found;
}

/** The line of dashes under a table's head. */
const isTableRule = (line = "") => line.includes("|") && /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/.test(line.trim());

const markdown = (source: string) => blocks(source.replace(/\r\n?/g, "\n").split("\n"), 0);

function blocks(lines: string[], depth: number): string {
  // Each level goes through its lines again.
  spend(lines.length * LOOK_COST);
  if (depth > 6) return `<p>${esc(lines.join("\n"))}</p>`;
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  /** Takes lines from `i` for as long as `test` holds, and gives them with the index after them. */
  const take = (i: number, test: (line: string) => boolean): [string[], number] => {
    let end = i;
    while (end < lines.length && test(lines[end])) end++;
    return [lines.slice(i, end), end];
  };
  let i = 0;
  while (i < lines.length) {
    spend(LINE_COST);
    const line = lines[i];
    const fence = FENCE.exec(line)?.[1];
    const heading = headingOf(line);
    const item = ITEM.exec(line);
    if (fence) {
      flush();
      const [code, end] = take(i + 1, (l) => !FENCE_END.exec(l)?.[1].startsWith(fence));
      out.push(`<pre tabindex="0"><code>${esc(code.join("\n"))}</code></pre>`);
      i = end + 1;
    } else if (!line.trim()) {
      flush();
      i++;
    } else if (heading) {
      flush();
      const level = heading[0].length < 3 ? "h3" : "h4";
      out.push(`<${level}>${inline(heading[1])}</${level}>`);
      i++;
    } else if (HR.test(line)) {
      flush();
      out.push("<hr>");
      i++;
    } else if (/^\s*>/.test(line)) {
      flush();
      const [quoted, end] = take(i, (l) => /^\s*>/.test(l));
      out.push(`<blockquote>${blocks(quoted.map((l) => l.replace(/^\s*> ?/, "")), depth + 1)}</blockquote>`);
      i = end;
    } else if (line.includes("|") && isTableRule(lines[i + 1])) {
      flush();
      const [rows, end] = take(i + 2, (l) => l.includes("|"));
      // The colons in the line of dashes say which side a column keeps to.
      const sides = cells(lines[i + 1]).map((c) => c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : c.startsWith(":") ? "left" : "");
      const row = (l: string, tag: string) => `<tr>${cells(l).map((c, n) => `<${tag}${sides[n] ? ` style="text-align:${sides[n]}"` : ""}>${c}</${tag}>`).join("")}</tr>`;
      out.push(`<div class="table" tabindex="0"><table><thead>${row(line, "th")}</thead><tbody>${rows.map((l) => row(l, "td")).join("")}</tbody></table></div>`);
      i = end;
    } else if (item) {
      flush();
      const indent = item[1].length;
      const ordered = /\d/.test(item[2]);
      const lead = `${item[1]}${item[2]} `;
      const depthOf = (l: string) => /^\s*/.exec(l)![0].length;
      const items: string[] = [];
      while (i < lines.length) {
        spend(LINE_COST);
        // Most items start just as the first one did. Reading those without a match makes nothing to clean up, which is
        // what takes the time in a post with tens of thousands of them.
        let words = !ordered && lines[i].startsWith(lead) ? lines[i].slice(lead.length) : "";
        // The next line's first letter, when there is one. A space there may mean that it's part of this item.
        const after = lines[i + 1]?.[0];
        const alone = after && after !== " " && after !== "\t";
        if (alone && PLAIN.test(words)) {
          items.push(`<li>${words}</li>`);
          i++;
          continue;
        }
        if (!/^\S/.test(words)) {
          const next = ITEM.exec(lines[i]);
          if (!next || next[1].length !== indent || /\d/.test(next[2]) !== ordered) break;
          words = next[3];
        }
        const starts = STARTS_BLOCK.test(words);
        // Three dashes are a line across the page, also with spaces between them.
        if (starts && HR.test(lines[i])) break;
        i++;
        const box = words[0] === "[" ? /^\[[ x]\]\s+/i.exec(words)?.[0] : undefined;
        const text = box ? `${box[1] === " " ? BOXES.empty : BOXES.ticked} ${words.slice(box.length)}` : words;
        const open = box ? '<li class="box">' : "<li>";
        if (!starts && alone) {
          items.push(`${open}${inline(text)}</li>`);
          continue;
        }
        // What's indented under an item belongs to it, also after blank lines.
        const under: string[] = [];
        let blanks = 0;
        for (; i < lines.length; i++) {
          spend(LOOK_COST);
          if (!lines[i].trim()) blanks++;
          else if (depthOf(lines[i]) >= indent + (blanks ? 2 : 1)) {
            for (; blanks; blanks--) under.push("");
            under.push(lines[i]);
          } else break;
        }
        const trim = under.filter(Boolean).reduce((least, l) => Math.min(least, depthOf(l)), Infinity);
        // The first words sit beside the number or dot, so they need no paragraph of their own.
        const html = !under.length && !starts ? inline(text) : blocks([text].concat(under.map((l) => l.slice(trim))), depth + 1).replace(/^<p>(.*?)<\/p>/, "$1");
        items.push(`${open}${html}</li>`);
      }
      out.push(ordered ? `<ol start="${parseInt(item[2], 10)}">${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else {
      para.push(line);
      i++;
    }
  }
  flush();
  return out.join("");
}

/** Lines with no words of their own. */
const isBare = (line: string) => !line.trim() || FENCE.test(line) || HR.test(line) || isTableRule(line);

/** How much of a long post a list looks at. It shows far less. */
const PREVIEW = 4000;
/** This cuts neither an emoji nor the end of a line in two. */
const head = (body: string) => body.slice(0, PREVIEW).replace(/[\ud800-\udbff\r]$/, "");

/** Cuts at a word, so that at most `max` letters show. */
function clip(s: string, max: number) {
  if (s.length <= max || [...s].length <= max) return s;
  const cut = [...s].slice(0, max - 1).join("");
  return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : undefined).replace(LOOSE_END, "")}${CUT}`;
}

/** A post's title, and what's left to read under it, for which it only goes through the start of a long post. The title is its heading, or else its first sentence. One that
 *  can't be lifted out cleanly, such as an item of a list, stays in the text too. */
function split(body: string): { title: string; html: string; rest: string } {
  const start = head(body);
  const lines = start.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => !isBare(l));
  if (at < 0) return { title: "Untitled", html: "Untitled", rest: body };
  const line = lines[at].trim();
  const lift = (text: string, left: string) =>
    ({ title: plain(text), html: inline(text), rest: ([left, ...lines.slice(at + 1)].join("\n") + body.slice(start.length)).replace(/^\n+/, "") });
  // A title set large can't hold a very long text, or a long word that has nowhere to break.
  const fits = (text: string) => Boolean(plain(text)) && [...plain(text)].length <= 200 && !/\S{60,}/.test(plain(text));
  const heading = headingOf(line)?.[1];
  // A first line that goes on after the start stays in the text.
  const first = lines.slice(0, at).every((l) => !l.trim()) && (at < lines.length - 1 || start.length === body.length);
  if (first && heading && fits(heading)) return lift(heading, "");
  if (first && !/^>/.test(line) && !ITEM.test(line) && !(line.includes("|") && isTableRule(lines[at + 1]))) {
    const sentence = /^.{12,}?[.!?](?=\s+[^\s\p{Ll}])/u.exec(line)?.[0] ?? line;
    const left = line.slice(sentence.length).trim();
    // The cut may not fall inside a link, code or bold.
    const whole = [plain(sentence), plain(left)].filter(Boolean).join(" ") === plain(line).replace(/\s+/g, " ");
    if (whole && fits(sentence)) return lift(sentence.replace(/([^.])\.$/, "$1"), left);
  }
  const title = clip(plain(head(line).replace(/^[\s#>]+/, "").replace(ITEM, "$3")) || "Untitled", 90);
  return { title, html: esc(title), rest: body };
}

/** Lines of Markdown as one line of plain text. */
const prose = (lines: string[]) => lines.map((l, i) => {
  if (isBare(l)) return "";
  // A row of a table starts with a pipe, or is in one block with the line of dashes.
  if (/^\s*\|/.test(l) || (l.includes("|") && inTable(lines, i))) return cells(l).map(words).filter(Boolean).join(DOT);
  return plain(l.replace(/^[\s#>]+/, "").replace(ITEM, "$3"));
}).filter(Boolean).join(" ").replace(/\s+/g, " ");

function inTable(lines: string[], i: number) {
  if (isTableRule(lines[i + 1])) return true;
  while (i > 0 && lines[i].includes("|") && !isTableRule(lines[i])) i--;
  return isTableRule(lines[i]);
}

/** A short message, or the start of a long one, as plain text. */
const gist = (body: string) => clip(prose(head(body).split(/\r?\n/).slice(0, 40)), 280);

/** Where the words someone looked for are in a text, in order. They're found as `search` finds them. */
function finds(text: string, words: string[]) {
  const small: string[] = [];
  // Which letter of the text each folded one is from.
  const from: number[] = [];
  const foldPiece = folder();
  let start = 0;
  for (const letters of text.match(LETTERS) ?? []) {
    const piece = foldPiece(letters);
    small.push(piece);
    const isRun = letters.charCodeAt(letters.length - 1) < 0x80;
    for (let i = 0; i < piece.length; i++) from.push(isRun ? start + i : start);
    start += letters.length;
  }
  const folded = small.join("");
  from.push(text.length);
  const spans: { start: number; end: number; word: string }[] = [];
  for (const word of new Set(words.map(fold))) {
    for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length)) spans.push({ start: from[at], end: from[at + word.length], word });
  }
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** Text as HTML, with the words someone looked for marked. */
function highlight(text: string, words: string[]) {
  if (!words.length) return esc(text);
  const html: string[] = [];
  let at = 0;
  for (const { start, end } of finds(text, words)) {
    if (start < at || end <= start) continue;
    html.push(esc(text.slice(at, start)), `<mark>${esc(text.slice(start, end))}</mark>`);
    at = end;
  }
  return html.join("") + esc(text.slice(at));
}

/** The lines of a long post around the first place of each word, as plain text, so that a list never draws all of it. */
function around(body: string, words: string[]) {
  const lines = body.split(/\r?\n/).flatMap((l) => l.length > 1000 ? l.match(/.{1,1000}(?!\S)|.{1,1000}/gu)! : [l]);
  // All at once, as each fold has a cost of its own. It keeps every line's end.
  const folded = fold(lines.join("\n")).split("\n");
  const near = new Set(words.map(fold).map((w) => folded.findIndex((l) => l.includes(w))).filter((i) => i >= 0).flatMap((i) => [i, i + 1, i + 2]));
  return prose(lines.filter((_, i) => near.has(i)));
}

/** The parts of a text around the words someone looked for, or null when it has none of them. */
function excerpt(text: string, words: string[]) {
  const spans: { start: number; end: number }[] = [];
  const seen = new Set<string>();
  for (const { start: at, end: stop, word } of finds(text, words)) {
    if (seen.has(word)) continue;
    seen.add(word);
    const end = Math.max(at + 80, stop);
    const space = text.lastIndexOf(" ", at - 20);
    const start = at <= 30 ? 0 : space > at - 60 ? space + 1 : at;
    const last = spans.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else if (spans.length < 3) spans.push({ start, end });
  }
  if (!spans.length) return null;
  if (spans.length === 1) spans[0].end = Math.max(spans[0].end, spans[0].start + 280);
  return (spans[0].start ? CUT : "") + spans.map(({ start, end }) => {
    if (end >= text.length) return text.slice(start);
    const space = text.lastIndexOf(" ", end);
    // Without a space to cut at, this mustn't leave half an emoji.
    return `${text.slice(start, space > end - 30 ? space : end).replace(/[\ud800-\udbff]$/, "").replace(LOOSE_END, "")}${CUT}`;
  }).join(" ");
}

/** A post's title, and all of how it goes on as plain text. */
function parts(body: string, most: number) {
  const { title, rest } = split(head(body));
  const text = prose(rest.split("\n").slice(0, most));
  // A title that was cut goes on here.
  const start = title.endsWith(CUT) ? title.slice(0, -1) : title;
  const left = text.startsWith(start) ? text.slice(start.length).trim() : text;
  return { title, left: start !== title && left !== text ? GOES_ON + left : left };
}

/** A post in a list: its title, then how it goes on. */
function summary(body: string) {
  const { title, left } = parts(body, 40);
  return { title, rest: clip(left, 280) };
}

const CSS = `
@font-face { font-family: "Allo UI"; src: local("Allo UI Regular"), url("/fonts/AlloUI-Regular.ttf") format("truetype"); font-weight: 400; font-display: swap }
@font-face { font-family: "Allo UI"; src: local("Allo UI Italic"), url("/fonts/AlloUI-Italic.ttf") format("truetype"); font-weight: 400; font-style: italic; font-display: swap }
@font-face { font-family: "Allo UI"; src: local("Allo UI Medium"), url("/fonts/AlloUI-Medium.ttf") format("truetype"); font-weight: 500; font-display: swap }
@font-face { font-family: "Allo UI"; src: local("Allo UI SemiBold"), url("/fonts/AlloUI-SemiBold.ttf") format("truetype"); font-weight: 600; font-display: swap }
@font-face { font-family: "Geist Mono"; src: local("Geist Mono Regular"), url("/fonts/GeistMono-Regular.ttf") format("truetype"); font-weight: 400; font-display: swap }
:root { color-scheme: light dark; --bg: #fff; --side: #fafafa; --code: #f4f4f5; --fill: #ededef; --line: #ececee; --rim: #dcdce0; --field: #a0a0a5; --ink: #111; --dim: #5c5c61; --edge: #6e6e73;
  --bad: #b3261e; --good: #1b7040; --blue: #2563eb; --sans: "Allo UI", Inter, -apple-system, BlinkMacSystemFont, sans-serif; --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace }
@media (prefers-color-scheme: dark) { :root { --bg: #000; --side: #090909; --code: #111; --fill: #1f1f1f; --line: #1c1c1c; --rim: #292929; --field: #505050; --ink: #ededed; --dim: #a0a0a0; --edge: #858585;
  --bad: #f2857b; --good: #7cc596; --blue: #82b4e6 } }
* { box-sizing: border-box }
html { -webkit-text-size-adjust: 100%; scroll-padding-block: 72px 200px }
body { margin: 0; font: 14px/20px var(--sans); -webkit-font-smoothing: antialiased; background: var(--bg); color: var(--ink); display: grid; grid-template-columns: 240px minmax(0, 1fr); min-height: 100dvh }
a { color: inherit; text-decoration: none } strong { font-weight: 600 } mark { background: var(--fill); color: var(--ink); border-radius: 3px }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.4; stroke-linecap: round; stroke-linejoin: round }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }

aside { background: var(--side); border-inline-end: 1px solid var(--line); padding: 16px 8px; position: sticky; top: 0; height: 100dvh; overflow-y: auto }
.links { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1px } .links h2 { font-size: 12px; line-height: 16px; font-weight: 400; color: var(--edge); margin: 18px 10px 6px }
.links a { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 30px; padding: 5px 10px; border-radius: 7px; color: var(--dim) } .links h2 ~ a { padding-inline-start: 22px }
.links a > span:first-child, .links h2 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.links a:focus-visible { outline-offset: -2px }
.links a:hover { color: var(--ink) } .links a[aria-current] { background: var(--fill); color: var(--ink); font-weight: 500 }
.count { flex: none; color: var(--dim); font-weight: 400; font-variant-numeric: tabular-nums }
.search { position: relative; margin: 0 0 12px } .search svg { position: absolute; inset: 0 auto 0 10px; margin-block: auto; color: var(--edge); pointer-events: none }
.search input { padding: 5px 10px 5px 34px }
.top { display: none }

main { width: 100%; max-width: 776px; margin-inline: auto; padding: 24px 28px 40px; min-width: 0 }
.head, .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px } .head { margin-bottom: 12px; min-height: 34px } .bar { margin-bottom: 12px }
h1 { font-size: 20px; line-height: 28px; font-weight: 600; margin: 0; min-width: 0; overflow-wrap: anywhere } main > h2 { font-size: 12px; line-height: 16px; font-weight: 400; color: var(--edge); margin: 28px 0 4px }
.back { display: flex; align-items: center; gap: 4px; min-width: 0; color: var(--dim); min-height: 32px; margin-inline-start: -4px } .back:hover { color: var(--ink) }
.back span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap } .in-app .back { margin-inline-start: 0 }
.tools { display: flex; align-items: center; gap: 8px; flex: none } .tools > .quiet:last-child { margin-inline-end: -8px }
.quiet { font-size: 13px; line-height: 18px; font-weight: 400; display: inline-flex; align-items: center; justify-content: center; min-height: 32px; min-width: 32px; padding: 0 8px; border: 0; border-radius: 8px; background: none; color: var(--dim); white-space: nowrap }
.quiet:hover { background: var(--fill); color: var(--ink); opacity: 1 }
.skip { position: fixed; inset: 8px auto auto 8px; z-index: 3; padding: 8px 14px; border-radius: 8px; background: var(--ink); color: var(--bg); font-weight: 500 } .skip:not(:focus) { clip-path: inset(50%) }
.tabs { display: flex; gap: 16px; margin: 0 0 8px } .tabs a { padding: 4px 0; border-bottom: 2px solid transparent; color: var(--dim) } .tabs a:hover { color: var(--ink) } .tabs a[aria-current] { color: var(--ink); font-weight: 500; border-color: var(--ink) }

.list { margin-inline: -12px }
.row { display: block; position: relative; padding: 14px 12px; border-radius: 8px } .row + .row::before { content: ""; position: absolute; inset: 0 12px auto; border-top: 1px solid var(--line) }
.row:hover { background: var(--code) } .row:focus-visible { outline-offset: -2px }
.row h3 { font-size: 15px; font-weight: 500; line-height: 21px; margin: 0; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden }
.row p.full { -webkit-line-clamp: 3 }
.row p { margin: 1px 0 0; color: var(--dim); overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden }
.who { display: flex; flex-wrap: wrap; font-size: 13px; line-height: 18px; color: var(--edge); margin-inline-start: -16px; clip-path: inset(0 0 0 16px) } .row .who { margin-top: 4px } .who strong { font-weight: 400 }
.who time { white-space: nowrap }
/* Each part has its dot before it. The first dot of a line is cut off, so that a line can wrap at any part. */
:is(.who, .tail) > * { position: relative; max-width: 100%; padding-inline-start: 16px } .who > .tail { display: flex; min-width: 0; padding: 0 } .who > .channel { max-width: 32ch } .cut { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.held { display: flex; flex-wrap: wrap; column-gap: .25em; min-width: 0 } .held > * { max-width: 100%; overflow-wrap: anywhere } .held > :first-child { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden }
:is(.who, .tail) > :not(.tail)::before { content: "·"; content: "·" / ""; position: absolute; inset-inline-start: 6px; color: var(--edge) }
.meta { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px } .meta .who { min-width: 0 }
/* What shows is always 28px. On a phone the button around it is larger. */
.more { display: grid; place-items: center; flex: none; width: 28px; height: 28px; margin: -5px -6px; padding: 0; background: none; color: var(--edge) } .more > * { grid-area: 1 / 1 } .more svg { stroke-width: 2 }
.more::before { content: ""; grid-area: 1 / 1; width: 28px; height: 28px; border-radius: 8px } .more:hover, .more:has(+ :popover-open) { color: var(--ink); opacity: 1 } :is(.more:hover, .more:has(+ :popover-open))::before { background: var(--fill) }
.actions { min-width: 128px; padding: 4px; border: 1px solid var(--rim); border-radius: 10px; background: var(--side); color: var(--ink); box-shadow: 0 8px 24px rgb(0 0 0 / .16) }
/* Under its button. A browser that can't do that shows it at the bottom of the screen. */
@supports (position-area: block-end) { .actions { inset: auto; margin: 4px 0; position-area: block-end span-inline-start; position-try-fallbacks: flip-block } }
@supports not (position-area: block-end) { .actions { inset: auto 0 calc(16px + env(safe-area-inset-bottom)); width: min(320px, 100% - 32px); margin: 0 auto } }
.actions a { display: flex; align-items: center; min-height: 32px; padding: 0 10px; border-radius: 6px; font-size: 13px; line-height: 18px } .actions a:hover { background: var(--fill) } .actions a:focus-visible { outline-offset: -2px }
.ready { color: var(--good) } .claimed { color: var(--blue) } .blocked { color: var(--ink); font-weight: 500 } .failed { color: var(--bad) }

.post { padding: 20px 0; border-top: 1px solid var(--line) } .post:first-of-type { border-top: 0; padding-top: 0 } .post h1 { margin-top: 6px } .post .who strong { color: var(--ink); font-weight: 500 }
.body { margin-top: 8px; font-size: 15px; line-height: 24px; overflow-wrap: anywhere } .body > :first-child { margin-top: 0 } .body > :last-child { margin-bottom: 0 }
.body p, .body ul, .body ol, .body blockquote { margin: 12px 0 } .body pre, .table { margin: 16px 0 } .body h3, .body h4 { font-weight: 600; margin: 24px 0 8px } .body h3 { font-size: 18px } .body h4 { font-size: 16px; line-height: 22px }
.body ul, .body ol { padding-inline-start: 22px } .body li { margin: 4px 0 } .body .box { list-style: none; margin-inline-start: -20px } .body .box > :is(p, ul, ol, pre, blockquote) { margin-inline-start: 20px } .body li > ul, .body li > ol { margin: 4px 0 } .body li > p { margin: 8px 0 }
.body .image { font-size: 13px; border-radius: 4px; padding: 2px 7px; background: var(--fill); text-decoration: none } .body a, .needs a { color: var(--blue); text-decoration: underline; text-decoration-color: color-mix(in srgb, currentColor 40%, transparent); text-underline-offset: 3px } :is(.body, .needs) a:hover { text-decoration-color: currentColor }
.body code { font: 13px/20px var(--mono); background: var(--fill); border-radius: 4px; padding: 1px 5px }
.body pre { background: var(--code); border-radius: 10px; padding: 14px 16px; overflow-x: auto } .body pre code { display: block; width: max-content; font-size: 12.5px; background: none; padding: 0; overflow-wrap: normal }
.body .plain { font: 13px/20px var(--mono); white-space: pre-wrap; background: none; border-radius: 0; padding: 0 }
.body blockquote { border-inline-start: 2px solid var(--rim); padding-inline-start: 14px; color: var(--dim); margin-inline: 0 } .body hr { border: 0; border-top: 1px solid var(--line); margin: 24px 0 }
.table { overflow-x: auto } table { border-collapse: collapse; width: 100%; font-size: 14px; line-height: 20px; overflow-wrap: normal } th, td { border-bottom: 1px solid var(--line); padding: 8px 24px 8px 0; text-align: start; vertical-align: top } :is(th, td):last-child { padding-inline-end: 0 } tbody tr:last-child td { border-bottom: 0 } th { font-size: 13px; font-weight: 500; color: var(--dim) }
.needs { color: var(--dim); margin: 12px 0 0; padding-inline-start: 18px }

input, textarea { font: inherit; color: inherit; background: var(--code); border: 1px solid var(--field); border-radius: 8px; padding: 7px 12px; width: 100% }
::placeholder { color: var(--edge); opacity: 1 }
textarea { display: block; resize: none; field-sizing: content; min-block-size: 6lh; max-block-size: 16lh; padding: 10px 14px; border-radius: 12px }
.composer { display: grid; gap: 10px; margin: 0 0 16px } .composer label { font-size: 13px; line-height: 18px; color: var(--dim); display: grid; gap: 6px } .composer label input { font-size: 14px; line-height: 20px; color: var(--ink) }
main:has(.thread .composer) { padding-bottom: 0 } .thread .composer { position: sticky; bottom: 0; background: var(--bg); border-top: 1px solid var(--line); padding: 12px 0; margin: 0 } .thread textarea { min-block-size: calc(1lh + 22px) }
.acts { display: flex; flex-wrap: wrap; gap: 8px }
/* One line until someone writes in it. It closes a moment late, so what they click under it doesn't move away first. */
.compact textarea { min-block-size: calc(3lh + 22px); transition: min-block-size .15s } .compact .acts { transition: display .15s allow-discrete }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) { gap: 0; transition: gap 0s .4s }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) textarea { min-block-size: calc(1lh + 22px); transition-delay: .4s }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) .acts { display: none; transition-delay: .3s }
@media (prefers-reduced-motion: reduce) { .compact textarea { transition-duration: 0s } }
button, .button { font: 500 13px/18px var(--sans); display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 8px; padding: 7px 14px; background: var(--ink); color: var(--bg); cursor: pointer; white-space: nowrap }
button:hover, .button:hover { opacity: .88 } button.plain { background: var(--fill); color: var(--ink) }
.notice { border-radius: 10px; padding: 10px 14px; margin: 0 0 16px; color: var(--bad); background: var(--code) }
.note { color: var(--dim); margin: 0 0 4px } .composer .note { font-size: 13px; line-height: 18px } .compact .note { margin-bottom: 8px } .compact:is(:focus-within, :has(textarea:not(:placeholder-shown))) .note { margin-bottom: -2px }
.empty { color: var(--dim); margin: 0; padding: 28px 0 }
.confirm { margin: 16px 0 0; padding: 14px 16px; border-radius: 12px; background: var(--code) } .confirm p { margin: 0 0 12px } button.danger { background: var(--bad); color: var(--bg) }
.thread .editing { position: static; border: 0; padding: 8px 0 0 } .earlier { margin: 0; padding: 12px 0; border-top: 1px solid var(--line) } .earlier .quiet { margin-inline-start: -8px }
.older { margin: 12px 0 0 -8px } .body .whole { margin: 8px 0 0 -8px }
@media (prefers-reduced-motion: no-preference) { html:has(#edit-form) { scroll-behavior: smooth } }

@media (max-width: 720px) {
  body { display: block } aside { display: none }
  .top { display: flex; align-items: center; gap: 8px; position: sticky; top: 0; z-index: 2; background: var(--bg); border-bottom: 1px solid var(--line); padding: env(safe-area-inset-top) 6px 0 16px }
  .top details { flex: 1; min-width: 0 } .top summary { display: flex; align-items: center; gap: 6px; min-height: 48px; font-weight: 600; font-size: 16px; cursor: pointer; list-style: none }
  .top summary::-webkit-details-marker { display: none } .top summary > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap } .top summary > svg { color: var(--edge) } .top details[open] summary > svg { rotate: 180deg }
  /* Part of the summary, so a tap on it closes the menu. */
  .top details[open] summary::before { content: ""; position: fixed; inset: calc(49px + env(safe-area-inset-top)) 0 0; background: rgb(0 0 0 / .6); cursor: default }
  .menu { position: absolute; inset: 100% 0 auto; background: var(--side); border-bottom: 1px solid var(--line); padding: 12px 6px; max-height: 80dvh; overflow-y: auto } .menu .search { margin-inline: 10px }
  .links a { min-height: 44px; font-size: 16px } .top .button { width: 44px; height: 44px; padding: 0; background: none; color: var(--ink) } .top .button svg { width: 20px; height: 20px }
  main { padding: 16px 16px calc(32px + env(safe-area-inset-bottom)) } .head { min-height: 0; margin-bottom: 8px } .tools .button { display: none } h1 { font-size: 22px }
  .quiet { min-height: 44px; min-width: 44px } .tools > .quiet, .tools > .quiet:last-child { margin-inline-end: -14px } .head:first-child { margin-top: -12px } .tabs { gap: 20px; margin-bottom: 0 } .tabs a { min-height: 44px; min-width: 44px; text-align: center; font-size: 15px; align-content: center }
  /* The line about a post is as tall as its button, so the button covers nothing else. */
  .more { width: 44px; height: 44px; margin: 0 -14px 0 0 } .meta .who { margin-block: 13px } .post { padding-top: 8px } .post h1, .meta + .body { margin-top: 0 }
  .actions { min-width: 168px } @supports (position-area: block-end) { .actions { margin: 0 14px 0 0 } } .actions a { min-height: 44px; padding-inline: 12px; font-size: 16px } .acts a.quiet { font-size: 15px }
  .bar { margin: -12px 0 4px } .back { min-height: 44px; font-size: 15px } input, textarea, .composer label input { font-size: 16px; line-height: 22px } .acts button { min-height: 44px; font-size: 15px; padding-inline: 18px; border-radius: 12px }
  /* Of three, the first has a line of its own and the others share the next. */
  .acts:has(button:nth-child(3)) button { flex: 1 } .acts:has(button:nth-child(3)) button:first-child { flex-basis: 100% } :is(.search, label) input { min-height: 44px }
  .row h3 { font-size: 16px; line-height: 22px } .body { font-size: 16px } .thread .composer { position: static } textarea { max-block-size: 30dvh }
  .thread .compact { position: sticky } .thread .composer { padding-bottom: calc(12px + env(safe-area-inset-bottom)) }
  /* Inside the app, whose own bar has the name, back and refresh. The page's title opens the channels here. */
  .in-app .top { position: relative; border: 0; background: none; padding-top: 0 } .in-app .top h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
  .in-app .top details[open] summary::before { inset: 48px 0 0 } .in-app .menu { border-top: 1px solid var(--line) }
  .in-app :is(.head, .bar) { display: none } .in-app main { padding-top: 4px }
}
`;

const svg = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const ICONS = { search: svg("M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10Zm3.6-1.4L14 14"), plus: svg("M8 3v10M3 8h10"), down: svg("m4 6 4 4 4-4"), back: svg("M10 3 5 8l5 5"), refresh: svg("M13 8a5 5 0 1 1-1.5-3.5L13 6M13 2.5V6H9.5"), more: svg("M3.5 8h.01M8 8h.01M12.5 8h.01") };

const stuck = (t: any) => t.task?.status === "blocked" || t.task?.status === "failed";
const canPost = (ctx: Context) => ["member", "editor", "admin"].includes(ctx.actor.role ?? "");
const READ_ONLY = "You can read this board but not post on it";
const isMine = (t: any, ctx: Context) => t.task?.owner === ctx.actor.user;
const canUnblock = (t: any, ctx: Context) => stuck(t) && isMine(t, ctx);
const canClaim = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status === "ready" && !t.task.waiting_on.length;
const canRelease = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status === "claimed";
const canReopen = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status === "done";
const canComplete = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status !== "done";

/** Someone's name, and for an agent also whose it is. An agent picks its own name, so it could take a person's. One that
 *  gave no name is only "Agent for Kim". */
function naming(shown: string, owner: string, isAgent: boolean): string[] {
  const [name, person] = [human(shown), human(owner)];
  if (!isAgent) return [name];
  const agent = `Agent${person === "Someone" ? "" : ` for ${person}`}`;
  return name === "Agent" ? [agent] : [name, agent];
}

/** Who wrote a post. */
function byline(m: any) {
  const names = naming(m.profile ?? m.author, m.author, Boolean(m.author_agent || m.profile));
  return names.map((name, i) => `<span class="cut" title="${esc(names.join(DOT))}">${i ? esc(name) : `<strong>${esc(name)}</strong>`}</span>`);
}

/** Who has a claimed task. Without a person's name, it was claimed before the board kept one. */
const holding = ({ holder, holder_agent, holder_person }: any) =>
  naming(holder, holder_person, Boolean(holder_agent || (holder_person && holder !== holder_person)));

/** The line about a post. When it wraps, the time takes the part before it along, so it's never on a line by itself. */
const about = (parts: string[]) => {
  const shown = parts.filter(Boolean);
  return `<div class="who">${shown.slice(0, -2).join("")}<span class="tail">${shown.slice(-2).join("")}</span></div>`;
};

/** A word for how a task stands, or in full also who has it or what it waits on. Under a heading that says no
 *  less, nothing. */
function status({ task }: any, full: boolean, heading = "") {
  if (!task) return "";
  const n = task.waiting_on.length;
  const failed = task.failed_needs.length > 0;
  const [holder, agent] = task.status === "claimed" ? holding(task) : [];
  const [short, long] = failed ? ["Prerequisite failed", "Blocked by failed prerequisite"]
    : n ? ["Waiting", `Waiting on ${n} ${n === 1 ? "task" : "tasks"}`]
    : task.status === "ready" ? ["Ready", task.assigned_profile ? `Ready for ${human(task.assigned_profile)}` : "Ready"]
    : task.status === "claimed" ? ["Claimed", `Claimed by ${holder}`]
    : [task.status[0].toUpperCase() + task.status.slice(1)];
  const text = full ? long ?? short : short;
  if (text === heading) return "";
  // A very long name is cut after two lines, and whose agent it is never is, so an agent can't push that out of sight.
  const whose = agent ? ` (${agent})` : "";
  const kind = failed ? "failed" : n ? "waiting" : esc(task.status);
  return full && whose ? `<span class="held ${kind}" title="${esc(text + whose)}"><span>${esc(text)}</span><span>${esc(whose)}</span></span>`
    : `<span class="cut ${kind}" title="${esc((long ?? short) + whose)}">${esc(text)}</span>`;
}

function row(t: any, ctx: Context, showChannel: boolean, words: string[] = [], heading?: string) {
  const { title, rest } = summary(t.body);
  const source = t.match ?? t.body;
  const found = words.length ? excerpt(t.near !== undefined ? around(t.near, words) : t.match ? prose(source.split(/\r?\n/)) : parts(source, Infinity).left, words) : null;
  const more = found ?? (t.match ? gist(t.match) : stuck(t) && t.task.note ? gist(t.task.note) : rest);
  return `<a class="row" href="?thread=${encodeURIComponent(t.id)}"><h3>${highlight(title, words)}</h3>${
    more ? `<p${found || stuck(t) ? ' class="full"' : ""}>${highlight(more, words)}</p>` : ""}${about([...byline(t), showChannel ? `<span class="cut channel" title="#${esc(t.channel)}">#${esc(t.channel)}</span>` : "",
    status(t, heading !== undefined, heading), t.replies ? `<span>${num(t.replies)} ${t.replies === 1 ? "reply" : "replies"}</span>` : "", when(t.updated_at, ctx)])}</a>`;
}
const list = (threads: any[], ctx: Context, showChannel: boolean, words?: string[], heading?: string) => `<div class="list">${threads.map((t) => row(t, ctx, showChannel, words, heading)).join("")}</div>`;
const older = (query: string, next: string | null) => next ? `<p class="older"><a class="quiet" href="?${query}before=${encodeURIComponent(next)}">Older</a></p>` : "";

/** The one form for writing. Each button says what happens to the text, and only the first needs some. */
function composer(fields: string, label: string, buttons: [action: string, title: string][], draft: string, compact = false) {
  return `<form method="post" class="composer${compact ? " compact" : ""}" id="composer">${fields}<textarea id="reply-input" name="body" required aria-label="${esc(label)}" placeholder="${esc(label)}">${draft ? `\n${esc(draft)}` : ""}</textarea><div class="acts">${
    buttons.map(([action, title], i) => `<button name="action" value="${action}"${i ? ` class="plain"${action === "reply" || action === "task" ? "" : " formnovalidate"}` : ""}>${title}</button>`).join("")}</div></form>`;
}
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${esc(value)}">`;

/** One post of a thread, also one from before the replies that show. */
async function postIn(t: any, id: string | undefined, ctx: Context): Promise<any> {
  if (!id || id === t.id) return id && t;
  const [m] = await ctx.db.query("SELECT id, author, profile, author_user, author_agent, body, created_at, edited_at FROM messages WHERE id = ? AND thread_id = ?", [id, t.id]);
  return m && { ...m, created_at: iso(m.created_at), edited_at: editedOf(m) };
}

/** The line about a post on its thread's page. */
function meta(m: any, t: any, ctx: Context) {
  return about([...byline(m), m.id === t.id ? status(t, true) : "", when(m.created_at, ctx), m.edited_at ? when(m.edited_at, ctx, "edited") : ""]);
}

/** How much of a post shows when the rest is on a page of its own. */
const PREVIEW_LINES = 8;
const PREVIEW_LETTERS = 800;
function opened(text: string) {
  let end = 0;
  for (let n = 0; n < PREVIEW_LINES && end < PREVIEW_LETTERS; n++) {
    const next = text.indexOf("\n", end);
    if (next < 0) { end = text.length; break; }
    end = next + 1;
  }
  if (end <= PREVIEW_LETTERS) return text.slice(0, end).trimEnd();
  const cut = text.slice(0, PREVIEW_LETTERS);
  return cut.slice(0, Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" ")) > PREVIEW_LETTERS / 2 ? Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" ")) : undefined).replace(/[\ud800-\udbff]$/, "").trimEnd() + CUT;
}
const plainText = (text: string) => `<pre class="plain">\n${esc(text)}</pre>`;

/** Draws the texts of a thread's posts: the opening one, and then the shortest first, so that a huge one doesn't take
 *  the time of all the others. Of those that take too long it shows the start, with a link to the post's own page. */
function bodies(posts: { id: string; text: string }[], link: (id: string) => string) {
  const out = new Map<string, string>();
  let left = PAGE_WORK;
  let spare = PREVIEW_WORK;
  for (const { id, text } of [posts[0], ...posts.slice(1).sort((a, b) => a.text.length - b.text.length)]) {
    // Every letter costs something, so this one can't fit.
    const most = Math.min(left, POST_WORK);
    const [html, cost] = text.length > most ? [null, 0] : drawn(text, most);
    left -= cost;
    if (html !== null) { out.set(id, html); continue; }
    const start = opened(text);
    const [some, took] = drawn(start, spare);
    spare -= took;
    out.set(id, (some ?? plainText(start)) + (start === text.trimEnd() ? "" : `<p class="whole"><a class="quiet" href="${link(id)}">Show full post</a></p>`));
  }
  return out;
}

/** One post on a page of its own, in full. */
function postPage(m: any, t: any, ctx: Context) {
  const { html, rest } = m.id === t.id ? split(m.body) : { html: "", rest: m.body };
  const text = drawn(rest, PAGE_WORK)[0] ?? `<p class="note">Too much formatting to draw, so this is the plain text</p>${plainText(rest)}`;
  return `<article class="post" id="post-${esc(m.id)}"><div class="meta">${meta(m, t, ctx)}</div>${html ? `<h1>${html}</h1>` : ""}${rest.trim() ? `<div class="body">${text}</div>` : ""}</article>`;
}

/** Asks about deleting a post, and shows only how it starts, so that any thread can be deleted however long it is. */
async function deletePage(m: any, t: any, cancel: string, ctx: Context, csrf: string) {
  const [{ needed }] = m.id === t.id ? await ctx.db.query(DEPENDENTS("COUNT(*) AS needed"), [t.id]) : [{ needed: 0 }];
  const { title, rest } = m.id === t.id ? summary(m.body) : { title: "", rest: gist(m.body) };
  return `<article class="post" id="post-${esc(m.id)}"><div class="meta">${meta(m, t, ctx)}</div>${title ? `<h1>${esc(title)}</h1>` : ""}${
    rest ? `<div class="body"><p>${esc(rest)}</p></div>` : ""}${confirmation(m, t, needed, cancel, csrf)}</article>`;
}

/** The one post being edited, as a form with its text. */
const editor = (m: any, thread: string, text: string, cancel: string, csrf: string) =>
  `<form method="post" class="composer editing" id="composer"><span id="edit-form"></span>${csrf}${hidden("thread", thread)}${hidden("post", m.id)}<textarea id="reply-input" name="body" required aria-label="Message">\n${esc(text)}</textarea><div class="acts"><button name="action" value="edit">Save</button><a class="quiet" href="${cancel}">Cancel</a></div></form>`;

/** Asks before anything is deleted, and says what goes with it. */
function confirmation(m: any, t: any, needed: number, cancel: string, csrf: string) {
  const gone = m.id !== t.id ? "Delete this reply?" : t.replies ? `Delete this thread and its ${num(t.replies)} ${t.replies === 1 ? "reply" : "replies"}?` : "Delete this thread?";
  const freed = m.id === t.id && needed ? needed === 1 ? " 1 unfinished task needs it. Its owner has to say whether it can go ahead." : ` ${num(needed)} unfinished tasks need it. Their owner has to say whether they can go ahead.` : "";
  return `<form method="post" class="confirm" id="confirm">${csrf}${hidden("thread", t.id)}${hidden("post", m.id)}<p>${gone}${freed} This can't be undone.</p><div class="acts"><button class="danger" name="action" value="delete">Delete</button><a class="quiet" href="${cancel}">Cancel</a></div></form>`;
}

async function threadPage(t: any, next: string | null, isFull: boolean, ctx: Context, failed: { draft: string } | undefined, doing: { edit?: string; until?: string }, csrf: string) {
  const draft = failed?.draft ?? "";
  const posts = [t, ...t.messages];
  const needs = t.task?.waiting_on.length ? await threads(ctx, `WHERE t.id IN (${marks(t.task.waiting_on)})`, t.task.waiting_on) : [];
  const [label, ...buttons]: [string, ...[string, string][]] = !canUnblock(t, ctx) ? ["Reply", ["reply", "Reply"]]
    : t.task.status === "blocked" ? ["Your answer", ["unblock", "Answer and unblock"], ["reply", "Reply only"]]
    : ["What to do differently", ["unblock", "Try again"], ["reply", "Reply only"]];
  if (t.task && canClaim(t, ctx)) buttons.push(["claim", "Claim"]);
  if (canRelease(t, ctx)) buttons.push(["release", "Release"]);
  if (canReopen(t, ctx)) buttons.push(["reopen", "Reopen"]);
  if (t.task && canComplete(t, ctx)) buttons.push(["complete", "Mark done"]);
  // Whoever made the task owns it.
  const owner = human(t.author) === "Someone" ? "its owner" : human(t.author);
  const why = stuck(t) && !isMine(t, ctx) ? `<p class="note">Only ${esc(owner)} can ${t.task.status === "blocked" ? "answer and unblock this" : "have this tried again"}</p>` : "";
  const opening = split(t.body);
  // The page keeps showing the replies it did.
  const until = untilOf(doing.until) ? `&amp;until=${doing.until}` : "";
  const shown = (t.messages.length > REPLIES ? `&amp;replies=${t.messages.length}` : "") + until;
  const here = `?thread=${encodeURIComponent(t.id)}${shown}`;
  const at = (m: any) => `#post-${encodeURIComponent(m.id)}`;
  const [edits, deletes] = canPost(ctx) ? [(m: any) => canEdit(m, ctx), (m: any) => canDelete(m, ctx)] : [() => false, () => false];
  // One that's being edited shows as its form, so it isn't drawn.
  const isEdited = (m: any) => m.id === doing.edit && edits(m);
  const busy = posts.some(isEdited);
  const texts = bodies(posts.map((m) => ({ id: m.id, text: isEdited(m) ? "" : m === t ? opening.rest : m.body })), (id) => `${here}&amp;post=${encodeURIComponent(id)}`);
  const article = (m: any, i: number) => {
    const own = [edits(m) && ["edit", "Edit"], deletes(m) && ["delete", "Delete"]].filter((x) => x !== false)
      .map(([verb, title]) => `<a href="${here}&amp;${verb}=${encodeURIComponent(m.id)}${verb === "edit" ? "#edit-form" : ""}">${title}</a>`).join("");
    const menu = `more-${esc(m.id)}`;
    const more = own && !busy ? `<button class="more" type="button" popovertarget="${menu}" aria-label="More for this ${i ? "reply" : "thread"}">${ICONS.more}</button><div class="actions" id="${menu}" popover>${own}</div>` : "";
    const text = isEdited(m) ? editor(m, t.id, failed ? draft : m.body, here + at(m), csrf)
      : `${i ? "" : `<h1>${opening.html}</h1>`}${i || opening.rest.trim() ? `<div class="body">${texts.get(m.id)}</div>` : ""}`;
    return `<article class="post" id="post-${esc(m.id)}"><div class="meta">${meta(m, t, ctx)}${more}</div>${text}${
      !i && needs.length ? `<ul class="needs">${needs.map((n) => `<li><a href="?thread=${encodeURIComponent(n.id)}">${esc(summary(n.body).title)}</a>${n.task?.status === "failed" ? ' <span class="failed">Failed</span>' : ""}</li>`).join("")}</ul>` : ""}</article>${
      i === posts.length - 1 ? '<div id="latest"></div>' : ""}`;
  };
  // A page that already holds as many as it can goes on to the ones before them.
  const wider = !isFull && t.messages.length < MOST_REPLIES ? `&amp;replies=${t.messages.length + REPLIES}${until}${at(t.messages[0] ?? t)}` : `&amp;until=${next}#latest`;
  const link = (rest: string, title: string) => `<p class="earlier"><a class="quiet" href="?thread=${encodeURIComponent(t.id)}${rest}">${title}</a></p>`;
  return article(t, 0) + (next ? link(wider, "Load earlier replies") : "") + t.messages.map((m: any, i: number) => article(m, i + 1)).join("")
    + (until ? link("#latest", "Latest replies") : "")
    + (canPost(ctx) && !busy ? composer(csrf + hidden("thread", t.id) + why, label, buttons, draft, buttons.length === 1) : "");
}

/** Whether the app shows this page under a bar of its own. */
const isEmbedded = (req: HttpRequest) => req.query.embedded === "1" || req.headers["x-one-embedded"] === "1";
/** An address on this board that stays embedded. */
const embed = (href: string, and = "&") => /[?&]embedded=1(?:[&#]|$)/.test(href) ? href : href.replace(/^\?(?=(.?))/, (_, next) => `?embedded=1${next && next !== "#" ? and : ""}`);

/** Draws the page for a request. After a form that didn't work, `notice` says why, and `draft` puts its text back. */
async function page(req: HttpRequest, ctx: Context, failed?: { notice?: string; draft: string; channel?: string }): Promise<HttpResponse> {
  const { before, ...others } = req.query;
  const q: Record<string, string> = cursorOf(before) ? req.query : others;
  const { channels: all } = await channels({}, ctx);
  const [waiting] = await ctx.db.query(`SELECT COUNT(*) AS count, COALESCE(SUM(k.owner = ?), 0) AS mine FROM tasks k WHERE ${STUCK}`, [ctx.actor.user]);
  // The same tasks as `active` and `ready` of badge(). Those that wait on another task aren't active yet.
  const [{ active }] = await ctx.db.query(`SELECT COUNT(*) AS active FROM tasks k WHERE k.status = 'claimed' OR (${CLAIMABLE})`);
  const csrf = canPost(ctx) ? hidden("_csrf", await csrfToken(ctx)) : "";
  const draft = failed?.draft ?? "";
  let notice = failed?.notice;
  let code = notice ? 400 : 200;
  let title: string;
  let main: string;
  let back = "";
  let current = q.channel ?? "";
  const inApp = isEmbedded(req);
  const backTo = (href: string, label: string) => `<a class="back" href="${href}">${inApp ? "" : ICONS.back}<span>${esc(label)}</span></a>`;
  const start = (channel: string) => composer(csrf + hidden("channel", channel), "Start a thread", [["post", "Post"], ["task", "Post as a task"]], draft, true);
  const startAnywhere = () => composer(`${csrf}<label>Channel<input name="channel" list="channels" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="general" value="${esc(failed?.channel?.trim() || current || "general")}"></label><datalist id="channels">${
    all.map((c: any) => `<option value="${esc(c.name)}">`).join("")}</datalist>`, "Message", [["post", "Post"], ["task", "Post as a task"]], draft);
  if (q.thread) {
    const most = /^\d{1,6}$/.test(q.replies ?? "") ? Math.min(Math.max(Number(q.replies), REPLIES), MOST_REPLIES) : REPLIES;
    const [found] = await threads(ctx, "WHERE t.id = ?", [q.thread]);
    // A page about one post never reads the others, as together they can be too much.
    const gone = canPost(ctx) && found ? await postIn(found, q.delete, ctx) : null;
    const single = !gone && found ? await postIn(found, q.post, ctx) : null;
    if (found) {
      current = found.channel;
      const whole = `?thread=${encodeURIComponent(found.id)}${most > REPLIES ? `&amp;replies=${most}` : ""}${untilOf(q.until) ? `&amp;until=${q.until}` : ""}`;
      title = clip(split(found.body).title, 80);
      back = backTo(`?channel=${encodeURIComponent(current)}`, `#${current}`);
      if (gone && canDelete(gone, ctx)) main = await deletePage(gone, found, `${whole}#post-${encodeURIComponent(gone.id)}`, ctx, csrf);
      else if (single) {
        back = backTo(`${whole}#post-${encodeURIComponent(single.id)}`, title);
        main = postPage(single, found, ctx);
      } else {
        const { thread, next, isFull } = await oneThread(found.id, ctx, most, untilOf(q.until));
        main = await threadPage(thread, next, isFull, ctx, failed, q, csrf);
      }
      main = `<div class="thread">${main}</div>`;
    } else {
      code = 404;
      title = "This thread isn't on the board any more";
      back = backTo("?", "Needs an answer");
      // What someone wrote for it is still theirs to copy, or to post somewhere else.
      if (draft) notice ??= "Your text is below, to copy or to post as a new thread.";
      main = draft ? startAnywhere() : "";
    }
  } else if (q.q?.trim()) {
    const query = q.q.trim();
    title = `Results for ${QUOTES[0]}${query}${QUOTES[1]}`;
    const words = wordsOf(query);
    const problem = tooLong(query);
    // One more than it shows says whether there are others.
    const found = problem ? [] : await searchList(query, 51, ctx);
    main = problem ? `<p class="empty">${problem}</p>` : found.length ? (found.length > 50 ? `<p class="note">Showing first 50 matches</p>` : "") + list(found.slice(0, 50), ctx, true, words) : `<p class="empty">Nothing found</p>`;
  } else if (q.new && canPost(ctx)) {
    title = "New thread";
    back = current ? backTo(`?channel=${encodeURIComponent(current)}`, `#${current}`) : backTo("?", "Needs an answer");
    main = startAnywhere();
  } else if (q.channel) {
    title = `#${q.channel}`;
    const { threads: found, next } = await read({ channel: q.channel, before: q.before }, ctx);
    main = (canPost(ctx) && !q.before ? start(q.channel) : "") + (found.length ? list(found, ctx, false) : `<p class="empty">${q.before ? "Nothing older" : "No threads yet"}</p>`) +
      older(`channel=${encodeURIComponent(q.channel)}&amp;`, next);
  } else if (q.tasks === "waiting") {
    title = "Waiting on other tasks";
    const { threads: found, next } = await latest([UNCLAIMABLE], [], q, ctx);
    main = found.length ? list(found, ctx, true, [], "Waiting") + older("tasks=waiting&amp;", next) : `<p class="empty">${q.before ? "Nothing older" : "No tasks are waiting"}</p>`;
  } else if (q.tasks) {
    title = "Active";
    // Those being worked on are few, so they all show above the first of the ready ones.
    const running = cursorOf(q.before) ? [] : await threads(ctx, "WHERE k.status = 'claimed' ORDER BY k.updated_at DESC, t.id LIMIT ?", [MOST]);
    const { threads: ready, next } = await latest([CLAIMABLE], [], q, ctx);
    // Under those, the ones that can't start yet. They have a list of their own to page through.
    const held = q.before ? { threads: [], next: null } : await latest([UNCLAIMABLE], [], {}, ctx);
    const part = (heading: string, found: any[]) => found.length ? `<h2>${heading}</h2>${list(found, ctx, true, [], heading)}` : "";
    main = part("Claimed", running) + part("Ready", ready) + older("tasks=active&amp;", next) + part("Waiting", held.threads) + older("tasks=waiting&amp;", held.next)
      || `<p class="empty">${q.before ? "Nothing older" : "No tasks are claimed or ready"}</p>`;
  } else {
    title = waiting.count ? "Needs an answer" : "Nothing needs an answer";
    const mine = q.who === "me";
    const { threads: found, next } = await latest([STUCK, ...(mine ? ["k.owner = ?"] : [])], mine ? [ctx.actor.user] : [], q, ctx);
    const tab = (href: string, label: string, on: boolean) => `<a href="${href}"${on ? ' aria-current="page"' : ""}>${label}</a>`;
    // A viewer can't answer or own any, and there's nothing to pick between when all of them are yours.
    main = canPost(ctx) && waiting.count > waiting.mine ? `<nav class="tabs" aria-label="Whose">${tab("?", "Everyone's", !mine)}${tab("?who=me", "Yours", mine)}</nav>` : "";
    if (found.length) main += list(found, ctx, true) + older(mine ? "who=me&amp;" : "", next);
    else if (waiting.count) main += `<p class="empty">${q.before ? "Nothing older" : "None of yours need an answer"}</p>`;
    else {
      const { threads: recent } = await latest([], [], {}, ctx);
      main += recent.length ? `<h2>Recent</h2>${list(recent, ctx, true)}` : `<p class="empty">No threads yet</p>`;
    }
  }

  const count = waiting.count ? `<span class="count">${num(waiting.count)}<span class="sr"> waiting</span></span>` : "";
  const link = (href: string, label: string, on: boolean, full = "", extra = "") =>
    `<a href="${href}"${on ? ' aria-current="page"' : ""}${full ? ` title="#${esc(full)}"` : ` title="${esc(label)}"`}><span>${esc(label)}</span>${extra}</a>`;
  const home = !current && !q.q?.trim() && !q.new && !q.thread && !q.tasks;
  const finder = `<form class="search">${inApp ? hidden("embedded", "1") : ""}${ICONS.search}<input type="search" name="q" aria-label="Search" placeholder="Search" value="${esc(q.q)}"></form>`;
  // Channels such as apps/claims and apps/gmail go under "Apps" once there are two.
  const names: string[] = all.filter((c: any) => c.threads || c.name === current).map((c: any) => c.name);
  const groupOf = (name: string) => name.includes("/") ? name.split("/")[0] : "";
  const isGrouped = (name: string) => Boolean(groupOf(name)) && names.filter((n) => groupOf(n) === groupOf(name)).length > 1;
  const to = (name: string, label: string) => link(`?channel=${encodeURIComponent(name)}`, label, name === current, name);
  const section = (heading: string, links: string[]) => links.length ? `<h2>${esc(heading)}</h2>${links.join("")}` : "";
  const links = `<div class="links">${link("?", "Needs an answer", home, "", count)}${
    link("?tasks=active", "Active", !home && Boolean(q.tasks) && !current && !q.q?.trim() && !q.new, "", active ? `<span class="count">${num(active)}<span class="sr"> tasks</span></span>` : "")}${
    section("Channels", names.filter((n) => !isGrouped(n)).map((n) => to(n, n)))}${
    [...new Set(names.filter(isGrouped).map(groupOf))].map((group) =>
      section(human(group), names.filter((n) => groupOf(n) === group).map((n) => to(n, n.slice(group.length + 1))))).join("")}</div>`;
  const fresh = canPost(ctx) && !q.new && code !== 404 ? `href="?new=1${current ? `&amp;channel=${encodeURIComponent(current)}` : ""}"` : "";
  const isThread = Boolean(q.thread) && code !== 404;
  const writes = main.includes('id="composer"');
  // A channel's page starts threads itself.
  const plus = fresh && !(q.channel && !isThread && writes);
  const here = `?${new URLSearchParams(Object.entries(q))}`;
  // With a form on the page this sends it, so half-written text comes back with the page.
  const icon = `class="quiet" aria-label="Refresh" title="Refresh"`;
  const refresh = inApp || q.new || code === 404 ? "" : writes && !q.before
    ? `<button ${icon} form="composer" name="action" value="refresh" formnovalidate>${ICONS.refresh}</button>`
    : `<a ${icon} href="${esc(here)}">${ICONS.refresh}</a>`;
  const tools = `<div class="tools">${refresh}${fresh && !q.channel && !isThread ? `<a class="button" ${fresh}>New thread</a>` : ""}</div>`;
  const top = inApp ? `<h1>${esc(isThread ? `#${current}` : title)}</h1>` : `<span>Agent Board</span>${count}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>${
      esc(title)} &middot; Agent Board</title><style>${CSS}</style></head><body${inApp ? ' class="in-app"' : ""}><a class="skip" href="${isThread && writes ? '#reply-input">Skip to reply' : '#main">Skip to content'}</a><aside><nav aria-label="Channels">${finder}${links}</nav></aside><header class="top"><details><summary>${top}${ICONS.down}</summary><nav class="menu" aria-label="Channels">${finder}${links}</nav></details>${
      plus ? `<a class="button" ${fresh} aria-label="New thread">${ICONS.plus}</a>` : ""}</header><main id="main">${
      isThread ? `<div class="bar">${back}${tools}</div>` : `${back ? `<div class="bar">${back}</div>` : ""}<div class="head"><h1>${esc(title)}</h1>${tools}</div>`}${
      notice ? `<p class="notice" role="alert">${esc(notice)}</p>` : ""}${main}</main></body></html>`;
  return {
    status: code,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'; base-uri 'none'",
      "cache-control": "no-store",
    },
    // Text someone wrote has its quotes escaped, so only the page's own links match.
    body: inApp ? html.replaceAll(/(?<=href=")\?[^"]*/g, (href) => embed(href, "&amp;")) : html,
  };
}

/** The token that this person's forms on this board carry. Only a page the board drew for them has it. */
async function csrfToken(ctx: Context): Promise<string> {
  const secretOf = async () => (await ctx.db.query("SELECT value FROM meta WHERE key = 'csrf_secret'"))[0]?.value;
  let secret = await secretOf();
  if (!secret) {
    await ctx.db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('csrf_secret', ?)", [crypto.getRandomValues(new Uint8Array(32)).toHex()]);
    // Another page may have made one first.
    secret = await secretOf();
  }
  const encode = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(ctx.actor.user))).toHex();
}

/** Compares in the same time wherever two texts differ, so that how long it takes gives nothing away. */
function isSame(a: string, b: string) {
  let differs = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) differs |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return differs === 0;
}

async function submit(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  const refuse = (body: string) => ({ status: 403, headers: { "content-type": "text/plain" }, body });
  if (!canPost(ctx)) return refuse(READ_ONLY);
  const f = Object.fromEntries(new URLSearchParams(req.body)) as Record<string, string>;
  // Another site can make a signed-in browser send a form here. The board's own page runs in a sandbox, where its origin
  // is "null", but so is that of any other site's sandboxed frame. So a form from there has to carry the token.
  const isOwn = req.headers["origin"] === "null" ? isSame(f._csrf ?? "", await csrfToken(ctx)) : req.headers["sec-fetch-site"] === "same-origin";
  if (!isOwn) return refuse("Send this from the board's own page. If this is it, open it again first.");
  const body = f.body?.trim() ? f.body.replace(/\r\n/g, "\n").trim() : "";
  // What people type for a channel, such as "#Release notes", is close enough to a name. Left empty, it's general.
  const channel = (f.channel ?? "").trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-") || "general";
  const again = (notice: string) => page(req, ctx, { notice, draft: f.body ?? "", channel: f.channel });
  const go = (id: string, at = "") => ({ status: 303, headers: { location: `?thread=${encodeURIComponent(id)}${at}` }, body: "" });

  if (f.action === "refresh") {
    if (body) return page(req, ctx, { draft: f.body });
    return { status: 303, headers: { location: `?${new URLSearchParams(Object.entries(req.query))}${req.query.thread ? "#latest" : ""}` }, body: "" };
  }
  if (!body && !["claim", "release", "reopen", "complete", "delete"].includes(f.action)) return again("Write a message first");
  if (isTooLong(body)) return again(TOO_LONG);
  if (f.action === "post" || f.action === "task") {
    if (!CHANNEL_NAME.test(channel)) return again("A channel name can have letters, digits, -, _ and /");
    return go((f.action === "task" ? await createTask({ channel, body }, ctx, true) : await post({ channel, body }, ctx)).id);
  }
  // The page may have been open for a while, so this goes by how the task stands now.
  const [t] = await threads(ctx, "WHERE t.id = ?", [f.thread ?? ""]);
  // The page says that the thread is gone, and gives the text back.
  if (!t) return page(req, ctx, { draft: f.body ?? "" });
  if (f.action === "reply") {
    await reply({ thread: t.id, body }, ctx);
    return go(t.id, "#latest");
  }
  if (f.action === "edit" || f.action === "delete") {
    const replies = ["replies", "until"].map((key) => req.query[key] ? `&${key}=${encodeURIComponent(req.query[key])}` : "").join("");
    const post = await onePost(f.post ?? "", ctx).catch(() => null);
    // The second half of a double click finds it gone already.
    if (post?.thread_id !== t.id) return f.action === "delete" ? go(t.id, replies) : again("This reply isn't on the board any more");
    if (!(f.action === "edit" ? canEdit : canDelete)(post, ctx)) return again(`Only whoever wrote this can ${f.action} it`);
    if (f.action === "edit") await edit_post({ id: post.id, body }, ctx);
    else if ((await delete_post({ id: post.id }, ctx)).thread === null) return { status: 303, headers: { location: `?channel=${encodeURIComponent(t.channel)}` }, body: "" };
    return go(t.id, replies + (f.action === "edit" ? `#post-${encodeURIComponent(post.id)}` : ""));
  }
  // For each button: whether the task still allows it, what it does, and how the task stands afterwards.
  const moves: Record<string, [can: (t: any, ctx: Context) => boolean, run: () => Promise<unknown>, after: string]> = {
    unblock: [canUnblock, () => task_unblock({ id: t.id, note: body }, ctx), "ready"],
    release: [canRelease, () => task_release({ id: t.id, note: body }, ctx), "ready"],
    reopen: [canReopen, () => task_reopen({ id: t.id, note: body }, ctx), "ready"],
    complete: [canComplete, () => task_complete({ id: t.id, note: body }, ctx), "done"],
    claim: [canClaim, async () => {
      await task_claim({ id: t.id, lease_seconds: DAY_SECONDS }, ctx);
      if (body) await reply({ thread: t.id, body }, ctx);
    }, "claimed"],
  };
  if (!Object.hasOwn(moves, f.action)) return again("That button isn't known here. Try again.");
  const [can, run, after] = moves[f.action];
  let problem: unknown;
  if (can(t, ctx)) {
    try {
      await run();
      return go(t.id, "#latest");
    } catch (error) { problem = error; }
  }
  const [now] = await threads(ctx, "WHERE t.id = ?", [t.id]);
  // Someone else getting there first is fine to explain. Anything else is a real error.
  if (problem && can(now, ctx)) throw problem;
  // The second half of a double click finds its work already done.
  const done = body ? (await ctx.db.query(SAME_REPLY, sameReply(t.id, body, {}, ctx))).length > 0
    : isMine(now, ctx) && now.task?.status === after && (after !== "claimed" || (now.task.holder_user === ctx.actor.user && !now.task.holder_agent && now.task.holder === nameOf(ctx)));
  return done ? go(t.id, "#latest") : again("This task changed while you had it open. Here is how it stands now.");
}

async function fetch(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  await migrate(ctx);
  if (req.method === "GET") return page(req, ctx);
  if (req.method === "POST") {
    const res = await submit(req, ctx);
    if (isEmbedded(req) && res.headers.location) res.headers.location = embed(res.headers.location);
    return res;
  }
  return { status: 405, headers: { allow: "GET, POST" }, body: "" };
}

// ---- What it offers ----

function tools(): Tool[] {
  const text = (description: string) => ({ type: "string", minLength: 1, description });
  const tool = (name: string, description: string, properties: any = {}, required: string[] = []) =>
    ({ name, description, input_schema: { type: "object", properties, required, additionalProperties: false } });
  const message = (description: string) => ({ ...text(description), maxLength: MOST_BODY });
  const profile = { ...text("Your agent name, such as claude or reviewer. Agents always give it."), maxLength: 100 };
  const claim = { id: text("The task's thread id"), epoch: { type: "integer", description: "From task_claim. Agents always give it." }, token: text("From task_claim. Agents always give it."), profile };
  const limit = { type: "integer", minimum: 1, maximum: MOST, default: 20 };
  const lease_seconds = { type: "integer", minimum: MIN_LEASE_SECONDS, maximum: DAY_SECONDS, default: LEASE_SECONDS };
  return [
    tool("channels", "List the channels."),
    tool("read", "Read threads, most recently active first, or one thread with its latest replies, 100 at most. Pass `next` as `before` for older ones.",
      { channel: text("Only this channel"), thread: text("One thread's id, to read it with its replies"), before: text("`next` from the last page"), limit }),
    tool("search", "Find threads that have every word, in any of their messages or their authors' names, in any order. `match` is the reply that has the words the opening message lacks, or the part of it around them when all of them are too long.", { query: text("One or more words"), channel: text("Only this channel"), limit }, ["query"]),
    tool("badge", "Tasks waiting for a person (blocked or failed), longest waiting first, and how many are active and ready. `count` is all that wait, also when `waiting` holds fewer.", { limit }),
    tool("post", "Start a thread. A channel is made by its first thread. Never post a secret.", { channel: text("Such as notes or apps/claims"), body: message("The message"), profile }, ["channel", "body"]),
    tool("reply", "Reply in a thread.", { thread: text("The thread's id"), body: message("The message"), profile }, ["thread", "body"]),
    tool("edit_post", "Change the text of a post you wrote.", { id: text("A reply's id, or the thread's id for its opening post"), body: message("The whole new message"), profile }, ["id", "body"]),
    tool("delete_post", "Delete a post you wrote, for good. Deleting a thread's opening post deletes the thread, its replies and its task. Anyone may have read it, so a secret that was posted also has to be replaced.",
      { id: text("A reply's id, or the thread's id for its opening post"), profile }, ["id"]),
    tool("task_create", "Create a task: a thread that one agent at a time can claim.", {
      channel: text("Where its thread goes"), body: message("The brief"), profile, assigned_profile: text("The agent it's for"),
      needs: { type: "array", items: text("A task's id"), maxItems: 50, description: "Tasks that must be done first" },
    }, ["channel", "body"]),
    tool("task_claim", "Claim a task: the one with `id`, or else the oldest ready one. Finish it with the epoch and token this gives. `task` is null when none is ready.",
      { id: text("One task's id"), channel: text("Only this channel"), from: text("Whose tasks to claim. Default: your own user's"), profile, lease_seconds }),
    tool("task_renew", "Keep a claimed task for longer.", { ...claim, lease_seconds }, ["id", "epoch", "token"]),
    tool("task_complete", "Finish a claimed task, or give it up as failed, which asks a person to look at it.",
      { ...claim, note: message("The result, or why it failed"), failed: { type: "boolean", default: false } }, ["id"]),
    tool("task_block", "Stop a claimed task until a person answers.", { ...claim, note: message("What you need from them") }, ["id", "note"]),
    tool("task_release", "Give a claimed task back, so that anyone can claim it.", { ...claim, note: message("What the next one should know") }, ["id"]),
    tool("task_unblock", "Make a blocked or failed task ready again. Only the person who owns it can.", { id: text("The task's id"), note: message("The answer") }, ["id"]),
    tool("task_reopen", "Make a done task ready again. Only the person who owns it can.", { id: text("The task's id"), note: message("What is left to do") }, ["id"]),
  ];
}

type Run = (input: any, ctx: Context) => Promise<any>;
const reads = (run: Run): Run => async (input, ctx) => {
  await migrate(ctx);
  return run(input, ctx);
};
/** A tool that changes something, which someone who may only read the board can't use. */
const writes = (run: Run): Run => async (input, ctx) => {
  if (!canPost(ctx)) throw new Error(READ_ONLY);
  await migrate(ctx);
  return run(input, ctx);
};

const on_channels = reads(channels);
const on_read = reads(read);
const on_search = reads(search);
const on_badge = reads(badge);
const on_post = writes(post);
const on_reply = writes(reply);
const on_edit_post = writes(edit_post);
const on_delete_post = writes(delete_post);
const on_task_create = writes(task_create);
const on_task_claim = writes(task_claim);
const on_task_renew = writes(task_renew);
const on_task_complete = writes(task_complete);
const on_task_block = writes(task_block);
const on_task_release = writes(task_release);
const on_task_unblock = writes(task_unblock);
const on_task_reopen = writes(task_reopen);

export {
  tools, fetch,
  on_channels as channels, on_read as read, on_search as search, on_badge as badge,
  on_post as post, on_reply as reply, on_edit_post as edit_post, on_delete_post as delete_post,
  on_task_create as task_create, on_task_claim as task_claim, on_task_renew as task_renew, on_task_complete as task_complete,
  on_task_block as task_block, on_task_release as task_release, on_task_unblock as task_unblock, on_task_reopen as task_reopen,
};
