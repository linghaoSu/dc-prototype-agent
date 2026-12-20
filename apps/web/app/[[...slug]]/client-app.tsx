'use client';

import dynamic from 'next/dynamic';
import { DESIGN_LOOM_PRODUCT } from '@open-design/contracts';
import { useEffect, useState } from 'react';

import { installErrorHandlers } from '../../src/analytics/error-tracking';
import { LoginGate } from '../../src/components/auth/LoginGate';
import { MatrixLoader } from '../../src/components/MatrixLoader';
import { installWebObservability } from '../../src/observability/install';
import { parseRoute, parseWorkbenchShareToken } from '../../src/router';
import { installPrincipalGate } from '../../src/runtime/auth/principal-gate';
import { installChatScrollExperiments } from '../../src/runtime/chat-scroll-experiments';
import { installChatScrollTakeover } from '../../src/runtime/chat-scroll-takeover';

// Install browser exception handlers at module-load time, before any other
// client code can throw. The hooks buffer events until AnalyticsProvider
// finishes `bootstrapExceptionTracking()` with the PostHog key, so even
// errors thrown during the dynamic import of `src/App` are captured.
installErrorHandlers();

// Install the rest of the observability surface (long tasks, white-screen
// detector, resource-error capture, boot timing, visibility tracking).
// Same buffer + consent-bypass transport as the exception handler above
// so events fired before AnalyticsProvider initialises still flush.
installWebObservability();

// F10c: on a multi-user daemon, a `401 PRINCIPAL_REQUIRED` from any same-origin
// `/api/*` call sends the browser to `/api/auth/login?next=…` (once per 10 s).
// Installed right after observability so the analytics header wrapper (which
// wraps `window.fetch` later, inside AnalyticsProvider) sits outside it and the
// gate still sees the raw daemon response. Inert on single-user daemons.
installPrincipalGate();

// The consumer of the scroll-freeze probe's verdict that acts on it: when the
// chat log's compositor-side scroll extent goes stale, kick the compositor for
// one frame, watch the next wheel, and if that did not help answer the wheel
// and the keyboard from JavaScript. Deliberately NOT part of
// `installWebObservability()` — that entry point is for observers, and this
// changes behaviour. On by default (product decision, 2026-09-17); setting
// `open-design:chat-scroll-takeover` to `'0'` makes this call read one storage
// key and return without registering anything.
installChatScrollTakeover();

// 滚动冻结的两个未证伪假设(H2 自观察 / H3 msg-enter 的 fill:both)各有一个
// localStorage 开关,好让同一个包能做 A/B。两个都不设时这一调用读两个键就返回,
// 根节点上不留任何痕迹 —— 行为和没有这行时一模一样。
// 必须在 React 挂载**之前**跑:H3 是入场动画,类名晚一帧到就会先闪一次动画。
// 操作说明(怎么开、怎么关、开了会失去什么)写在模块顶部的 docblock 里。
installChatScrollExperiments();

function AppLoading() {
  return (
    <div className="od-loading-shell">
      <MatrixLoader />
      <span>Loading {DESIGN_LOOM_PRODUCT.name}…</span>
    </div>
  );
}

// The product is a fully client-driven SPA — every component reads
// localStorage, window.location, etc. — so we opt out of static-time
// rendering for the entire tree. This keeps `next build --output export`
// from trying to evaluate browser-only code while still emitting a real
// shell HTML the daemon can serve as the SPA fallback.
const App = dynamic(() => import('../../src/App').then((m) => m.App), {
  ssr: false,
  // Keeps the `od-loading-shell` class on the outer node: the white-screen
  // detector filters this whole subtree out by that class when deciding
  // whether the app really mounted (`src/observability/white-screen.ts`).
  loading: AppLoading,
});

const WorkbenchApp = dynamic(
  () => import('../../src/workbench/WorkbenchApp').then((m) => m.WorkbenchApp),
  { ssr: false, loading: AppLoading },
);

const SharedWorkbenchView = dynamic(
  () => import('../../src/workbench/views/SharedWorkbenchView').then((m) => m.SharedWorkbenchView),
  { ssr: false, loading: AppLoading },
);

function shouldUseLegacyShell(pathname: string, search: string): boolean {
  if (new URLSearchParams(search).get('legacy') === '1') return true;

  // Conversation, file, review, and design-system links also open directly
  // from bookmarks and other clients that use the existing project router.
  try {
    const route = parseRoute(pathname);
    if (route.kind === 'project') {
      return Boolean(route.conversationId || route.fileName || route.review !== undefined);
    }
    return route.kind === 'design-system-create'
      || route.kind === 'design-system-detail'
      || (route.kind === 'home' && route.view === 'design-systems');
  } catch (error) {
    if (error instanceof URIError) return false;
    throw error;
  }
}

// F12b: on a multi-user daemon the gate holds the SPA back until `/api/auth/me`
// reports a principal (hot session expiry, `principal: null` at boot, hub 503).
// Local mode passes straight through.
const FigStudio = dynamic(() => import('../../src/workbench/views/FigStudio'), { ssr: false, loading: AppLoading });

export function ClientApp() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);

  // The exported HTML is shared by all URLs. Hydrate the same loading shell
  // before routing by the browser's actual location.
  if (!hydrated) return <AppLoading />;

  const { pathname, search } = window.location;
  const shareToken = parseWorkbenchShareToken(pathname);
  if (shareToken) return <SharedWorkbenchView key={shareToken} token={shareToken} />;
  const params = new URLSearchParams(search);
  const project = params.get('figProject');
  const req = params.get('figRequirement');
  if (project && req) return <LoginGate><FigStudio project={project} req={req} review={params.get('figReview')} /></LoginGate>;
  const useLegacy = shouldUseLegacyShell(pathname, search);
  return (
    <LoginGate>
      {useLegacy ? <App /> : <WorkbenchApp />}
    </LoginGate>
  );
}
