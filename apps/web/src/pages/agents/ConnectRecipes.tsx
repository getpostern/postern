// ConnectRecipes — "Connect an agent" (Paper 2IG-0). One endpoint, and the recipes for it behind a toggle:
// Remote·bearer (http-tailnet) and Hosted·claude.ai and ChatGPT (http-cloud-bridge — both witnessed on the
// bridge, 2026-08-01). What this keeps true:
//   - The recipe is DECOUPLED from the shown-once secret: the remote config shows a `<your key>`
//     placeholder, so viewing/copying "how to connect" never requires minting or rotating a key.
//     The copy is marked keyless.
//   - The endpoint is the one the GATEWAY reports (`/api/exposure` → `localEndpoint`) — the MCP edge
//     is a SEPARATE server from the REST origin with no fixed REST↔MCP offset, so it can be neither
//     derived nor baked in at build time. It is served, or it is honestly absent; never guessed.
//   - The remote block is a COMPLETE `mcpServers` config object, not a fragment (#101). A pasted
//     fragment is not a config file, and `transport: "streamable-http"` is a key no MCP client
//     config schema reads — `type: "http"` is the Streamable-HTTP discriminator in the `mcpServers`
//     shape (Claude Code `.mcp.json`, Cursor `mcp.json`). The server contract it matches, verified
//     against the code: the edge serves `/mcp` only (src/mcp/http.ts) over Streamable HTTP, gated by
//     a plain `Authorization: Bearer <token>` (src/mcp/bearer.ts).
//
// The endpoint is what most visitors need, so it shows on load with its Copy; the recipes are a layout
// toggle, closed on load (a-console-that-says-less, Acceptance 8). It is a plain button with
// `aria-expanded`, as the inspector's schema button is — a section of block content is not a FoldedNote.
//
// No stdio column. The gateway that serves this Console already owns its stdin (src/index.ts boots the
// StdioServerTransport in the same process), so nothing can attach to it, and under the Docker quickstart
// that process is PID 1 in a container. A column that offered stdio and then took it back in 62 words was a
// control that cannot act (the plan's trap); a client that speaks only stdio is the setup guide's subject.

import { useId, useState } from "react";
import { SectionRule } from "../../shell";
import { Link } from "react-router-dom";
import { Skeleton, useToast } from "../../kit";
import { useExposure } from "../../api/hooks";
import { EXPOSURE_UNANSWERED, NO_MCP_ENDPOINT, NO_MCP_ENDPOINT_FIX } from "../../api/exposure";
import styles from "./ConnectRecipes.module.css";

/** The bearer the KEYLESS recipe carries — a shape to fill in, never a secret. */
export const AGENT_KEY_PLACEHOLDER = "<your-agent-key>";

/**
 * The remote-MCP config, complete and pasteable — **the ONE derivation of the `mcpServers` block
 * shape**, for every surface that hands one over.
 *
 * `endpoint` is the MCP URL the gateway reports. `agentKey` fills the bearer and is the ONLY thing
 * that varies between the two surfaces:
 *
 *   · **omitted** → the placeholder, which is what this page needs: "how to connect" must stay
 *     decoupled from the shown-once secret, so viewing or copying it never requires minting (#71).
 *   · **passed** → the real key, on the reveal-once mint screen (#139) — the one moment in the
 *     product where a plaintext key exists, and therefore the one place a block can be handed over
 *     complete, with nothing left to splice in by hand.
 *
 * A second hand-rolled JSON shape on that screen is the #111 defect waiting to happen (consolidating
 * a derivation is not done until every consumer reads it), so it calls this. The default keeps the
 * register's output byte-identical: a one-argument call returns exactly the string it always did.
 */
export function remoteConfigJson(endpoint: string, agentKey?: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        postern: {
          type: "http",
          url: endpoint,
          headers: { Authorization: `Bearer ${agentKey ?? AGENT_KEY_PLACEHOLDER}` },
        },
      },
    },
    null,
    2,
  );
}

/** What a slot shows when the endpoint card above has already said why there is no address (one per view). */
const SAID_ABOVE = "—";

export function ConnectRecipes({ endpoint }: { endpoint?: string } = {}): JSX.Element {
  // The gateway reports its own MCP address; the prop is the test/caller override. A pending read
  // renders a <Skeleton>, NEVER a fallback address — handing out a guessed endpoint is the defect
  // this whole change exists to remove. A FAILED read is its own third state: "the read failed" and
  // "the gateway answered: no MCP edge" have different remedies, and only the second may name one.
  const exposure = useExposure();
  const pending = endpoint === undefined && exposure.isPending;
  const failed = endpoint === undefined && !pending && (exposure.isError || exposure.data == null);
  const url = failed ? null : (endpoint ?? exposure.data?.localEndpoint ?? null);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const pathsId = useId();
  // ONE call, rendered and copied — never a second stringify that can drift from what's on screen.
  const recipe = url != null ? remoteConfigJson(url) : null;

  const copy = (text: string, msg: string) => {
    void navigator?.clipboard?.writeText?.(text).then(
      () => toast.show({ message: msg }),
      () => toast.show({ message: "Couldn't copy — select and copy manually.", tone: "error" }),
    );
  };

  return (
    <section className={styles.section} aria-label="Connect an agent">
      {/* "harness" is this repo's word for the thing an agent runs in; a person says "my agent", or
          names it — Claude Code, Cursor, claude.ai, ChatGPT (#106). */}
      <SectionRule label="Connect an agent" gloss="one endpoint, any agent" />

      {/* The MCP endpoint — keyless; copying it needs no mint. Why there is no address is said HERE,
          once for the view; the recipe slot below shows a dash (a-console-that-says-less design §2). */}
      <div className={styles.endpoint}>
        <div className={styles.endpointText}>
          <div className={styles.endpointLabel}>MCP endpoint</div>
          {pending ? (
            <Skeleton width="60%" />
          ) : url != null ? (
            <div className={styles.endpointValue}>{url}</div>
          ) : failed ? (
            <p className={styles.pathBody}>{EXPOSURE_UNANSWERED}</p>
          ) : (
            // Served as an absence: the person can act on it here, so the fix follows.
            <p className={styles.pathBody}>
              {NO_MCP_ENDPOINT} {NO_MCP_ENDPOINT_FIX}
            </p>
          )}
        </div>
        {url != null ? (
          <button
            type="button"
            className={styles.copyBtn}
            onClick={() => copy(url, "Endpoint copied")}
          >
            Copy
          </button>
        ) : null}
      </div>

      <button
        type="button"
        className={styles.recipesToggle}
        aria-expanded={open}
        // Points at the recipes only while they are drawn, so it never names a missing element.
        aria-controls={open ? pathsId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? "Hide recipes" : "Show recipes"}
      </button>

      {/* Two targets, chosen by reachability. Each is a <section> with an accessible name, which
          exposes role="region" — the handle the tests address a column by. */}
      {open ? (
        <div className={styles.paths} id={pathsId}>
          <section className={styles.path} aria-label="Remote · bearer">
            <div className={styles.pathLabel}>Remote · bearer</div>
            {/* What a key opens is the register's gloss; this column says only what to do. */}
            <p className={styles.pathBody}>Paste a minted key into your agent's config.</p>
            {pending ? (
              <Skeleton lines={3} />
            ) : recipe != null ? (
              <>
                <pre className={styles.recipe}>
                  <code>{recipe}</code>
                </pre>
                <button
                  type="button"
                  className={styles.recipeCopy}
                  onClick={() => copy(recipe, "Recipe copied — paste your key where marked")}
                >
                  Copy recipe · keyless
                </button>
                {/* No project file is named as the destination, for the same reason as on the key
                    page: Claude Code's `.mcp.json` is made to be committed, and the person types
                    their real key into whatever file this sentence names. */}
                <p className={styles.pathBody}>
                  Put your key where marked, then restart the agent. Never commit or push that file.
                </p>
                <p className={styles.pathBody}>
                  For Claude Code, use <code>claude mcp add</code>, not a project's <code>.mcp.json</code>.
                </p>
              </>
            ) : (
              // No served address means no config object. A recipe with a guessed URL in it is worse
              // than none: it is pasteable, and it silently does not work. The endpoint card says why.
              <p className={styles.pathBody}>{SAID_ABOVE}</p>
            )}
          </section>

          <div className={styles.divider} aria-hidden="true" />

          <section className={styles.path} aria-label="Hosted · claude.ai, ChatGPT">
            <div className={styles.pathLabel}>Hosted · claude.ai, ChatGPT</div>
            {/* What a revoke does to their tokens is the Revoke confirm; why 443 is the hosted page's
                wrong-port reason and the remote-access guide. */}
            <p className={styles.pathBody}>
              claude.ai and ChatGPT sign in through the built-in bridge, with your key, once.
            </p>
            <p className={styles.pathBody}>Needs a public https address on port 443.</p>
            <Link className={styles.pathLink} to="/agents/connect/hosted">
              Set up the bridge →
            </Link>
          </section>
        </div>
      ) : null}
    </section>
  );
}
