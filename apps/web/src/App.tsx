// App — the full route table (console-port-plan §4 / D5). Phase 1 owns the router so seven phase-2
// children each replace ONLY their own page directory and no child ever edits routing — the seam
// that makes seven-way parallelism safe. Every route renders the real shell (rail + active state,
// derived from the URL in AppShell) around its page; an address no route owns gets <NotFound>.
//
// Reveal-once is a STATE of `/agents/new` after minting, NEVER a route: a plaintext key must not be
// able to reach a URL, a history entry, or a referer.

import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { createBrowserRouter, Outlet, RouterProvider } from "react-router-dom";
import type { RouteObject } from "react-router-dom";
import { AppShell } from "./shell";
import { AttentionBanner, Skeleton } from "./kit";
import { NotFound } from "./pages/_placeholder/NotFound";

// ── A page that fails to arrive must never take the Console with it ───────────────────────────────
//
// Every page group below is its own chunk, and a chunk is a network request that can fail. The
// failure that WILL happen: a deploy replaces the hashed filenames while a tab is open, so the next
// rail click asks for a chunk that is no longer on disk. React.lazy turns that rejection into a
// render error, and react-router's DEFAULT error element then replaces the entire app — rail and
// masthead included — with "Unexpected Application Error!" over a raw stack that is not dev-gated in
// a production bundle. apps/web carries no ErrorBoundary anywhere, deliberately (pages never throw),
// so the guard belongs here, at the split that introduced the failure mode.

/** What a page module looks like once its named export has been shimmed to a default. */
type PageModule = { default: ComponentType };

/** One reload per stale build. Without the mark, a chunk that is genuinely gone loops forever. */
const RELOAD_MARK = "postern.chunk-reload";
const RELOAD_COOLDOWN_MS = 30_000;

/**
 * Recover from a chunk that is not there any more by reloading: index.html is the ONE file served
 * `no-cache`, so a reload lands on the new build's shell and its new filenames. Returns whether a
 * reload was started — false means one was spent recently (or sessionStorage is unavailable, in
 * which case there is no way to bound the loop, so we never start one).
 *
 * `reload` is a parameter only so the test can watch it; production always uses the default.
 */
export function attemptStaleBuildReload(reload: () => void = () => window.location.reload()): boolean {
  try {
    const last = Number(window.sessionStorage.getItem(RELOAD_MARK) ?? "");
    if (Number.isFinite(last) && Date.now() - last < RELOAD_COOLDOWN_MS) return false;
    window.sessionStorage.setItem(RELOAD_MARK, String(Date.now()));
  } catch {
    return false;
  }
  reload();
  return true;
}

/**
 * The body while a page chunk is on the wire. Nothing for the first breath — a chunk that is already
 * in the immutable cache arrives faster than an eye moves, and flashing a placeholder at it is noise
 * — then the kit's load placeholder, so a slow tailnet fetch is visibly PENDING rather than blank.
 */
const PENDING_AFTER_MS = 150;

function PendingBody(): JSX.Element | null {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShow(true), PENDING_AFTER_MS);
    return () => clearTimeout(t);
  }, []);
  return show ? <Skeleton lines={3} height={18} /> : null;
}

/**
 * The body when a page cannot be shown. `recover` separates the two causes: a chunk that failed to
 * load is almost always a build that moved under an open tab, so it reloads once and the person sees
 * a flicker instead of an error; a page that THREW is a bug, and reloading would only hit it again,
 * so it goes straight to the sentence. Either way this renders inside the shell and never shows a
 * stack.
 *
 * The detail line names the likely cause only for the cause it fits. It said "Its code did not
 * arrive." for both, which is false of a page that threw (its code arrived, and failed); the update
 * line is a guess about a missing chunk, so a thrown page gets no detail at all
 * (a-console-that-says-less, cut list 4.1).
 */
function PageUnavailable({ recover }: { recover: boolean }): JSX.Element {
  const [recovering, setRecovering] = useState(recover);
  useEffect(() => {
    if (!recover) return;
    if (!attemptStaleBuildReload()) setRecovering(false);
  }, [recover]);

  // The reload is in flight — keep the pending face rather than flashing a problem the user is about
  // to stop having.
  if (recovering) return <PendingBody />;
  return (
    <AttentionBanner
      cause="This page did not load."
      detail={recover ? "The gate may have been updated since this tab opened." : undefined}
      action={{ label: "Try again →", onAct: () => window.location.reload() }}
    />
  );
}

function StaleChunkBody(): JSX.Element {
  return <PageUnavailable recover />;
}

/**
 * A page group behind a chunk boundary, wrapped so the import NEVER rejects: one retry (a single
 * dropped request is not a deploy), then the recovering body. React.lazy caches what this resolves
 * to, so the retry happens once per component, not once per render.
 */
function lazyPage(load: () => Promise<PageModule>): ComponentType {
  return lazy(async () => {
    try {
      return await load();
    } catch {
      try {
        return await load();
      } catch {
        return { default: StaleChunkBody };
      }
    }
  });
}

// Phase-2 page groups, each behind its own chunk.
//
// LAZY, one dynamic import per group (perf wave 2026-08, finding console-1). Statically imported,
// all seven groups were one 556 kB chunk, so opening the Gatehouse downloaded, parsed and executed
// the Inspector, Ledger, Settings, Connect, Agents and Sources code as well. Each `import()` below is
// a rollup split point; components from the SAME group share one chunk, so a route and its siblings
// arrive together and no group is fetched until a route asks for it.
//
// The `.then(m => ({ default: … }))` shim is because these modules export NAMED components (a group's
// index.ts exports several) while React.lazy resolves a module's default export. ROUTE_TABLE stays
// plain data either way — `pages/connect/route-contract.test.ts` matches routes, never renders them.
const Gatehouse = lazyPage(() => import("./pages/gatehouse").then((m) => ({ default: m.Gatehouse })));
const AgentsPage = lazyPage(() => import("./pages/agents").then((m) => ({ default: m.AgentsPage })));
const MintKeyPage = lazyPage(() => import("./pages/agents").then((m) => ({ default: m.MintKeyPage })));
const AgentDetailPage = lazyPage(() =>
  import("./pages/agents").then((m) => ({ default: m.AgentDetailPage })),
);
const ConnectHostedPage = lazyPage(() =>
  import("./pages/agents").then((m) => ({ default: m.ConnectHostedPage })),
);
const LedgerPage = lazyPage(() => import("./pages/records").then((m) => ({ default: m.LedgerPage })));
const SettingsPage = lazyPage(() => import("./pages/records").then((m) => ({ default: m.SettingsPage })));
const EraseConfirmPage = lazyPage(() =>
  import("./pages/records").then((m) => ({ default: m.EraseConfirmPage })),
);
const SectorLensPage = lazyPage(() => import("./pages/lenses").then((m) => ({ default: m.SectorLensPage })));
const ConfirmMergePage = lazyPage(() =>
  import("./pages/lenses").then((m) => ({ default: m.ConfirmMergePage })),
);
const InspectorPage = lazyPage(() => import("./pages/inspector").then((m) => ({ default: m.InspectorPage })));
const RecordDrillPage = lazyPage(() =>
  import("./pages/inspector").then((m) => ({ default: m.RecordDrillPage })),
);
const SourcesPage = lazyPage(() => import("./pages/sources").then((m) => ({ default: m.SourcesPage })));
const ConnectionDetail = lazyPage(() =>
  import("./pages/sources").then((m) => ({ default: m.ConnectionDetail })),
);
const AddASource = lazyPage(() => import("./pages/connect").then((m) => ({ default: m.AddASource })));
const ConnectProvider = lazyPage(() =>
  import("./pages/connect").then((m) => ({ default: m.ConnectProvider })),
);

/**
 * The layout route: the shell wraps every page via its <Outlet />.
 *
 * The <Suspense> boundary sits INSIDE the shell, so the rail and the masthead paint immediately and
 * only the body waits on its chunk.
 */
function ShellLayout() {
  return (
    <AppShell>
      <Suspense fallback={<PendingBody />}>
        <Outlet />
      </Suspense>
    </AppShell>
  );
}

/**
 * Every page route carries the same error element. It has to be on the CHILD routes: react-router
 * renders the error element in place of the route that owns it, so on a child the shell above it
 * survives, while on the layout (or absent, which is the framework default) the whole Console is
 * replaced by the framework's stack-printing screen.
 */
function guarded(routes: RouteObject[]): RouteObject[] {
  return routes.map((route) => ({ errorElement: <PageUnavailable recover={false} />, ...route }));
}

/**
 * The route table, exported as DATA so the backend↔frontend redirect contract is assertable
 * (`pages/connect/route-contract.test.ts`). `/connections` — the target every OAuth consent 302'd
 * to — was deleted with the dark-SaaS surface in 4bbb22f and matched only the `*` route below.
 * A redirect target that resolves to `*` is a dead end (#96 §1).
 *
 * Every phase-2 group has landed; an address none of them owns renders <NotFound>.
 */
export const ROUTE_TABLE: RouteObject[] = [
  {
    element: <ShellLayout />,
    children: guarded([
      { index: true, element: <Gatehouse /> },

      // Sector lenses + confirm-a-merge — P2c (lenses)
      { path: "sectors/:sector", element: <SectorLensPage /> },
      {
        path: "sectors/finance/merges/:bankKey",
        element: <ConfirmMergePage />,
      },

      // Inspectors + record drill — P2d (inspector)
      { path: "sectors/:sector/inspect", element: <InspectorPage /> },
      {
        path: "sectors/:sector/inspect/:id",
        element: <RecordDrillPage />,
      },

      // Sources + connection detail — P2b (sources)
      { path: "sources", element: <SourcesPage /> },
      { path: "sources/:connectionId", element: <ConnectionDetail /> },

      // Add a source + connect screens — P2e (connect)
      { path: "connect", element: <AddASource /> },
      { path: "connect/:provider", element: <ConnectProvider /> },

      // Agents & keys + sub-pages — P2f (agents). /agents/new holds the reveal-once STATE.
      { path: "agents", element: <AgentsPage /> },
      { path: "agents/new", element: <MintKeyPage /> },
      { path: "agents/connect/hosted", element: <ConnectHostedPage /> },
      { path: "agents/:agentId", element: <AgentDetailPage /> },

      // The ledger, Settings, Erase — P2g (records)
      { path: "ledger", element: <LedgerPage /> },
      { path: "settings", element: <SettingsPage /> },
      { path: "settings/erase", element: <EraseConfirmPage /> },

      { path: "*", element: <NotFound /> },
    ]),
  },
];

const router = createBrowserRouter(ROUTE_TABLE);

export function App() {
  return <RouterProvider router={router} />;
}
