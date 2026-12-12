# 参与开发

使用仓库 rust-toolchain.toml 指定的 Rust 和 CI 指定的 Node.js；Windows 构建需要 MSVC C++ 工具及 WebView2。

安装与启动：

```powershell
npm ci --ignore-scripts
npm run tauri:dev
```

提交前检查：

```powershell
npm run lint
npm run typecheck
npm run test:coverage
npm run test:release
npm run build
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
npm audit --audit-level=low
cargo audit
```

编译本地安装包：

```powershell
npm run tauri:build -- -- --locked
npm run artifacts
```

安装包及 SHA256SUMS、SBOM.cdx.json 位于 target/release/bundle。日志统一输出到 target/；不要将凭据、本机路径或缓存文件提交到 Git。

PR 请说明可复现的问题、修改后的行为和实际执行的验证。硬件听感、USB DAC、同名设备和真实账号等手工验证应单独记录，避免把单元测试等同于实机验证。
