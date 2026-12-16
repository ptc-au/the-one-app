#!/usr/bin/env bun
// Uploads an app bundle to a Play track as a completed release, and sends it for review, unless Google is still
// reviewing an earlier release: Play's commit then fails with CHANGES_ALREADY_IN_REVIEW and nothing is sent, where a
// plain commit would cancel the review in progress and start it again. The next upload sends what this one skipped.
//
//     PLAY_SERVICE_ACCOUNT_JSON=... bun tooling/play-upload/index.ts <package name> <track> <bundle>
// https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit
import { androidpublisher, auth } from "@googleapis/androidpublisher";
import { createReadStream } from "node:fs";

const [packageName, track, bundle] = process.argv.slice(2);
if (!packageName || !track || !bundle) throw new Error("usage: play-upload <package name> <track> <bundle>");

const publisher = androidpublisher({
  version: "v3",
  rootUrl: process.env.PLAY_ROOT_URL,
  auth: new auth.GoogleAuth({
    credentials: JSON.parse(process.env.PLAY_SERVICE_ACCOUNT_JSON!),
    scopes: ["https://www.googleapis.com/auth/androidpublisher"],
  }),
});

const { data: edit } = await publisher.edits.insert({ packageName });
const editId = edit.id!;
const { data: uploaded } = await publisher.edits.bundles.upload({
  packageName,
  editId,
  media: { mimeType: "application/octet-stream", body: createReadStream(bundle) },
});
await publisher.edits.tracks.update({
  packageName,
  editId,
  track,
  requestBody: { track, releases: [{ versionCodes: [String(uploaded.versionCode)], status: "completed" }] },
});

try {
  await publisher.edits.commit({ packageName, editId, changesInReviewBehavior: "ERROR_IF_IN_REVIEW" });
  console.log(`play: sent version code ${uploaded.versionCode} to ${track}`);
} catch (error: any) {
  const inReview = error.response?.data?.error?.details?.some((d: any) => d.reason === "CHANGES_ALREADY_IN_REVIEW");
  if (!inReview) throw error;
  console.log(`::warning::Play is still reviewing an earlier release, so version code ${uploaded.versionCode} was not sent.`);
}
