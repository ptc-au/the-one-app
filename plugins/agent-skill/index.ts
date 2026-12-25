/// <reference path="../plugin-api.d.ts" />

const isSkillName = (name: string) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length <= 64;

const pathOf = (name: string) => `.agents/skills/${name}/SKILL.md`;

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
            if (!signed) throw new Error(`${thing.title} has no signed instructions yet, so there is nothing to load.`);
            return { path: signed.payload.path, text: signed.payload.text, signed };
          },
        },
        {
          name: "skill_write",
          description: "Replace a skill's SKILL.md. It needs a header with a name and a description. Doesn't work yet: Core can't ask your devices to sign.",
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
