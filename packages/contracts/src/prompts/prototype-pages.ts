/**
 * Prototype page and script rules shared by the legacy daemon prompt and the
 * API/BYOK mirror, so neither copy can drift from the other.
 *
 * The OD Next prototype task profile
 * (`plugins/_official/scenarios/od-next-strategy/assets/task-profiles/prototype.md`)
 * carries the same two rules in its own prose ("Artifact contract" and the
 * "Quality floor"). Keep the three in agreement; see the host-contract table
 * in `docs/prompt-composition.md`.
 *
 * Host consumers: project flow discovery and the prototype preview follow
 * plain relative `href`s between page files (a hash route is invisible to
 * both), and a script that throws on a missing mount node blanks the preview.
 */

/** Page-per-file linking: plain relative hrefs, no hash routing, index.html entry. */
export const PROTOTYPE_PAGE_LINKING_RULE =
  '- **page-linking rule**: when a prototype has more than one page, `index.html` is the entry the user lands on (the first screen of the flow or a short launcher linking to the page files), never a container holding every page. Pages link to each other with plain relative `href`s (`<a href="checkout.html">`, `<a href="orders/detail.html">`); never switch pages with hash routes (`#/checkout`), hidden sections, or a JavaScript router inside one file. Shared styles, scripts, and data live in shared files the pages reference.';

/** Script robustness: wait for the parsed document, tolerate a missing mount node. */
export const PROTOTYPE_SCRIPT_ROBUSTNESS_RULE =
  '- **script-robustness rule**: scripts never run against markup that may not exist yet. The first render waits for the document to be parsed (a `defer` or end-of-body script, or a `DOMContentLoaded` handler), and every lookup of a mount node or control tolerates a missing element (check the result before using it) instead of throwing, so one absent node cannot blank the whole page.';

/** Compact form for the facts-style (slim) metadata block. */
export const PROTOTYPE_PAGE_LINKING_FACT =
  '- **page links**: `index.html` is the entry; pages link with plain relative `href`s (`checkout.html`), never hash routes or hidden sections in one file.';

/** Compact form for the facts-style (slim) metadata block. */
export const PROTOTYPE_SCRIPT_ROBUSTNESS_FACT =
  '- **script robustness**: render after the document is parsed (`defer`, end-of-body, or `DOMContentLoaded`) and null-check every mount node or control lookup so a missing element cannot blank the page.';

/** Flow declaration: the trigger names the page (and state) it opens, so the
 * project Flow draws the intended relation instead of guessing from every link.
 * Attribute names are `PROJECT_FLOW_NAV_*` in `api/project-flow.ts`. */
export const PROTOTYPE_FLOW_DECLARATION_RULE =
  '- **flow-declaration rule**: every control that moves the user through the flow carries `data-od-nav` naming the page it opens, relative like its `href` (`<a href="create.html" data-od-nav="create.html">`, `<button data-od-nav="orders.html?od-state=empty">`, including buttons that navigate from script). Add `data-od-nav-kind="back"` on back/cancel controls, `"global"` on site navigation repeated across pages, `"external"` on links that leave the prototype, and `data-od-nav-label` when the visible text is an icon or a record value. Do not put `data-od-nav` on in-page anchors or on links that only pass record ids.';

/** Compact form for the facts-style (slim) metadata block. */
export const PROTOTYPE_FLOW_DECLARATION_FACT =
  '- **flow declaration**: controls that move through the flow carry `data-od-nav="page.html"` (optionally `?od-state=…`); mark back/cancel with `data-od-nav-kind="back"`, repeated site navigation with `"global"`, outbound links with `"external"`; `data-od-nav-label` names icon-only triggers.';
