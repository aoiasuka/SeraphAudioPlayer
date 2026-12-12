import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function lockedComponents(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const components = new Map();
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!location || !pkg.version) continue;
    const name = pkg.name ?? location.split("node_modules/").at(-1);
    const purl = `pkg:npm/${name}@${pkg.version}`;
    const hashes = pkg.integrity?.split(" ").flatMap((entry) => {
      const match = entry.match(/^(sha256|sha384|sha512)-(.+)$/);
      return match ? [{ alg: `SHA-${match[1].slice(3)}`, content: Buffer.from(match[2], "base64").toString("hex") }] : [];
    });
    components.set(purl, { type: "library", name, version: pkg.version, purl, "bom-ref": purl,
      ...(hashes?.length ? { hashes } : {}),
      ...(pkg.license ? { licenses: [{ expression: pkg.license }] } : {}),
      properties: [{ name: "seraph:development", value: String(Boolean(pkg.dev)) }] });
  }
  const cargo = fs.readFileSync(path.join(root, "Cargo.lock"), "utf8");
  for (const block of cargo.split("[[package]]").slice(1)) {
    const field = (key) => block.match(new RegExp(`^${key} = "([^"]+)"`, "m"))?.[1];
    const name = field("name"), version = field("version"), checksum = field("checksum");
    if (!name || !version) throw new Error("Cargo.lock 包信息不完整");
    const purl = `pkg:cargo/${name}@${version}`;
    components.set(purl, { type: "library", name, version, purl, "bom-ref": purl,
      ...(checksum ? { hashes: [{ alg: "SHA-256", content: checksum }] } : {}) });
  }
  return [...components.values()].sort((a, b) => a.purl.localeCompare(b.purl));
}

export function writeArtifactManifest(root, bundleDir, github = false) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const installers = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (/\.(exe|msi)$/i.test(entry.name) && entry.name.includes(`_${pkg.version}_`)) installers.push(target);
    }
  };
  for (const format of ["nsis", "msi"]) walk(path.join(bundleDir, format));
  if (!installers.length) throw new Error("没有找到本轮安装包，拒绝生成空校验清单");
  const sbom = {
    bomFormat: "CycloneDX", specVersion: "1.6", version: 1,
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    metadata: { timestamp: new Date().toISOString(),
      component: { type: "application", name: pkg.name, version: pkg.version },
      properties: [{ name: "seraph:scope", value: "Both lockfiles; includes development and platform-specific dependencies" }] },
    components: lockedComponents(root),
  };
  fs.writeFileSync(path.join(bundleDir, "SBOM.cdx.json"), JSON.stringify(sbom, null, 2) + "\n");
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bundleDir, "build-info.json"), JSON.stringify({ version: pkg.version, revision, builtAt: new Date().toISOString(), signed: false }, null, 2) + "\n");
  const files = [...installers, path.join(bundleDir, "SBOM.cdx.json"), path.join(bundleDir, "build-info.json")].sort();
  const lines = files.map((file) => {
    const bytes = fs.readFileSync(file);
    if (!bytes.length) throw new Error(`产物为空：${file}`);
    const name = github ? path.basename(file).replaceAll(" ", ".") : path.relative(bundleDir, file).replaceAll("\\", "/");
    return `${crypto.createHash("sha256").update(bytes).digest("hex")}  ${name}`;
  });
  fs.writeFileSync(path.join(bundleDir, "SHA256SUMS"), lines.join("\n") + "\n");
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const dir = path.resolve(root, process.argv.slice(2).find((arg) => arg !== "--github") ?? "target/release/bundle");
  console.log(`已生成 ${writeArtifactManifest(root, dir, process.argv.includes("--github")).length} 个产物的校验与依赖清单：${dir}`);
}
