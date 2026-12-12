import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { lockedComponents, writeArtifactManifest } from "./build-artifacts.mjs";

test("锁文件依赖清单同时包含 npm 和 Rust，并去重", () => {
  const components = lockedComponents(process.cwd());
  assert.ok(components.some((entry) => entry.purl.startsWith("pkg:npm/react@")));
  assert.ok(components.some((entry) => entry.purl.startsWith("pkg:cargo/cpal@0.17.")));
  assert.equal(components.length, new Set(components.map((entry) => entry.purl)).size);
});
test("校验安装包内容，缺少安装包时拒绝生成清单", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seraph-artifacts-"));
  try {
    assert.throws(() => writeArtifactManifest(process.cwd(), dir), /没有找到/);
    fs.mkdirSync(path.join(dir, "nsis"));
    fs.writeFileSync(path.join(dir, "nsis", "test_0.0.0_x64-setup.exe"), "old installer");
    assert.throws(() => writeArtifactManifest(process.cwd(), dir), /没有找到/);
    const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
    const installer = `Seraph Audio Player_${version}_x64-setup.exe`;
    fs.writeFileSync(path.join(dir, "nsis", installer), "fixture installer");
    writeArtifactManifest(process.cwd(), dir);
    const expected = crypto.createHash("sha256").update("fixture installer").digest("hex");
    assert.ok(fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8").includes(`${expected}  nsis/${installer}`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "SBOM.cdx.json"), "utf8")).bomFormat, "CycloneDX");
    const sums = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
    assert.ok(!sums.includes("0.0.0"));
    for (const file of ["SBOM.cdx.json", "build-info.json"]) {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex");
      assert.ok(sums.includes(`${hash}  ${file}`));
    }
    writeArtifactManifest(process.cwd(), dir, true);
    const published = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
    assert.ok(published.includes(`${expected}  Seraph.Audio.Player_${version}_x64-setup.exe`));
    assert.ok(!published.includes("nsis/"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
