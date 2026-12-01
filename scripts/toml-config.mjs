import { parseTOML } from "toml-eslint-parser";

const startsWith = (path, prefix) => prefix.every((part, index) => part === path[index]);
const keyFor = (path) => JSON.stringify(path);

export function tomlLocations(text) {
  const root = parseTOML(text).body[0];
  const tables = [{ path: [], node: root }];
  const values = new Map();
  function add(node, prefix) {
    if (node.type === "TOMLTable") {
      const path = node.resolvedKey;
      tables.push({ path, node });
      for (const child of node.body) add(child, path);
      return;
    }
    const path = [...prefix, ...node.key.keys.map((key) => key.name ?? key.value)];
    values.set(keyFor(path), node);
    if (node.value.type === "TOMLInlineTable") {
      tables.push({ path, node: node.value });
      for (const child of node.value.body) add(child, path);
    }
  }
  for (const node of root.body) add(node, []);
  return { tables, values };
}

function replace(text, start, end, value) {
  return text.slice(0, start) + value + text.slice(end);
}

export function setTomlValue(text, path, value) {
  const { tables, values } = tomlLocations(text);
  const entry = values.get(keyFor(path));
  if (entry && value !== null) return replace(text, ...entry.value.range, value);
  if (entry && entry.parent.type === "TOMLInlineTable") {
    const siblings = entry.parent.body;
    const index = siblings.indexOf(entry);
    const next = siblings[index + 1];
    const previous = siblings[index - 1];
    return next ? replace(text, entry.range[0], next.range[0], "") :
      replace(text, previous?.range[1] ?? entry.range[0], entry.range[1], "");
  }
  const lineStart = (offset) => text.lastIndexOf("\n", offset - 1) + 1;
  const lineEnd = (offset) => {
    const end = text.indexOf("\n", offset);
    return end === -1 ? text.length : end + 1;
  };
  if (entry) return replace(text, lineStart(entry.range[0]), lineEnd(entry.range[1]), "");
  if (value === null) {
    // The same setting can be written as a named table or as dotted keys.
    const sections = new Set(tables.filter(({ path: tablePath, node }) =>
      node.type === "TOMLTable" && startsWith(tablePath, path)).map(({ node }) => node));
    const nodes = [...sections];
    for (const [key, node] of values) {
      if (startsWith(JSON.parse(key), path) && node.parent.type !== "TOMLInlineTable" && !sections.has(node.parent)) {
        nodes.push(node);
      }
    }
    for (const node of nodes.sort((a, b) => b.range[0] - a.range[0])) {
      text = replace(text, lineStart(node.range[0]), lineEnd(node.range[1]), "");
    }
    return text;
  }

  const { path: prefix, node } = tables.filter((table) => table.path.length < path.length && startsWith(path, table.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const assignment = `${path.slice(prefix.length).join(".")} = ${value}`;
  if (node.type === "TOMLInlineTable") {
    const last = node.body.at(-1);
    const at = last?.range[1] ?? node.range[0] + 1;
    return replace(text, at, at, last ? `, ${assignment}` : assignment);
  }
  // Comments before the first table can open a managed MCP block.
  const anchor = node.type === "TOMLTable" ? node.key : node.body.findLast((child) => child.type === "TOMLKeyValue");
  const at = anchor ? lineEnd(anchor.range[1]) : 0;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return replace(text, at, at, `${at && text[at - 1] !== "\n" ? newline : ""}${assignment}${newline}`);
}
