/**
 * Vision Proxy Service
 *
 * Describes images through a Claude model so non-vision models can receive a
 * rich text description in place of image_url blocks.
 *
 * Each image is described in a separate API call for simplicity and reliability.
 * The model is the newest Sonnet with vision in the cloud models catalog; with no such
 * entry nothing is sent.
 *
 * Who signs is not decided here: the request's `ImageDescriber`
 * (`handlers/image-describer.ts`, set on the context by the proxy) does that.
 * This module decides WHICH images are asked for, and remembers the answers for
 * the life of the process, because Claude Code sends the whole history, images
 * included, on every turn. Nothing it remembers is written to disk, and it logs no
 * image, description, credential or upstream text.
 */

import { createHash } from "node:crypto";
import type { Context } from "hono";
import { readCallVar, writeCallVar } from "../handlers/shared/call-context.js";
import { log } from "../logger.js";
import { implicitAnthropicTierEntry } from "../providers/catalog-client.js";

/**
 * The newest Sonnet the cloud models catalog says accepts images, read per call
 * so a refreshed catalog applies at once. Null when the catalog names none.
 */
function getVisionModel(): string | null {
  return (
    implicitAnthropicTierEntry("sonnet", (entry) => entry.supportsVision === true)?.modelId ?? null
  );
}
const MAX_TOKENS_PER_IMAGE = 1024;
const TIMEOUT_MS = 30_000;

const DESCRIPTION_PROMPT = `Describe this image in detail for a model that cannot see images. Provide:
- All visible text content (exact quotes where possible)
- Layout and structure (how elements are arranged spatially)
- Colors, visual style, and key visual elements
- If code: include the complete code text
- If a diagram or chart: describe relationships, nodes, flow, and data
- If a screenshot or UI: describe each UI element, its state, and labels
- If a photograph: describe subjects, setting, and any relevant context

Be comprehensive - this description will be the only information the model has about the image.`;

/**
 * What a failed description means for the calls after it:
 * - `image`: this image cannot be described; the others can;
 * - `request`: the service or the request's shape failed; the images of this
 *   request still waiting are given up with it;
 * - `credential`: the credential was refused; nothing more is sent with it.
 */
export type ImageDescriptionFailure = "image" | "request" | "credential";

/** One call's answer. `cost` is its metered cost in USD; 0 on the Claude subscription. */
export type ImageDescription =
  | { text: string; cost: number }
  | { failed: ImageDescriptionFailure; status: number | null; cost: number };

/** The credential of one request, ready to describe images with. */
export interface ImageDescriptionSigner {
  /** Tells one credential from another. Derived from the credential: never logged. */
  credentialId: string;
  /** Asked right before each call: false once this credential must not send any more. */
  maySend(): boolean;
  describe(request: {
    model: string;
    prompt: string;
    image: ImageData;
    maxOutputTokens: number;
    timeoutMs: number;
  }): Promise<ImageDescription>;
}

/** What one inbound request may describe images with. */
export interface ImageDescriber {
  /** The client's own connection: once it is gone no further call is started. */
  signal?: AbortSignal;
  /** The request's credential, resolved only when an image needs it; null when nothing may sign. */
  signer(): Promise<ImageDescriptionSigner | null>;
}

/** The Context key of a request's describer. The advisor panel gateway never sets it. */
const IMAGE_DESCRIBER_KEY = "claudishImageDescriber";

export function setImageDescriber(c: Context, describer: ImageDescriber): void {
  writeCallVar(c, IMAGE_DESCRIBER_KEY, describer);
}

/** The describer set on `c`; undefined means no image of this request is described. */
export function imageDescriberOf(c: Context): ImageDescriber | undefined {
  return readCallVar<ImageDescriber>(c, IMAGE_DESCRIBER_KEY);
}

export interface ImageData {
  mediaType: string;
  data: string;
}

/**
 * An image block in OpenAI format, as produced by convertMessagesToOpenAI().
 * The url field is always a data URL: "data:<media_type>;base64,<data>"
 */
export interface OpenAIImageBlock {
  type: "image_url";
  image_url: { url: string };
}

/**
 * Parse a data URL into media type and base64 data.
 * Input: "data:image/png;base64,<data>"
 * Output: { mediaType: "image/png", data: "<data>" }
 * Returns null for malformed URLs.
 */
function parseDataUrl(dataUrl: string): ImageData | null {
  if (!dataUrl.startsWith("data:")) return null;

  const withoutPrefix = dataUrl.slice("data:".length);
  const semicolonIdx = withoutPrefix.indexOf(";");
  if (semicolonIdx === -1) return null;

  const mediaType = withoutPrefix.slice(0, semicolonIdx);
  const rest = withoutPrefix.slice(semicolonIdx + 1);

  if (!rest.startsWith("base64,")) return null;

  const data = rest.slice("base64,".length);
  if (!mediaType || !data) return null;

  return { mediaType, data };
}

/** An image by its bytes: the memory's key, and what is sent. */
interface HashedImage extends ImageData {
  hash: string;
}

/** One finished call, and the credential it was signed with. */
type Answer = ImageDescription & { credentialId: string };

/** Image hash → its description, or null for one that is not asked for again. */
const remembered = new Map<string, string | null>();
/** Image hash → the call describing it now, shared by every request that needs it. */
const inFlight = new Map<string, Promise<Answer>>();
/** Credentials Anthropic refused. A refreshed login is another credential. */
const refused = new Set<string>();

/** Test seam: forget every image and every refused credential. */
export function _debug_resetImageMemory(): void {
  remembered.clear();
  inFlight.clear();
  refused.clear();
}

/** Remember that `hash` is not asked for again, unless something better is known. */
function giveUp(hash: string): void {
  if (!remembered.has(hash) && !inFlight.has(hash)) remembered.set(hash, null);
}

/** Send one image and record the answer before anyone waiting on it continues. */
async function send(
  image: HashedImage,
  model: string,
  signer: ImageDescriptionSigner,
  onCost: ((cost: number) => void) | undefined
): Promise<Answer> {
  let answer: ImageDescription;
  try {
    answer = await signer.describe({
      model,
      prompt: DESCRIPTION_PROMPT,
      image,
      maxOutputTokens: MAX_TOKENS_PER_IMAGE,
      timeoutMs: TIMEOUT_MS,
    });
  } catch {
    answer = { failed: "request", status: null, cost: 0 };
  }
  inFlight.delete(image.hash);
  if ("text" in answer) {
    remembered.set(image.hash, answer.text);
  } else {
    if (answer.failed === "credential") refused.add(signer.credentialId);
    else remembered.set(image.hash, null);
    log(
      `[VisionProxy] Image not described: ${answer.status === null ? "no answer" : `HTTP ${answer.status}`} (${answer.failed})`
    );
  }
  if (answer.cost > 0) onCost?.(answer.cost);
  return { ...answer, credentialId: signer.credentialId };
}

/**
 * Get one image described, joining a call already under way for it. Returns what
 * the outcome allows the request's other images: `go-on`, `stop` (not sent now, a
 * later turn may ask) or `give-up` (not sent, and not asked for again). Only a call
 * this request started can say `give-up`: a joined call failed under another
 * request's credential and shape.
 */
async function ask(
  image: HashedImage,
  model: string,
  signer: ImageDescriptionSigner,
  describer: ImageDescriber,
  onCost: ((cost: number) => void) | undefined
): Promise<"go-on" | "stop" | "give-up"> {
  for (;;) {
    if (remembered.has(image.hash)) return "go-on";
    let call = inFlight.get(image.hash);
    const joined = call !== undefined;
    if (!call) {
      // Nothing failed here, so nothing is remembered: the next turn asks again.
      if (describer.signal?.aborted || refused.has(signer.credentialId) || !signer.maySend()) {
        return "stop";
      }
      call = send(image, model, signer, onCost);
      inFlight.set(image.hash, call);
    }
    const answer = await call;
    if ("text" in answer || answer.failed === "image") return "go-on";
    if (answer.failed === "request") {
      return joined || describer.signal?.aborted ? "stop" : "give-up";
    }
    // Another request's credential was refused, not this one's.
    if (answer.credentialId === signer.credentialId) return "stop";
  }
}

/**
 * Describe `pending` (images nothing is known about), one call each. The first
 * goes alone: when the service or the credential fails, that one call is all the
 * request costs. The rest go in parallel.
 */
async function describePending(
  pending: HashedImage[],
  describer: ImageDescriber,
  onCost: ((cost: number) => void) | undefined
): Promise<void> {
  if (describer.signal?.aborted) return;
  const model = getVisionModel();
  if (model === null) {
    log(
      "[VisionProxy] No Sonnet with vision in the cloud models catalog; no image description requested"
    );
    return;
  }
  const signer = await describer.signer();
  if (!signer) {
    log("[VisionProxy] No credential may sign an image description on this request");
    return;
  }
  const [first, ...rest] = pending;
  const next = await ask(first, model, signer, describer, onCost);
  if (next === "go-on") {
    await Promise.all(rest.map((image) => ask(image, model, signer, describer, onCost)));
  } else if (next === "give-up") {
    for (const image of rest) giveUp(image.hash);
  }
}

/**
 * Describes the images the request's describer may ask for, one call per image.
 *
 * @param images    - Array of OpenAI-format image blocks (in order)
 * @param describer - The request's describer; without one nothing is sent
 * @param onCost    - Told the cost in USD of each metered call this request started
 * @returns         - One entry per image, in order: its description, or null when
 *                    there is none (the caller writes the omission note instead)
 */
export async function describeImages(
  images: OpenAIImageBlock[],
  describer: ImageDescriber | undefined,
  onCost?: (cost: number) => void
): Promise<(string | null)[]> {
  if (!describer) return images.map(() => null);

  const parsed = images.map((image): HashedImage | null => {
    const data = parseDataUrl(image.image_url.url);
    if (!data) {
      log("[VisionProxy] Skipping image: malformed or non-base64 data URL");
      return null;
    }
    const hash = createHash("sha256").update(`${data.mediaType}\0${data.data}`).digest("hex");
    return { ...data, hash };
  });
  const pending = new Map<string, HashedImage>();
  for (const image of parsed) {
    if (image && !remembered.has(image.hash)) pending.set(image.hash, image);
  }

  if (pending.size > 0) {
    try {
      await describePending([...pending.values()], describer, onCost);
    } catch (err) {
      log(`[VisionProxy] Unexpected error: ${err instanceof Error ? err.name : "unknown"}`);
    }
  }
  const results = parsed.map((image) => (image ? (remembered.get(image.hash) ?? null) : null));
  log(
    `[VisionProxy] ${results.filter((r) => r !== null).length} of ${images.length} image(s) described`
  );
  return results;
}
