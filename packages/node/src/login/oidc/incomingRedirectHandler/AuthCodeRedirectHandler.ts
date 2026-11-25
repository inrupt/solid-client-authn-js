// Copyright Inrupt Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal in
// the Software without restriction, including without limitation the rights to use,
// copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
// Software, and to permit persons to whom the Software is furnished to do so,
// subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
// PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
// HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
// OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
// SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//

/**
 * @hidden
 * @packageDocumentation
 */

import type {
  IClient,
  IClientRegistrar,
  IIssuerConfigFetcher,
  IIncomingRedirectHandler,
  ISessionInfoManager,
  IStorageUtility,
  KeyPair,
  RefreshOptions,
  ITokenRefresher,
  IncomingRedirectResult,
} from "@inrupt/solid-client-authn-core";
import {
  loadOidcContextFromStorage,
  saveSessionInfoToStorage,
  getSessionIdFromOauthState,
  getWebidFromTokenPayload,
  generateDpopKeyPair,
  authenticateFetch,
  EVENTS,
  maybeBuildRpInitiatedLogout,
  removeOpenIdParams,
} from "@inrupt/solid-client-authn-core";

import { URL } from "url";
import { authorizationCodeGrant, customFetch } from "openid-client";
import type { EventEmitter } from "node:events";
import {
  buildClientConfiguration,
  buildDpopHandle,
  fetchWithRedirectUri,
  toOidcProviderError,
} from "../clientConfiguration";

/**
 * @hidden
 * Token endpoint request: https://openid.net/specs/openid-connect-core-1_0.html#TokenEndpoint
 */
export class AuthCodeRedirectHandler implements IIncomingRedirectHandler {
  constructor(
    private storageUtility: IStorageUtility,
    private sessionInfoManager: ISessionInfoManager,
    private issuerConfigFetcher: IIssuerConfigFetcher,
    private clientRegistrar: IClientRegistrar,
    private tokenRefresher: ITokenRefresher,
  ) {
    this.storageUtility = storageUtility;
    this.sessionInfoManager = sessionInfoManager;
    this.issuerConfigFetcher = issuerConfigFetcher;
    this.clientRegistrar = clientRegistrar;
    this.tokenRefresher = tokenRefresher;
  }

  async canHandle(redirectUrl: string): Promise<boolean> {
    try {
      const myUrl = new URL(redirectUrl);
      return (
        myUrl.searchParams.get("code") !== null &&
        myUrl.searchParams.get("state") !== null
      );
    } catch (e) {
      throw new Error(
        `[${redirectUrl}] is not a valid URL, and cannot be used as a redirect URL: ${e}`,
      );
    }
  }

  async handle(
    inputRedirectUrl: string,
    eventEmitter?: EventEmitter,
  ): Promise<IncomingRedirectResult> {
    if (!(await this.canHandle(inputRedirectUrl))) {
      throw new Error(
        `AuthCodeRedirectHandler cannot handle [${inputRedirectUrl}]: it is missing one of [code, state].`,
      );
    }

    const url = new URL(inputRedirectUrl);
    // The type assertion is ok, because we checked in canHandle for the presence of a state
    const oauthState = url.searchParams.get("state") as string;

    const sessionId = await getSessionIdFromOauthState(
      this.storageUtility,
      oauthState,
    );
    if (sessionId === undefined) {
      throw new Error(
        `No stored session is associated with the state [${oauthState}]`,
      );
    }

    const oidcContext = await loadOidcContextFromStorage(
      sessionId,
      this.storageUtility,
      this.issuerConfigFetcher,
    );

    const { issuerConfig } = oidcContext;
    // The JWKS URI is mandatory in the spec.
    if (typeof issuerConfig.jwksUri !== "string") {
      throw new Error(
        `JWKS URI is missing from issuer configuration, cannot validate tokens. Expected jwks_uri in ${JSON.stringify(issuerConfig)}`,
      );
    }
    // This should also retrieve the client from storage
    const clientInfo: IClient = await this.clientRegistrar.getClient(
      { sessionId },
      oidcContext.issuerConfig,
    );
    const config = buildClientConfiguration(issuerConfig, clientInfo);
    // Query parameters are allowed in redirect URIs (RFC 6749, section 3.1.2),
    // but openid-client removes them from the redirect_uri token request
    // parameter. Only the parameters added by the OpenID Provider (and the
    // fragment, which isn't allowed) are removed instead.
    const redirectUrl = removeOpenIdParams(inputRedirectUrl);
    redirectUrl.hash = "";
    config[customFetch] = fetchWithRedirectUri(redirectUrl.href);

    let dpopKey: KeyPair | undefined;

    if (oidcContext.dpop) {
      dpopKey = await generateDpopKeyPair(true);
    }
    const tokenSet = await authorizationCodeGrant(
      config,
      url,
      {
        pkceCodeVerifier: oidcContext.codeVerifier,
        expectedState: oauthState,
      },
      undefined,
      { DPoP: await buildDpopHandle(config, dpopKey) },
    ).catch((e: unknown) => {
      throw toOidcProviderError(e);
    });

    // openid-client rejects responses without an access token.
    if (tokenSet.id_token === undefined) {
      // The error message is left minimal on purpose not to leak the tokens.
      throw new Error(
        `The Identity Provider [${issuerConfig.issuer}] did not return the expected tokens: missing at least one of 'access_token', 'id_token'.`,
      );
    }
    let refreshOptions: RefreshOptions | undefined;
    if (tokenSet.refresh_token !== undefined) {
      eventEmitter?.emit(EVENTS.NEW_REFRESH_TOKEN, tokenSet.refresh_token);
      refreshOptions = {
        refreshToken: tokenSet.refresh_token,
        sessionId,
        tokenRefresher: this.tokenRefresher,
      };
    }
    const authFetch = authenticateFetch(
      {
        accessToken: tokenSet.access_token,
        idToken: tokenSet.id_token,
        refreshToken: refreshOptions?.refreshToken,
        dpopKey,
        expiresIn: tokenSet.expires_in,
      },
      {
        refreshOptions: oidcContext.keepAlive ? refreshOptions : undefined,
        eventEmitter,
      },
    );

    // expiresAt is expressed in seconds since epoch.
    const expiresAt =
      typeof tokenSet.expires_in === "number"
        ? Math.trunc(Date.now() / 1000) + tokenSet.expires_in
        : undefined;

    // openid-client validates the ID Token claims, but not its signature, so
    // the signature is validated here.
    const { webId, clientId } = await getWebidFromTokenPayload(
      tokenSet.id_token,
      issuerConfig.jwksUri,
      issuerConfig.issuer,
      clientInfo.clientId,
    );

    eventEmitter?.emit(EVENTS.NEW_TOKENS, {
      accessToken: tokenSet.access_token,
      idToken: tokenSet.id_token,
      refreshToken: tokenSet.refresh_token,
      webId,
      expiresAt,
      dpopKey,
      clientId: clientInfo.clientId,
      issuer: issuerConfig.issuer,
    });

    await saveSessionInfoToStorage(
      this.storageUtility,
      sessionId,
      webId,
      clientId,
      "true",
      tokenSet.refresh_token,
      undefined,
      dpopKey,
    );

    const sessionInfo = await this.sessionInfoManager.get(sessionId);
    if (!sessionInfo) {
      throw new Error(
        `Could not find any session information associated with SessionID [${sessionId}] in our storage.`,
      );
    }

    return Object.assign(sessionInfo, {
      fetch: authFetch,
      expirationDate:
        typeof tokenSet.expires_in === "number"
          ? tokenSet.expires_in * 1000 + Date.now()
          : undefined,
      getLogoutUrl: maybeBuildRpInitiatedLogout({
        idTokenHint: tokenSet.id_token,
        endSessionEndpoint: oidcContext.issuerConfig.endSessionEndpoint,
      }),
    } as IncomingRedirectResult);
  }
}
