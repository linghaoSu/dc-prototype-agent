# Translation Guide

Design Loom ships exactly two UI languages: **English (`en`)** and
**Simplified Chinese (`zh-CN`)**. Other languages are not accepted as UI
locales; a browser or saved preference for any other language falls back to
`zh-CN` for every Chinese tag (`zh`, `zh-Hans`, `zh-TW`, `zh-Hant-HK`, …) and
to `en` for everything else.

## UI strings

- `apps/web/src/i18n/types.ts` declares the typed `Dict`, the `Locale` union
  and `LOCALES` / `LOCALE_LABEL`.
- `apps/web/src/i18n/locales/en.ts` and `apps/web/src/i18n/locales/zh-CN.ts`
  hold the dictionaries. Both are typed `Dict`, so a key missing from either
  file is a `pnpm typecheck` error.
- Add a new key to `types.ts` first, then give it a natural English string and
  a natural Simplified Chinese string. Do not leave an English placeholder in
  `zh-CN.ts`; keep product names, protocol names and code identifiers (GitLab,
  MCP, `DESIGN.md`, CLI flags) as they are.
- Built-in content copy (skill, design-system and prompt-template summaries)
  that the web localizes lives in `apps/web/src/i18n/content.zh-CN.ts`.
  Localized fields inside bundled plugin, skill and design-system manifests
  (`title_i18n`, `description_i18n`, …) are content, not UI, and may carry more
  languages than the UI does.

## Terminology (zh-CN)

Keep wording consistent with the existing `zh-CN.ts`: 项目, 设计系统, 插件,
运行, 版本 (never commit/branch vocabulary in history copy — see the
`project history vocabulary` guard), 智能体 / agent as already used in the
surrounding strings.

## Documentation

English documents stay at the repository root. Their Simplified Chinese
translations live in `docs/i18n/` (`README.zh-CN.md`, `QUICKSTART.zh-CN.md`,
`CONTRIBUTING.zh-CN.md`).

## Checks

```bash
pnpm typecheck
pnpm i18n:check
pnpm i18n:coverage
```
