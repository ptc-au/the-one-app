/// <reference path="../plugin-api.d.ts" />

// Core makes one of these for each device that joins, and keeps its keys and approval to itself. What `config` has here
// is read from Core's own record each time, so nothing that is saved in the Thing can change it.
export default {
  id: "device",
  setup(ctx) {
    ctx.thing.register({
      type_id: "device",
      title: "Device",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "See this computer and its status", role: "viewer" },
        { permission: "use", title: "Run threads, repos, and services on this computer", role: "editor" },
        { permission: "manage", title: "Approve, revoke, or change allowed folders", role: "admin" },
      ],
      config_schema: { type: "object", properties: {} },
      tools: [
        {
          name: "device_info",
          description: "Get a computer's name, system and status: pending, active or revoked.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => ({
            name: thing.title, os: thing.config.os, arch: thing.config.arch, status: thing.config.status,
          }),
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
