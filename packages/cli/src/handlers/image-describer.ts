/**
 * Who signs an image description (`services/vision-proxy.ts`) and what its
 * failure means.
 *
 * The rule is the advisor's (`advisorKeyArmFor`, `resolveClaudeAdvisorAuth`) and
 * so is the sender (`runClaudeAdvisorCall`, role `vision`): Claude Code's login on
 * a launch where claudish controls the child's auth, else the API key the
 * request's signing allows. Two rules are added here. A login needs Claude Code's
 * identity block on the request, because Anthropic refuses the prompt alone. And
 * once a request of this proxy carried a usable login, no later request is signed
 * with a key: a login that is refused or missing never becomes metered spend.
 */

import { createHash } from "node:crypto";
import type { Context } from "hono";
import type { ChildAuthControl } from "../child-auth-types.js";
import { logStderr } from "../logger.js";
import type {
  ImageDescriber,
  ImageDescription,
  ImageDescriptionFailure,
  ImageDescriptionSigner,
} from "../services/vision-proxy.js";
import { advisorKeyArmFor } from "./advisor-decorator.js";
import {
  ADVISOR_STUB_PATHS,
  type ClaudeAdvisorAuth,
  type ClaudeAdvisorOutcome,
  type ClaudeCredentialSource,
  claudeRequestFacts,
  resolveAdvisorCredential,
  resolveClaudeAdvisorAuth,
  runClaudeAdvisorCall,
} from "./native-handler-advisor.js";
import type { NativeSigning } from "./shared/anthropic-forward.js";
import { calculateCost } from "./shared/remote-provider-types.js";

/** Used when the launch made no decision: the bearer is not provably the Claude login. */
const NO_LAUNCH_DECISION: ChildAuthControl = {
  controlled: false,
  reason: "proxy-auth",
  where: "unknown (this proxy was given no launch decision)",
};

/** How the warning names each key; never the key itself. */
const KEY_SOURCE_LABEL: Readonly<
  Record<Exclude<ClaudeCredentialSource, "claude-code-login">, string>
> = {
  "inbound-x-api-key": "the API key Claude Code sent",
  ANTHROPIC_API_KEY: "your ANTHROPIC_API_KEY",
  "claude-api-launch-key": "this session's Claude API key",
};

/** The key sources the metered warning was already printed for. */
const warnedSources = new Set<ClaudeCredentialSource>();

/** Test seam: let every key source warn again. */
export function _debug_resetImageDescriptionWarnings(): void {
  warnedSources.clear();
}

export interface ImageDescriberDeps {
  /** This launch's `childAuthControl(config, env)`. Absent: the login never signs. */
  childAuth?: ChildAuthControl;
  /** `advisorKeyLookupAllowed(config)`: false keeps an `inbound` request off ANTHROPIC_API_KEY. */
  keyLookup: boolean;
  /** ANTHROPIC_API_KEY lookup; defaults to the advisor's own credential lookup. */
  anthropicKey?: () => Promise<string | undefined>;
  /** Read for ANTHROPIC_AUTH_TOKEN; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Test seam for the Anthropic call; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Test seam for the metered warning; defaults to `logStderr`. */
  warn?: (message: string) => void;
}

type SignedAuth = Exclude<ClaudeAdvisorAuth, { arm: null }>;

/** One proxy's describers. */
export interface ImageDescribers {
  /**
   * Read whether this request carries a login that may sign. Called for EVERY
   * inbound request, whatever answers it, because one login keeps every later
   * image description of the proxy off a metered key.
   */
  noteLogin(c: Context): void;
  /** The describer of one request: the `system` Claude Code sent and its signing. */
  describerFor(c: Context, inboundSystem: unknown, signing: NativeSigning): ImageDescriber;
}

export function createImageDescribers(deps: ImageDescriberDeps): ImageDescribers {
  /** A request of this proxy carried a login that may sign. */
  let loginSession = false;
  const warn = deps.warn ?? logStderr;
  const childAuth = deps.childAuth ?? NO_LAUNCH_DECISION;
  const factsOf = (c: Context, system: unknown) =>
    claudeRequestFacts(c, { system }, { childAuth, ...(deps.env ? { env: deps.env } : {}) });

  const noteLogin = (c: Context): void => {
    if (childAuth.controlled && factsOf(c, undefined).login) loginSession = true;
  };

  const describerFor: ImageDescribers["describerFor"] = (c, inboundSystem, signing) => {
    // The login needs the identity block as Claude Code sent it, so it is read
    // before anything on the way to the handler can change the request.
    const early = childAuth.controlled ? factsOf(c, inboundSystem) : undefined;

    const signer = async (): Promise<ImageDescriptionSigner | null> => {
      const facts = early ?? factsOf(c, inboundSystem);
      if (facts.login ? facts.identityBlock === undefined : loginSession) return null;
      const auth = await resolveClaudeAdvisorAuth(
        facts,
        deps.anthropicKey ?? (() => resolveAdvisorCredential("anthropic")),
        advisorKeyArmFor(signing, { keyLookup: deps.keyLookup })
      );
      if (auth.arm === null) return null;
      // A login may arrive while the key is looked up, or between two calls.
      const maySend = () => auth.arm === "oauth" || !loginSession;
      return signerFor(auth, maySend, warn, deps.fetchImpl);
    };
    return { signal: c.req.raw?.signal, signer };
  };
  return { noteLogin, describerFor };
}

function signerFor(
  auth: SignedAuth,
  maySend: () => boolean,
  warn: (message: string) => void,
  fetchImpl: typeof fetch | undefined
): ImageDescriptionSigner {
  return {
    credentialId:
      auth.arm === "oauth"
        ? `login:${auth.login.fingerprint()}`
        : `key:${createHash("sha256").update(auth.apiKey).digest("hex")}`,
    maySend,
    async describe({ model, prompt, image, maxOutputTokens, timeoutMs }) {
      if (auth.arm === "api-key" && !warnedSources.has(auth.source)) {
        warnedSources.add(auth.source);
        warn(
          `This model cannot see images, so Claude describes them for it. Each description is billed per token on ${KEY_SOURCE_LABEL[auth.source]}.`
        );
      }
      const outcome = await runClaudeAdvisorCall({
        role: "vision",
        spec: model,
        model,
        // The advisor's own warning is about advisor calls; the one above replaces it.
        auth: auth.arm === "api-key" ? { ...auth, warning: undefined } : auth,
        system: prompt,
        turns: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: image.mediaType, data: image.data },
              },
            ],
          },
        ],
        maxOutputTokens,
        timeoutMs,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      return descriptionOf(outcome, model);
    },
  };
}

function descriptionOf(outcome: ClaudeAdvisorOutcome, model: string): ImageDescription {
  const cost =
    outcome.servedArm === "api-key" && outcome.usage
      ? calculateCost("anthropic", model, outcome.usage.input_tokens, outcome.usage.output_tokens)
      : 0;
  if (outcome.origin === "upstream" && outcome.text) return { text: outcome.text, cost };
  return { failed: failureOf(outcome), status: outcome.upstreamStatus, cost };
}

/** What a failed description says about the images and the credential after it. */
function failureOf(outcome: ClaudeAdvisorOutcome): ImageDescriptionFailure {
  const status = outcome.upstreamStatus;
  // No answer (network, timeout), or Anthropic refusing the shape of the request.
  if (status === null || outcome.shapeRefusal) return "request";
  // A gateway's page, not Claude's answer.
  if (outcome.failureClass === "not-json") return "request";
  // An answer without a description.
  if (outcome.stubPath === ADVISOR_STUB_PATHS.ANTHROPIC_COLLECTOR_EMPTY) return "image";
  if (status === 401 || status === 402 || status === 403) return "credential";
  // A 429 naming a limit that refills is the service's; an empty balance is the
  // credential's at any status.
  if (outcome.failureClass === "balance") return "credential";
  if (outcome.failureClass === "plan-limit" && status !== 429) return "credential";
  if (status === 400 || status === 413 || status === 422) return "image";
  return "request";
}
