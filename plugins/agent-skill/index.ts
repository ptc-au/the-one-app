/// <reference path="../plugin-api.d.ts" />

const SKILLS_FOLDER = ".agents/skills";

// Skills can be kept together in a workspace with this name, and count for the workspace around it.
const SKILLS_WORKSPACE = "Skills";

const isSkillName = (name: string) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length <= 64;

const pathOf = (name: string) => `${SKILLS_FOLDER}/${name}/SKILL.md`;

// Reads one field of the header at the top of a SKILL.md. Its text can go on in indented lines below it.
function headerField(header: string, key: string): string {
  const lines = header.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start < 0) return "";
  const first = lines[start].slice(key.length + 1).trim();
  const block = /^[|>][+-]?$/.test(first) ? [] : [first];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    block.push(line.trim());
  }
  return block.join(" ").trim().replace(/^(["'])(.*)\1$/, "$2");
}

function parseSkill(text: string): { name: string; description: string } {
  const header = text.replaceAll("\r\n", "\n").match(/^---\n([\s\S]*?)\n---(\n|$)/)?.[1];
  if (!header) throw new Error("A SKILL.md must start with a header between two --- lines.");
  const name = headerField(header, "name");
  const description = headerField(header, "description");
  if (!isSkillName(name)) throw new Error("A skill's name can only have small letters, numbers and single dashes.");
  if (!description) throw new Error("A skill needs a description, so an agent knows when to use it.");
  return { name, description };
}

// Core checks the signature itself, and leaves only `refused` in the config when it doesn't hold.
function signedIn(thing: Thing): SignedCommand | undefined {
  const { signed, refused } = thing.config;
  if (refused) throw new Error(`${thing.title} can't be used: ${refused}.`);
  if (!signed) return undefined;
  if (signed.kind !== "SyncAgentContext" || !signed.signature || signed.payload?.type !== "agent-skill" || signed.payload.thing_id !== thing.id) {
    throw new Error(`${thing.title} can't be used: it isn't signed for this place.`);
  }
  return signed;
}

export default {
  id: "agent-skill",
  setup(ctx) {
    // Skills in the session's own checkout. The agent can open those files itself.
    async function skillsInFolder(device: string, cwd: string) {
      const entries = await ctx.device.files.list(device, cwd);
      if (!entries.some((entry) => entry.name === ".agents" && entry.kind === "folder")) return [];
      const agents = await ctx.device.files.list(device, `${cwd}/.agents`);
      if (!agents.some((entry) => entry.name === "skills" && entry.kind === "folder")) return [];
      const found = [];
      for (const folder of await ctx.device.files.list(device, `${cwd}/${SKILLS_FOLDER}`)) {
        if (folder.kind !== "folder" || !isSkillName(folder.name)) continue;
        const files = await ctx.device.files.list(device, `${cwd}/${SKILLS_FOLDER}/${folder.name}`);
        if (!files.some((file) => file.name === "SKILL.md")) continue;
        try {
          const skill = parseSkill((await ctx.device.files.read(device, `${cwd}/${pathOf(folder.name)}`)).text);
          if (skill.name === folder.name) found.push(skill);
        } catch {
          // One broken skill in a checkout shouldn't stop a session.
        }
      }
      return found;
    }

    // The skills right in a workspace, then those in its "Skills" workspace.
    async function skillsIn(workspace: string) {
      const children = await ctx.thing.list({ type_id: "workspace", parent_id: workspace });
      const places = [workspace, ...children.filter((child) => child.title === SKILLS_WORKSPACE).map((child) => child.id)];
      return (await Promise.all(places.map((parent_id) => ctx.thing.list({ type_id: "agent-skill", parent_id })))).flat();
    }

    // An agent gets each skill's name and description, and loads the rest only when it needs it.
    ctx.transform("session.context", async (value) => {
      const parts = new Map<string, ContextPart>();
      for (const place of await ctx.thing.path(value.session_id)) {
        for (const skill of await skillsIn(place.id)) {
          let signed: SignedCommand | undefined;
          try {
            signed = signedIn(skill);
          } catch {
            // One bad skill shouldn't stop a session. `skill_load` says what's wrong with it.
          }
          if (!signed) continue;
          const { name, description } = signed.payload;
          parts.set(name, {
            source: `${place.title}/${pathOf(name)}`,
            text: `Skill "${name}": ${description}\nTo use it, call the tool skill_load on ${skill.id} first.`,
            signed,
          });
        }
      }
      for (const { name, description } of await skillsInFolder(value.device, value.cwd)) {
        parts.set(name, { source: pathOf(name), text: `Skill "${name}": ${description}\nTo use it, read ${pathOf(name)} first.` });
      }
      return { ...value, parts: [...value.parts, ...parts.values()] };
    });

    ctx.thing.register({
      type_id: "agent-skill",
      title: "Agent Skill",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "Read and use", role: "viewer" },
        { permission: "write", title: "Change what agents are told", role: "admin" },
      ],
      // `signed_as` makes Core refuse a config that no device of the owner signed, or that was changed after.
      config_schema: { type: "object", properties: { signed: { type: "object", signed_as: "SyncAgentContext" } } },
      tools: [
        {
          name: "skill_load",
          description: "Load a skill's full instructions.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          // The signature goes along, so the device can check the text before its agent sees it.
          handler(_input, { call: { thing } }) {
            const signed = signedIn(thing);
            if (!signed) throw new Error(`${thing.title} has no instructions yet. Write them with skill_write.`);
            return { path: signed.payload.path, text: signed.payload.text, signed };
          },
        },
        {
          name: "skill_write",
          description: "Replace a skill's SKILL.md. It needs a header with a name and a description.",
          permission: "write",
          input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          async handler({ text }, { call: { thing } }) {
            const { name, description } = parseSkill(text);
            const signed = await ctx.sign.request({
              kind: "SyncAgentContext",
              device: null,
              payload: { type: "agent-skill", thing_id: thing.id, name, description, path: pathOf(name), text },
            });
            await ctx.thing.update(thing.id, { title: name, config: { signed } });
            return { name, path: pathOf(name) };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
