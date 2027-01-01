[English](README.md) | 简体中文

![Logo](./packages/node-modules-inspector/src/public/favicon.svg)

# Node Modules Inspector

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![JSDocs][jsdocs-src]][jsdocs-href]
[![License][license-src]][license-href]

可视化你的 node_modules、检查依赖关系，以及更多功能。

## 快速开始

在你的 `pnpm`/`npm`/`bun`/`aube`/`nub`/Yarn Berry 项目中运行对应的命令即可试用。

```bash
pnpx node-modules-inspector
```
```bash
npx node-modules-inspector
```
```bash
bunx node-modules-inspector
```
```bash
yarn dlx node-modules-inspector
```

> 目前支持使用 `node-modules` 链接器的 `pnpm`、`npm`、`bun`、`aube`、`nub` 和 Yarn Berry 项目。不支持 Yarn Plug'n'Play，因为检查器需要物理的 `node_modules` 目录树来分析包文件和安装体积。要使用 Yarn Berry，请先在 `.yarnrc.yml` 中设置 `nodeLinker: node-modules`，并先运行 `yarn install`。

### 在线版本

你也可以在 [**node-modules.dev**](https://node-modules.dev/) 试用在线版本，它由 [WebContainer](https://webcontainers.io/) 驱动。

## 配置

你可以在项目根目录创建 `node-modules-inspector.config.ts` 文件，用来配置检查器的默认行为。

```js
import { defineConfig } from 'node-modules-inspector'

export default defineConfig({
  defaultFilters: {
    excludes: [
      'eslint',
    ],
  },
  defaultSettings: {
    moduleTypeSimple: true,
  },

  // Experimental publint.dev integration, default is false
  publint: true

  // ...see jsdoc for more options and details
})
```

## 静态构建

你也可以为当前 node_modules 状态构建一个静态 SPA：

```bash
pnpx node-modules-inspector build
```
```bash
npx node-modules-inspector build
```
```bash
bunx node-modules-inspector build
```

然后你就可以用任意静态文件服务器托管 `.node-modules-inspector` 文件夹。

你可以在 [everything.antfu.dev](https://everything.antfu.dev) 查看为 Anthony Fu 的所有包生成的构建结果。

## CLI 报告

除了 Web UI 之外，检查器还提供三种机器可读的报告，专为 shell 管道和 AI 编程代理设计：

```bash
npx node-modules-inspector report duplicates   # packages installed in multiple versions
npx node-modules-inspector report sizes        # packages sorted by install size
npx node-modules-inspector report maintainers  # dep-upgrade opportunities + publint, grouped by consumer/author
```

每个命令默认会渲染一张漂亮的 ANSI 表格。加上 `--json` 可以把 JSON 输出到 stdout —— 进度日志会输出到 stderr，因此输出可以安全地用于管道：

```bash
npx node-modules-inspector report duplicates --json | jq '.[].name'
npx node-modules-inspector report sizes --json --limit 10
npx node-modules-inspector report maintainers --json --sort migration --no-latest-only
```

所有报告通用的选项：`--root <dir>`、`--config <file>`、`--depth <n>`、`--limit <n>`。运行 `node-modules-inspector report --help` 查看各报告完整的参数列表。

## MCP 服务器

同样的三种报告也会作为 MCP 工具暴露给 AI 编程代理。通过 stdio 启动服务器：

```bash
npx node-modules-inspector mcp
```

暴露的工具：
- `nmi:report-duplicates`
- `nmi:report-sizes`
- `nmi:report-maintainers`

输入/输出的 JSON Schema 由底层的 valibot 定义自动生成，并通过 `tools/list` 暴露。把它作为 stdio 服务器添加到你的 MCP 配置中，即可接入 Claude Code（或任何兼容 MCP 的客户端）。

> [!NOTE]
> 一个 [agent 技能（skill）](./skills/node-modules-inspector/SKILL.md) 位于仓库根目录的 `skills/node-modules-inspector/SKILL.md`，并在 `prepack` 期间被复制到发布 tarball 的 `<pkg>/skills/` 目录下。如果你的项目使用 [`skills sync`](https://github.com/vercel-labs/skills)，执行 `pnpm install` 后该技能会被自动符号链接到你的 agent 技能目录中。

## 截图

![Image](https://github.com/user-attachments/assets/80ce6f9d-26fb-4fcf-8c51-e3d2b6f9f24c)
![Image](https://github.com/user-attachments/assets/6de8614c-2663-4c69-bd1e-96e8e66673a7)
![Image](https://github.com/user-attachments/assets/b3efa459-6a6a-41c4-a9cd-5afac9268bf8)

## 致谢

- 本项目深受 [npmgraph](https://npmgraph.js.org/) 启发
- 感谢 [@wooorm](https://github.com/wooorm) 在 [wooorm/npm-esm-vs-cjs](https://github.com/wooorm/npm-esm-vs-cjs) 中提供的模块类型检测算法
- Logo 衍生自 [Solar Icon Sets](https://www.figma.com/community/file/1166831539721848736/solar-icons-set) 中的 `black-hole-line-duotone` 图标（对，它就是一个黑洞！），作者为 [480 Design](https://www.figma.com/@480design) 和 [R4IN80W](https://www.figma.com/@voidrainbow)，采用 [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。
- 感谢 [@privatenumber](https://github.com/privatenumber) 的 [pkg-size.dev](https://pkg-size.dev/)，它提供了在 WebContainer 中安装并运行分析的能力。

## 赞助商

<p align="center">
  <a href="https://cdn.jsdelivr.net/gh/antfu/static/sponsors.svg">
    <img src='https://cdn.jsdelivr.net/gh/antfu/static/sponsors.svg' alt='Sponsors' />
  </a>
</p>

## 许可证

[MIT](./LICENSE) License © [Anthony Fu](https://github.com/antfu)

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/node-modules-inspector?style=flat&colorA=080f12&colorB=1fa669
[npm-version-href]: https://npmjs.com/package/node-modules-inspector
[npm-downloads-src]: https://img.shields.io/npm/dm/node-modules-inspector?style=flat&colorA=080f12&colorB=1fa669
[npm-downloads-href]: https://npmjs.com/package/node-modules-inspector
[bundle-src]: https://img.shields.io/bundlephobia/minzip/node-modules-inspector?style=flat&colorA=080f12&colorB=1fa669&label=minzip
[bundle-href]: https://bundlephobia.com/result?p=node-modules-inspector
[license-src]: https://img.shields.io/github/license/made-in-common/node-modules-inspector.svg?style=flat&colorA=080f12&colorB=1fa669
[license-href]: https://github.com/made-in-common/node-modules-inspector/blob/main/LICENSE
[jsdocs-src]: https://img.shields.io/badge/jsdocs-reference-080f12?style=flat&colorA=080f12&colorB=1fa669
[jsdocs-href]: https://www.jsdocs.io/package/node-modules-inspector
