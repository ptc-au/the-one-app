// Google Drive: the person's own Drive, through Drive's API (v3) by its own names.
// Every call goes through `env.FETCH` with the `google-account` Vault item; uploads stream from `env.BLOBS`.
import { defineApp, mutation, onHook, query, RefusedError, type Env, type JsonObject } from "one";
import { account, googleErrorMessage, googleFetch, googleJson, segment, type GoogleInit } from "../../google-account/server/google.ts";

const API = "https://www.googleapis.com/drive/v3/";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";

const ONE_FILE = "id,name,mimeType,parents,modifiedTime,size,webViewLink,trashed";
const LIST = "nextPageToken,files(id,name,mimeType,parents,modifiedTime,webViewLink)";
const DRIVES = "drives(id,name)";
const FILE_FIELDS = "id,name,mimeType,parents,webViewLink";
const FIELDS_HINT = "fields is Drive's field list, like id,name,mimeType,parents,modifiedTime,webViewLink";
const NO_FOLDER = "No folder among its parents: folder ids come from google-drive_files_list (root is My Drive).";

export const app = defineApp({
  name: "google-drive",
  title: "Google Drive",
  subtitle: "Your Drive files",
  about: "Your AI finds, uploads, renames, moves and trashes files in your Google Drive.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your files" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/drive"],
});

const str = (description: string) => ({ type: "string", description });

// A file as Drive's File resource gives it, with the fields asked for: those it gives if none are, here.
const fileSchema = {
  type: "object",
  description: "Drive's File resource, with the fields asked for",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    mimeType: str("application/vnd.google-apps.folder for a folder"),
    parents: { type: "array", items: { type: "string" }, description: "Its folders' ids" },
    modifiedTime: str("ISO 8601"),
    size: str("In bytes, as Drive gives it: a string"),
    webViewLink: str("Opens it"),
    trashed: { type: "boolean" },
  },
} as const;

const fileId = {
  type: "string",
  description: "A file's or folder's id, from google-drive_files_list, or the part after /d/ or /folders/ in its address. root is My Drive",
} as const;

const fieldsArg = (defaults: string) =>
  ({
    type: "string",
    description: `Which fields to give back, in Drive's field syntax, like id,name,parents,appProperties. ${defaults} if left out`,
  }) as const;

const metadataArg = (what: string) =>
  ({
    type: "object",
    description: `${what}, as Drive's File resource: name (like "Budget 2026.pdf"), parents (folder ids, like ["root"]), mimeType (application/vnd.google-apps.folder for a folder), description, appProperties (your app's own key-value pairs), id (one from google-drive_generate_ids, so a retry never makes two)`,
  }) as const;

const drive = <T>(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, init?: GoogleInit) =>
  googleJson<T>(env, "Google Drive", acct, method, API + path, init);

const noFile = (id: string) =>
  `No file ${id}, or not one this account can see: file ids come from google-drive_files_list (root is My Drive).`;

function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
  try {
    return Uint8Array.from(atob(data.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    throw new RefusedError("data isn't base64.");
  }
}

export const files_get = query({
  description: `One file's or folder's metadata, as Drive's files.get gives it: ${ONE_FILE} if fields is left out (webViewLink opens it, size is in bytes, times are ISO 8601). files_download gives a file's contents.`,
  args: { type: "object", properties: { account, fileId, fields: fieldsArg(ONE_FILE) }, required: ["fileId"] },
  returns: fileSchema,
  handler(args, env: Env<"FETCH">) {
    return drive<JsonObject>(env, args.account, "GET", `files/${segment(args.fileId)}`, {
      query: { fields: args.fields ?? ONE_FILE, supportsAllDrives: true },
      missing: noFile(args.fileId),
      hint: FIELDS_HINT,
    });
  },
});

const NATIVE = "application/vnd.google-apps.";
const EXPORT_DEFAULT = "application/pdf";

export const files_download = query({
  description: `One file's contents, as a file: an agent sees it, and the command writes it out (one google-drive files_download --fileId ... > contract.pdf). A PDF, image, .docx or .xlsx comes as it is stored (files.get with alt=media). A Google Doc, Sheet or Slides presentation is exported (files.export) as mimeType: ${EXPORT_DEFAULT} if left out. Docs export as application/pdf, text/plain, text/html, text/markdown, application/rtf, application/vnd.oasis.opendocument.text, application/vnd.openxmlformats-officedocument.wordprocessingml.document or application/epub+zip; Sheets as application/pdf, text/csv (the first sheet), text/tab-separated-values, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet or application/vnd.oasis.opendocument.spreadsheet; Slides as application/pdf, application/vnd.openxmlformats-officedocument.presentationml.presentation, application/vnd.oasis.opendocument.presentation or text/plain; Drawings as application/pdf, image/png, image/jpeg or image/svg+xml. Drive's own limit applies: 10 MB for an export.`,
  args: {
    type: "object",
    properties: {
      account,
      fileId,
      mimeType: { type: "string", description: `What to export a Google Doc, Sheet or Slides file as, like application/pdf (the default) or text/csv. Not for a file stored as it is` },
    },
    required: ["fileId"],
  },
  returns: {
    type: "object",
    description: "The file: an agent sees it, and the command writes it out",
    properties: { mimeType: { type: "string" } },
    required: ["mimeType"],
  },
  async handler(args, env: Env<"FETCH">) {
    const id = segment(args.fileId);
    const { mimeType: stored } = await drive<{ mimeType: string }>(env, args.account, "GET", `files/${id}`, {
      query: { fields: "mimeType", supportsAllDrives: true },
      missing: noFile(args.fileId),
    });
    const exported = stored.startsWith(NATIVE) && stored !== `${NATIVE}folder`;
    if (!exported && args.mimeType) {
      throw new RefusedError(`mimeType is for a Google Doc, Sheet or Slides file; this one is stored as ${stored}, and comes as it is.`);
    }
    const type = exported ? (args.mimeType ?? EXPORT_DEFAULT) : stored;
    const response = await googleFetch(env, "Google Drive", args.account, "GET", API + (exported ? `files/${id}/export` : `files/${id}`), {
      query: exported ? { mimeType: type } : { alt: "media", supportsAllDrives: true },
      missing: noFile(args.fileId),
      hint: exported ? `mimeType is a format Drive exports it as, like ${EXPORT_DEFAULT}` : undefined,
    });
    return new Response(response.body, { headers: { "content-type": type } });
  },
});

export const drives_list = query({
  description:
    "The shared drives you can read, by name, as Drive's drives.list gives them: each one's id and name. Give one's id to files_list with corpora drive to search its files.",
  args: {
    type: "object",
    properties: {
      account,
      q: { type: "string", description: "Drive's search for shared drives, like name = 'PTC Systems', or name contains 'Systems'. Every one if left out" },
      pageSize: { type: "integer", description: "At most this many, 1 to 100. 10 if left out" },
      fields: fieldsArg(DRIVES),
    },
  },
  returns: {
    type: "object",
    description: "As Drive's drives.list gives it, with the fields asked for",
    properties: {
      drives: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] } },
    },
    required: ["drives"],
  },
  handler(args, env: Env<"FETCH">) {
    return drive<JsonObject>(env, args.account, "GET", "drives", {
      query: { q: args.q, pageSize: args.pageSize, fields: args.fields ?? DRIVES },
      hint: `q is Drive's search for shared drives, like name = 'PTC Systems'; ${FIELDS_HINT}`,
    });
  },
});

export const files_list = query({
  description:
    "Finds and searches files and folders with Drive's search (files.list): each one's id, name, mimeType, parents, modifiedTime and webViewLink if fields is left out. When nextPageToken is there, give it as pageToken, with the same q, for the rest. A shared drive's files are only listed with corpora drive and its driveId, from drives_list.",
  args: {
    type: "object",
    properties: {
      account,
      q: { type: "string", description:
          "Drive's search query, like name contains 'budget' and trashed = false, or 'FOLDER_ID' in parents and trashed = false, or mimeType = 'application/vnd.google-apps.folder', or fullText contains 'invoice', or modifiedTime > '2026-10-01T00:00:00'. Every file if left out, trashed ones too",
      },
      fields: fieldsArg(LIST),
      orderBy: {
        type: "string",
        description:
          "How to sort, like modifiedTime desc, or folder,name, or name. Keys: createdTime, folder, modifiedByMeTime, modifiedTime, name, quotaBytesUsed, recency, sharedWithMeTime, starred, viewedByMeTime",
      },
      pageSize: { type: "integer", description: "At most this many files, 1 to 1000. 100 if left out" },
      pageToken: { type: "string", description: "The nextPageToken the last files_list gave, with the same q, for the next page" },
      corpora: { type: "string", enum: ["user", "domain", "drive", "allDrives"], description: "Which drives to search, as Drive's corpora: user (My Drive and what's shared with you, the default), domain, drive (only the shared drive driveId names), or allDrives" },
      driveId: { type: "string", description: "The shared drive to search, with corpora drive: from drives_list" },
      includeItemsFromAllDrives: { type: "boolean", description: "Search shared drives too, with corpora user or domain. False if left out" },
    },
  },
  returns: {
    type: "object",
    description: "As Drive's files.list gives it, with the fields asked for",
    properties: {
      files: { type: "array", items: fileSchema },
      nextPageToken: str("Where there are more, the next page's pageToken"),
    },
  },
  handler(args, env: Env<"FETCH">) {
    return drive<JsonObject>(env, args.account, "GET", "files", {
      query: {
        q: args.q,
        orderBy: args.orderBy,
        pageSize: args.pageSize,
        pageToken: args.pageToken,
        corpora: args.corpora,
        driveId: args.driveId,
        includeItemsFromAllDrives: args.includeItemsFromAllDrives,
        fields: args.fields ?? LIST,
        supportsAllDrives: true,
      },
      hint: `q is Drive's search syntax, like name contains 'budget' and trashed = false, with values in single quotes; orderBy is like modifiedTime desc; a shared drive's files need corpora drive and its driveId; ${FIELDS_HINT}`,
    });
  },
});

export const files_create = mutation({
  description: `Makes a file with no content, like a folder (files.create): body is its metadata. Gives ${FILE_FIELDS} if fields is left out. files_upload uploads a file's bytes.`,
  args: {
    type: "object",
    properties: {
      account,
      body: metadataArg('The new file\'s metadata, like {"name": "Receipts", "mimeType": "application/vnd.google-apps.folder", "parents": ["root"]}'),
      fields: fieldsArg(FILE_FIELDS),
    },
    required: ["body"],
  },
  returns: fileSchema,
  handler(args, env: Env<"FETCH">) {
    return drive<JsonObject>(env, args.account, "POST", "files", {
      json: args.body,
      query: { fields: args.fields ?? FILE_FIELDS, supportsAllDrives: true },
      missing: NO_FOLDER,
      hint: FIELDS_HINT,
    });
  },
});

export const files_upload = mutation({
  description: `Uploads a file (files.create with its bytes): metadata names it and says where it goes. Gives ${FILE_FIELDS} if fields is left out.`,
  args: {
    type: "object",
    properties: {
      account,
      metadata: metadataArg('The new file\'s metadata, like {"name": "receipt.pdf", "parents": ["FOLDER_ID"]}'),
      upload: { type: "string", format: "upload", description: "The file to upload: its name, as the upload tool answers once the file is sent (the command's --upload-from does both)" },
      data: { type: "string", contentEncoding: "base64", description: "Or its bytes, in base64, for a small one" },
      type: { type: "string", description: "Its MIME type, like application/pdf. metadata's mimeType if left out" },
      fields: fieldsArg(FILE_FIELDS),
    },
    required: ["metadata"],
  },
  returns: fileSchema,
  async handler(args, env: Env<"FETCH" | "BLOBS">) {
    let body: BodyInit;
    if (args.upload !== undefined) {
      const blob = await env.BLOBS.get(args.upload);
      if (!blob) {
        throw new RefusedError(
          `Nothing was uploaded as ${args.upload}: send the file to the link the upload tool gives (the command's --upload-from does it) and give the name it answers, or give data in base64.`,
        );
      }
      body = blob.body;
    } else if (args.data !== undefined) {
      body = decodeBase64(args.data);
    } else {
      throw new RefusedError("Give upload, or data in base64: what to upload.");
    }

    const type = args.type ?? (typeof args.metadata.mimeType === "string" ? args.metadata.mimeType : undefined);
    if (!type) throw new RefusedError("Give type: the file's MIME type, like application/pdf.");

    // Resumable upload: metadata goes authenticated to get a session URL, then the bytes stream directly there.
    const started = await googleFetch(env, "Google Drive", args.account, "POST", UPLOAD, {
      json: { mimeType: type, ...args.metadata },
      query: { uploadType: "resumable", fields: args.fields ?? FILE_FIELDS, supportsAllDrives: true },
      headers: { "x-upload-content-type": type },
      missing: NO_FOLDER,
      hint: FIELDS_HINT,
    });
    const session = started.headers.get("location");
    if (!session) throw new Error("Google Drive gave nowhere to upload to.");

    const uploaded = await env.FETCH(session, { method: "PUT", headers: { "content-type": type }, body });
    const text = await uploaded.text();
    if (uploaded.status === 200 || uploaded.status === 201) return JSON.parse(text) as JsonObject;
    throw new Error(`Google Drive didn't take the file (${uploaded.status}): ${googleErrorMessage(text) ?? text}`);
  },
});

export const files_update = mutation({
  description: `Renames, moves or trashes a file or folder (files.update). Its id and links stay. Gives ${FILE_FIELDS} if fields is left out. Moving: addParents the new folder, removeParents the old one (its parents, from files_get).`,
  args: {
    type: "object",
    properties: {
      account,
      fileId,
      body: {
        type: "object",
        description:
          'What changes, as Drive\'s File resource, like {"name": "Budget 2026.pdf"}, {"trashed": true} (to the trash, where it stays 30 days) or {"trashed": false} (back out), description, appProperties',
      },
      addParents: { type: "string", description: "Folder ids to put it in, comma-separated, from google-drive_files_list (root is My Drive)" },
      removeParents: { type: "string", description: "Folder ids to take it out of, comma-separated, as files_get gives its parents" },
      fields: fieldsArg(FILE_FIELDS),
    },
    required: ["fileId"],
  },
  returns: fileSchema,
  handler(args, env: Env<"FETCH">) {
    return drive<JsonObject>(env, args.account, "PATCH", `files/${segment(args.fileId)}`, {
      json: args.body ?? {},
      query: {
        addParents: args.addParents,
        removeParents: args.removeParents,
        fields: args.fields ?? FILE_FIELDS,
        supportsAllDrives: true,
      },
      missing: noFile(args.fileId),
      hint: FIELDS_HINT,
    });
  },
});

export const generate_ids = query({
  description: "Ids for files not made yet ({ids}), to give files_create or files_upload as metadata's id: making one twice with the same id, as a retry does, never makes two.",
  args: {
    type: "object",
    properties: { account, count: { type: "integer", description: "How many, 1 to 1000" } },
    required: ["count"],
  },
  returns: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  async handler(args, env: Env<"FETCH">) {
    const { ids } = await drive<{ ids: string[] }>(env, args.account, "GET", "files/generateIds", {
      query: { count: args.count, space: "drive", type: "files" },
    });
    return { ids };
  },
});
