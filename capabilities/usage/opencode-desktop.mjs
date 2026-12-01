import { ComposerPill, Plugin, createLatest } from "@opencode/plugin/gui";
import { createMemo, createSignal } from "solid-js";
import { usageRpc } from "./lib/opencode-usage-rpc.mjs";

export default Plugin.define({
  setup(ctx) {
    const [changed, setChanged] = createSignal();
    const current = () => {
      const session = ctx.sessions.current();
      return session?.server.builtin && session.location ? session : undefined;
    };

    const selection = createMemo(() => {
      const session = current();
      if (!session) return;
      const id = session.id;
      const location = session.location;
      const client = ctx.client;
      if (client) return { visit: session.visit, id, location, client, key: Symbol() };
    });
    const result = createLatest(() => {
      const target = selection();
      if (!target) return;
      return { target, revision: changed() };
    }, async ({ target }, signal) => {
      const rpc = target.client.rpc(usageRpc);
      const data = await rpc.read({ sessionID: target.id }, { location: target.location, signal })
        .catch(() => undefined);
      return { key: target.key, data };
    });

    createLatest(() => selection()?.client, async (client, signal) => {
      for await (const event of client.rpc(usageRpc).events.subscribe("updated", { signal })) {
        if (event.data.sessionID === current()?.id) setChanged(event.id);
      }
    });

    ctx.add(ComposerPill, {
      id: "usage",
      show({ session }) {
        const target = selection();
        const reading = result.latest;
        if (!target || target.visit !== session.visit || reading?.key !== target.key) return;
        const { quota, speed } = reading.data || {};
        const lines = [...(quota ? quota.split(" | ") : []), ...(speed ? [speed] : [])];
        if (!lines.length) return;
        return {
          label: [lines[0], quota && speed].filter(Boolean).join(" | "),
          title: "Provider usage",
          rows: lines.map((label, index) => ({ id: String(index), label })),
        };
      },
    });
  },
});
