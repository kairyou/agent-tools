import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractOfficialSkills, SourceLessBundleError } from "./bundle.mjs";
import { captureRuntimeSkills } from "./runtime.mjs";

export const OFFICIAL_PACKAGE = "@anthropic-ai/claude-code-linux-x64";
const hash = (data) => createHash("sha256").update(data).digest("hex");
// Native packages include the runtime. Bound download and tar output above the
// verified ~250 MiB package size, without a host-dependent installation.
const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;

async function download(url, limit) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`Official package response exceeds ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readOfficialPackage(name, version, directory) {
  const metadata = JSON.parse(await download(`https://registry.npmjs.org/${name}/${version}`, 1024 * 1024));
  if (metadata.name !== name || metadata.version !== version) throw new Error("Official package version mismatch");
  const url = new URL(metadata.dist.tarball);
  if (url.origin !== "https://registry.npmjs.org") throw new Error("Unexpected official tarball host");
  const integrity = /^sha512-([A-Za-z0-9+/=]+)$/.exec(metadata.dist.integrity || "");
  if (!integrity) throw new Error("Official package has no SHA-512 integrity");
  const archive = await download(url.href, MAX_PACKAGE_BYTES);
  if (createHash("sha512").update(archive).digest("base64") !== integrity[1]) throw new Error("Official package integrity mismatch");
  const member = name.includes("-win32-") ? "claude.exe" : "claude";
  fs.writeFileSync(path.join(directory, "package.tgz"), archive);
  const bundle = execFileSync("tar", ["-xOf", "package.tgz", `package/${member}`], {
    cwd: directory, maxBuffer: MAX_PACKAGE_BYTES, windowsHide: true,
  });
  return { member, bundle, source: {
    package: name, version, tarball: url.href, integrity: metadata.dist.integrity, bundleSha256: hash(bundle),
  } };
}

export async function fetchOfficialSnapshot(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid official version: ${version}`);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-skill-official-"));
  try {
    const snapshot = { schemaVersion: 3, claudeCodeVersion: version };
    const official = await readOfficialPackage(OFFICIAL_PACKAGE, version, directory);
    try {
      return { ...snapshot, source: official.source, ...extractOfficialSkills(official.bundle) };
    } catch (error) {
      if (!(error instanceof SourceLessBundleError)) throw error;
    }

    if (!["linux", "darwin", "win32"].includes(process.platform) || !["x64", "arm64"].includes(process.arch)) {
      throw new Error(`No Claude runtime capture for ${process.platform}/${process.arch}`);
    }
    const name = `@anthropic-ai/claude-code-${process.platform}-${process.arch}`;
    const runtime = name === OFFICIAL_PACKAGE ? official : await readOfficialPackage(name, version, directory);
    const executable = path.join(directory, runtime.member);
    fs.writeFileSync(executable, runtime.bundle, { mode: 0o700 });
    const { capture, ...content } = await captureRuntimeSkills(executable, directory);
    return { ...snapshot, source: { ...runtime.source, capture }, ...content };
  } finally {
    const target = fs.realpathSync(directory);
    if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith("claude-skill-official-")) {
      throw new Error(`Refusing cleanup outside the official-package temporary directory: ${target}`);
    }
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  }
}
