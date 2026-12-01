const session = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
};

export const usageRpc = {
  id: "agent-tools-usage",
  methods: {
    read: {
      input: session,
      output: {
        type: "object",
        properties: { quota: { type: "string" }, speed: { type: "string" } },
        required: ["quota", "speed"],
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: session } },
};
