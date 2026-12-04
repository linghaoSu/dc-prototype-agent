# Design Loom

<p align="center"><a href="../../README.md">English</a> · <b>简体中文</b></p>

自托管 HTML 原型、项目文件、文档与 GitLab 协作工作区。

JSX/TSX 执行、React 组件预览及 GenUI 生成已退役；历史数据与独立 Vue 路径保留。

只以 web + daemon + hub 服务端形态部署；不自动继承官方遥测或账号后台。

## 最新操作与交付状态

- [README.md](../../README.md) · [使用指南 / User guide](../design-loom.md)
- [Self-hosted deployment](../deployment/self-hosted-hub.md)
- [Current delivery status](../../specs/current/design-loom-selfhost-refactor.md)
- [Daemon data directory contract](../../AGENTS.md#daemon-data-directory-contract)

Node `~24` · Corepack `pnpm@10.33.2` · `pnpm tools-dev` · `od --json` / `--prompt-file <path|->`.

This localized entry links to the current canonical instructions. It replaces outdated hosted-service setup; the canonical guide is the detailed source of truth.

Design Loom derives from OpenDesign by Nexu Labs and its contributors. [Apache-2.0](../../LICENSE) and [third-party attribution](../references.md) remain intact. Bundled exceptions retain their own licenses, including [guizang-ppt](../../design-templates/guizang-ppt/) (op7418), [html-ppt](../../design-templates/html-ppt/) (lewislulu), and [web-clone](../../skills/web-clone/) (Jane Xiaoer).
