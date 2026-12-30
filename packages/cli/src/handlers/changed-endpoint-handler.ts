/** The answer for an endpoint whose config entry changed (`providers/endpoint-change.ts`). */
import type { Context } from "hono";
import { log } from "../logger.js";
import { changedEndpointRefusal } from "../providers/endpoint-change.js";
import { wrapAnthropicError } from "./shared/anthropic-error.js";
import { ENDPOINT_CHANGED_HEADER, RECOVERY_MARKER_VALUE } from "./shared/recovery-marker.js";
import type { ModelHandler } from "./types.js";

/** 400: Claude Code shows the text at once and does not send the request again. */
export function changedEndpointResponse(refusal: string): Response {
  log(`[Proxy] refused: ${refusal}`);
  return Response.json(wrapAnthropicError(400, refusal, "invalid_request_error"), {
    status: 400,
    headers: { [ENDPOINT_CHANGED_HEADER]: RECOVERY_MARKER_VALUE },
  });
}

/**
 * Stands in for a handler that could not be built because its endpoint changed.
 * Routing chains and advisor panels keep the handlers they were given, so this one
 * builds the real handler on the first request after the entry is put back.
 */
export class ChangedEndpointHandler implements ModelHandler {
  private built: ModelHandler | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly build: () => Promise<ModelHandler | null>
  ) {}

  endpointChange(): string | null {
    return changedEndpointRefusal(this.endpoint);
  }

  async handle(c: Context, payload: unknown): Promise<Response> {
    const refusal = this.endpointChange();
    if (refusal) return changedEndpointResponse(refusal);
    const handler = this.built ?? (await this.build());
    if (!handler) {
      const message = `No key was found for endpoint ${this.endpoint}.`;
      return Response.json(wrapAnthropicError(400, message, "invalid_request_error"), {
        status: 400,
      });
    }
    // Changed again while it was being built: ask again on the next request.
    if (!(handler instanceof ChangedEndpointHandler)) this.built = handler;
    return handler.handle(c, payload);
  }

  async shutdown(): Promise<void> {
    await this.built?.shutdown();
  }
}
