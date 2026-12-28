# 下游项目升级指南

[English](../upgrading.md) · **简体中文** · [项目文档](README.md)

下游项目可以通过两种方式基于本仓库进行开发。请根据你的项目形态选择对应的升级路径。

## 选择你的接入方式

| 模式                            | 使用方式                                                                                                                   | 推荐升级路径                                                                          |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **模式 A · SDK 消费者（推荐）** | 在独立仓库或自己的 monorepo 中，把 `@browser-client/browser-agent` 和 `@browser-client/extension-sdk` 作为版本化依赖引入。 | 从 GitHub Releases（`sdk-vX.Y.Z`）下载经校验的 SDK 压缩包升级，并运行合规与回归测试。 |
| **模式 B · 模板派生仓库**       | 直接 fork 或克隆整个 monorepo（`apps/*`、`packages/*`、`scripts/*`）作为起始项目。                                         | 将框架升级（`pnpm reinit`）、SDK 升级与工程基建合并分层处理。                         |

## 模式 A：作为 SDK 消费者升级

`@browser-client/browser-agent` 与 `@browser-client/extension-sdk` 采用同版本号（lockstep）发布，通过 `sdk-vX.Y.Z` 标签在 GitHub Releases 分发经过校验的构建产物。

### 1. 下载并校验发布包

每个 `sdk-vX.Y.Z` Release 固定包含四个文件：

- `browser-client-browser-agent-X.Y.Z.tgz`
- `browser-client-extension-sdk-X.Y.Z.tgz`
- `release-manifest.json`
- `SHA256SUMS.txt`

将四个文件下载到本地目录（例如 `vendor/browser-client/`），安装前先校验 SHA-256 摘要：

```sh
# macOS
(cd vendor/browser-client && shasum -a 256 -c SHA256SUMS.txt)

# Linux
(cd vendor/browser-client && sha256sum -c SHA256SUMS.txt)
```

同时核对 `release-manifest.json` 中的 `version`、`tag`、`gitSha`、`protocolVersion` 与 `apiVersion`，并查阅 [CHANGELOG.md](../../CHANGELOG.md) 确认是否存在破坏性变更。

### 2. 在 pnpm 中绑定双包（防止回退到外部 registry）

打包后的 `@browser-client/extension-sdk` 会在 `dependencies` 中把 `@browser-client/browser-agent` 固定为精确版本号（`X.Y.Z`）。在 pnpm 下不经过私有或公共 registry、直接使用本地 `.tgz` 时，必须在下游工作区根目录的 `pnpm-workspace.yaml` 中通过 `overrides` 将传递依赖也绑定到已校验的本地 `.tgz`，避免 pnpm 尝试从外部 npm registry 拉取（若下游为多包 monorepo，子包 `package.json` 使用相对自身的路径如 `file:../../vendor/...`，根目录 `overrides` 保持相对工作区根目录的路径）：

```json
{
  "dependencies": {
    "@browser-client/browser-agent": "file:./vendor/browser-client/browser-client-browser-agent-0.1.0.tgz",
    "@browser-client/extension-sdk": "file:./vendor/browser-client/browser-client-extension-sdk-0.1.0.tgz"
  }
}
```

```yaml
# 下游工作区根目录的 pnpm-workspace.yaml
overrides:
  "@browser-client/browser-agent": "file:./vendor/browser-client/browser-client-browser-agent-0.1.0.tgz"
```

### 3. 安装、锁文件与验证

禁用生命周期脚本执行安装，并验证冻结锁文件可复现：

```sh
pnpm install --ignore-scripts
pnpm install --frozen-lockfile --ignore-scripts
```

随后运行你自己的类型检查、单元测试与适配器合规测试（可复用 `@browser-client/extension-sdk/testing`）：

```sh
pnpm typecheck
pnpm test
```

如果升级出现回归，只需将 `package.json`、`pnpm-workspace.yaml`、`vendor/browser-client/` 与 `pnpm-lock.yaml` 回退到上一个已验证提交即可。

### 从源码本地打包验证

维护者或离线环境可以直接在仓库根目录运行同一套打包与离线消费者验证流程：

```sh
pnpm sdk:pack --out dist/sdk --tag sdk-v0.1.0 --git-sha "$(git rev-parse HEAD)"
```

`pnpm sdk:pack` 会先清理两个包的 `dist/`、重新编译 `.mjs` 和 `.d.mts`、校验压缩包文件白名单、生成 `release-manifest.json` 和 `SHA256SUMS.txt`，并在隔离的离线 pnpm 消费者目录中执行真实 `pnpm install --offline --ignore-scripts`、冻结锁文件重装、带精确能力/工具/错误码集合断言的纯 Node ESM 冒烟测试，以及覆盖全部 13 个公开导出入口的四种严格 `tsc --noEmit`（`skipLibCheck: false`，涵盖 `NodeNext` + DOM、极简 `NodeNext`、真实 `@types/node` 的 `NodeNext` 与 `Bundler` + DOM）。

## 模式 B：升级模板派生仓库

如果你的项目是直接克隆或 fork 整个仓库起步的，建议按职责分层升级，降低合并冲突：

1. **框架升级（`Next.js`、`Vite`、`CRXJS`、`React`）**：使用 [`pnpm reinit`](reinit.md) 而不是手动合并框架生成配置。把业务源码放在 `apps/<id>/src/`、`public/` 及应用测试中，需要跨重建保留的框架定制写入 `scripts/lib/integrate.mts`。
2. **SDK 升级（`packages/browser-agent`、`packages/extension-sdk`）**：保持这两个包业务中立，把具体网站的编辑器适配器、隐私策略和界面代码留在 `apps/<id>/`。这样拉取上游 SDK 更新时不会与业务代码发生冲突。
3. **工程脚本与共享配置（`scripts/`、`packages/*-config`、`packages/ui`）**：将本仓库设为独立的 `upstream` 远程（`git remote add upstream https://github.com/shell-echo/browser-client-monorepo.git`），在独立升级分支按发布标签执行合并或 cherry-pick，通过 `pnpm check` 和 `pnpm test:browser` 后再合入主分支。

## 版本与兼容性约定

- **双包同版本发布**：`@browser-client/browser-agent` 与 `@browser-client/extension-sdk` 始终保持一致的版本号（`X.Y.Z`）和发布标签（`sdk-vX.Y.Z`）。
- **语义化版本**：
  - `PATCH`（`0.1.x` / `1.0.x`）：安全修复、竞态修复、Schema/运行时一致性修复与向后兼容缺陷修复。
  - `MINOR`（`1.0.0` 后的 `1.x.0`）：向后兼容的新增能力、辅助接口或可选策略扩展点。
  - `MAJOR`（以及 `1.0.0` 之前的 `0.x.0`）：涉及协议、能力契约或 TypeScript API 的破坏性变更，会在 [CHANGELOG.md](../../CHANGELOG.md) 中提供迁移说明。
- **不可变发布**：已发布的 `sdk-vX.Y.Z` GitHub Release 不会覆盖修改；任何修复都会以新的补丁版本发布。
