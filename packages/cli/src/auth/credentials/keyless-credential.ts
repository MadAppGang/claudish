/**
 * KeylessCredentialProvider: a provider that never takes a credential.
 *
 * Always ready, signs nothing, reads no key source. For a model named by its web
 * address: the address belongs to whoever runs that server, so no key of the user
 * may be sent there.
 */

import type { CredentialProvider, RequestAuth } from "./types.js";

export class KeylessCredentialProvider implements CredentialProvider {
  constructor(readonly catalogName: string) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async getRequestAuth(): Promise<RequestAuth> {
    return { headers: {} };
  }
}
