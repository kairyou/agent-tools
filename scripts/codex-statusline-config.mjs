import { parseTOML } from "toml-eslint-parser";
import { setTomlValue, tomlLocations } from "./toml-config.mjs";
import { supportsCodexStatuslineField } from "../capabilities/statusline/codex-statusline-fields.mjs";

const feature = ["features", "tui_extensions_statusline"];
const selection = ["tui", "status_line_provider"];
const startsWith = (path, prefix) => prefix.every((part, index) => part === path[index]);
const keyFor = (path) => JSON.stringify(path);

export function codexStatuslineConflict(text, server) {
  const { tables, values } = tomlLocations(text);
  const fields = values.get(keyFor(["tui", "status_line"]))?.value;
  if (fields && (fields.type !== "TOMLArray" || fields.elements.some((field) => !supportsCodexStatuslineField(field.value)))) {
    return "Keeping the native Codex status line for the configured fields.";
  }
  const provider = values.get(keyFor(selection));
  const currentServer = values.get(keyFor([...selection, "server"]));
  const currentTool = values.get(keyFor([...selection, "tool"]));
  if (currentServer?.value.value === server && currentTool?.value.value === "statusline") return "";
  if (provider ? provider.value.value !== "default" : tables.some(({ path }) => startsWith(path, selection)) || currentServer || currentTool) {
    return "Keeping the configured Codex status line provider.";
  }
  return "";
}

export function editCodexStatusline(text, { enabled, server, backup }) {
  const original = tomlLocations(text);
  const valueAt = (path) => original.values.get(keyFor(path));
  const matches = ({ path, expected }) => {
    const node = valueAt(path)?.value;
    if (typeof expected !== "object") return node?.value === expected;
    return node?.type === "TOMLInlineTable" && Object.entries(expected)
      .every(([key, value]) => valueAt([...path, key])?.value.value === value);
  };
  const owns = (group) => group?.every(matches);
  if (!enabled) {
    // A user may have selected another provider since installation.
    const restoreSelection = owns(backup?.selection);
    for (const group of [restoreSelection && backup.selection, (!backup?.selection || restoreSelection) && backup?.feature]) {
      if (group && owns(group)) for (const { path, previous } of group) text = setTomlValue(text, path, previous);
    }
    parseTOML(text);
    return { text };
  }

  const tool = "statusline";
  const nested = !valueAt(selection) && (original.tables.some(({ path }) => startsWith(path, selection)) ||
    valueAt([...selection, "server"]) || valueAt([...selection, "tool"]));
  const desired = {
    feature: [{ path: feature, expected: true, value: "true" }],
    selection: nested ? [
      { path: [...selection, "server"], expected: server, value: JSON.stringify(server) },
      { path: [...selection, "tool"], expected: tool, value: JSON.stringify(tool) },
    ] : [{ path: selection, expected: { server, tool }, value: `{ server = ${JSON.stringify(server)}, tool = "${tool}" }` }],
  };
  const nextBackup = {};
  for (const [key, group] of Object.entries(desired)) {
    if (owns(group)) {
      if (owns(backup?.[key])) nextBackup[key] = backup[key];
      continue;
    }
    nextBackup[key] = group.map(({ path, expected }) => {
      const saved = backup?.[key]?.find((item) => keyFor(item.path) === keyFor(path) && matches(item));
      if (saved) return saved;
      const entry = valueAt(path);
      return { path, expected, previous: entry ? text.slice(...entry.value.range) : null };
    });
  }
  for (const group of Object.values(desired)) {
    if (!owns(group)) for (const { path, value } of group) text = setTomlValue(text, path, value);
  }
  parseTOML(text);
  return { text, backup: Object.keys(nextBackup).length ? nextBackup : undefined };
}
