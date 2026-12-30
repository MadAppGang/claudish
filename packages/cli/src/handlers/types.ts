import type { Context } from "hono";

export interface ModelHandler {
  handle(c: Context, payload: any): Promise<Response>;
  shutdown(): Promise<void>;
  /** The refusal every request would get now because the endpoint changed, or null. */
  endpointChange?(): string | null;
}
