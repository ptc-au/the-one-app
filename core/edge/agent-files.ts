// Collects `agent_files` bundles (network skills + visible apps' `agent_files` hooks) and
// pushes them to connected desktop/server devices so `apps/agent-files` runs on each device
// without polling the network.
import { ensureAccessScope } from "./access.ts";
import { durable } from "./durable.ts";
import { cachedDevice, cachedDeviceBlob, cachedDevices } from "./network.ts";
import { agentSkillsOf } from "./deploy/service.ts";
import { cachedDeployedApp, cachedDeployedApps, heard, originOf, Viewer } from "./platform.ts";
import { callDeviceFunction } from "./actor/devices.ts";
import { systemGrantFor } from "./system.ts";
import type { Answered, Asked } from "./relay/link.ts";
import type { Built } from "./deploy/deploy.ts";

type Json = any;

const DESKTOP_TARGETS = ["linux-", "macos-", "windows-"];
const MOBILE_TARGETS = ["ios-", "android-"];
const SYNC_TIMEOUT_MS = 60_000;

/** Returns true for local dev networks where agent tools in the user's home folder should not follow. */
export function isLocalOrigin(address: string | undefined): boolean {
  if (!address) return true;
  try {
    const host = new URL(address).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "edge.invalid";
  } catch {
    return true;
  }
}

function isMobileTarget(target: unknown): boolean {
  return typeof target === "string" && MOBILE_TARGETS.some((prefix) => target.startsWith(prefix));
}

function isDesktopTarget(target: unknown): boolean {
  if (typeof target !== "string" || target.length === 0) return false;
  return DESKTOP_TARGETS.some((prefix) => target.startsWith(prefix));
}

async function seenIdsFor(env: Env, subject: string): Promise<string[]> {
  const { apps } = await cachedDeployedApps(env);
  const viewer = new Viewer(env, subject);
  const visible = await Promise.all(apps.map(async (app) => ((await viewer.sees(app)) ? app.id : null)));
  return visible.filter((id): id is string => id !== null);
}

/** Collects network skills and every visible app's `agent_files` hook output for `subject`. */
export async function collectAgentFiles(
  env: Env,
  subject: string,
  options?: { seen?: string[]; actor?: string | null; caller?: Json },
): Promise<{ files: Json[]; skillSets: Json[]; errors: string[] }> {
  const seen = options?.seen ?? (await seenIdsFor(env, subject));
  const files: Json[] = [];
  const skillSets: Json[] = [];
  const errors: string[] = [];

  const address = await originOf(env).catch(() => undefined);
  try {
    const network = await agentSkillsOf(env, { address: address === "https://edge.invalid" ? undefined : address, seen });
    if (network) skillSets.push(network);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  try {
    const actor = options?.actor ?? subject;
    const caller = options?.caller ?? { kind: "person", user: subject, agent: false, client: { name: "one-edge", web: false, direct: false, signed: null } };
    const { answer, unheard } = await heard(env, "collect", "agent_files", {}, { app: "core", subject, actor, caller });
    if (answer && typeof answer === "object") {
      for (const part of Object.values(answer as Record<string, Json>)) {
        if (Array.isArray(part?.files)) {
          for (const f of part.files) if (f && typeof f === "object" && !Array.isArray(f)) files.push(f);
        }
        if (part?.skills && typeof part.skills === "object" && !Array.isArray(part.skills)) {
          skillSets.push(part.skills);
        }
        if (Array.isArray(part?.skillSets)) {
          for (const s of part.skillSets) if (s && typeof s === "object" && !Array.isArray(s)) skillSets.push(s);
        }
      }
    }
    for (const [app, why] of unheard) errors.push(`${app}: ${why}`);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  return { files, skillSets, errors };
}

/** Loads `agent-files` if deployed and approved as a system app on this network. */
async function approvedAgentFilesApp(env: Env): Promise<Built | null> {
  const built = await cachedDeployedApp(env, "agent-files");
  if (!built?.described) return null;
  const grant = await systemGrantFor(env, built);
  return grant.system ? built : null;
}

/**
 * Pushes the latest `agent_files` bundle to one newly connected device.
 * When invoked from inside `DeviceLink.fetch`, pass `invoke` (`(asked) => this.call(asked)`)
 * to avoid calling the same Durable Object stub re-entrantly.
 */
export function pushAgentFilesToDevice(
  env: Env,
  deviceId: string,
  invoke?: (asked: Asked) => Promise<Answered>,
): Promise<void> {
  return ensureAccessScope(async () => {
    const origin = await originOf(env).catch(() => undefined);
    if (isLocalOrigin(origin)) return;

    const app = await approvedAgentFilesApp(env);
    if (!app) return;

    const target = await cachedDevice(env, origin!, deviceId);
    if (!target?.who) return;

    const info = await cachedDeviceBlob(env, `${target.who}/devices/${deviceId}`);
    if (isMobileTarget(info.target)) return;

    const bundle = await collectAgentFiles(env, target.who);
    const caller = { kind: "person", user: target.who, agent: false, client: { name: "one-edge", web: false, direct: false, signed: null } };

    if (invoke) {
      if (!env.WHO?.attest) return;
      const args = { export: "apply", args: bundle, subject: target.who, caller, code: app.ui };
      const signed = await env.WHO.attest(target.who, deviceId, "runtime_op", { app: app.id, what: "function.call", args });
      await invoke({ id: crypto.randomUUID(), app: app.id, what: "function.call", args, signed, timeout: SYNC_TIMEOUT_MS });
    } else {
      const whose = { app: app.id, subject: target.who, actor: target.who, caller };
      await callDeviceFunction(env, app, "apply", bundle, deviceId, whose);
    }
  });
}

/** Pushes fresh `agent_files` bundles to all connected desktop/server devices (for one user or the whole network). */
export function pushAgentFiles(env: Env, scope: { all?: boolean; subject?: string }): Promise<void> {
  return ensureAccessScope(async () => {
    const origin = await originOf(env).catch(() => undefined);
    if (isLocalOrigin(origin)) return;

    const app = await approvedAgentFilesApp(env);
    if (!app) return;

    const [linkedIds, allDevices] = await Promise.all([
      durable(env.PRESENCE, "network", (p) => p.linkedIds()).catch(() => [] as string[]),
      cachedDevices(env, scope.all ? undefined : scope.subject),
    ]);
    const linked = new Set(linkedIds);
    const online = allDevices.filter((d) => linked.has(d.id));
    if (online.length === 0) return;

    const desktopDevices = (
      await Promise.all(
        online.map(async (d) => {
          const info = await cachedDeviceBlob(env, `${d.who}/devices/${d.id}`);
          return isDesktopTarget(info.target) ? d : null;
        }),
      )
    ).filter((d): d is (typeof online)[number] => d !== null);
    if (desktopDevices.length === 0) return;

    const byUser = new Map<string, string[]>();
    for (const d of desktopDevices) {
      const list = byUser.get(d.who) ?? [];
      list.push(d.id);
      byUser.set(d.who, list);
    }

    await Promise.all(
      [...byUser.entries()].map(async ([user, deviceIds]) => {
        const bundle = await collectAgentFiles(env, user);
        const caller = { kind: "person", user, agent: false, client: { name: "one-edge", web: false, direct: false, signed: null } };
        const whose = { app: app.id, subject: user, actor: user, caller };
        await Promise.all(
          deviceIds.map((deviceId) =>
            callDeviceFunction(env, app, "apply", bundle, deviceId, whose).catch(() => {}),
          ),
        );
      }),
    );
  });
}
