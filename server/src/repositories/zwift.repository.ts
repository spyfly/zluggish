import { t } from '#src/i18n/index';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { Option, Schema } from 'effect';

export const officialRelay = 'https://us-or-rly101.zwift.com';
export const officialTokenUrl = 'https://secure.zwift.com/auth/realms/zwift/protocol/openid-connect/token';
export const officialLogoutUrl = 'https://secure.zwift.com/auth/realms/zwift/protocol/openid-connect/logout';
export const officialGameClientId = 'Zwift Game Client';
export const officialLauncherClientId = 'Game_Launcher';

const tokenRefreshSkewMs = 60_000;
const defaultTokenTtlMs = 300_000;

const tokenResponseSchema = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Finite),
});

const jwtPayloadSchema = Schema.Struct({
  azp: Schema.optional(Schema.String),
  exp: Schema.optional(Schema.Finite),
});

type TokenResponse = (typeof tokenResponseSchema)['Type'];

type AuthSource =
  | { readonly kind: 'password'; readonly username: string; readonly password: string; readonly clientId: string }
  | { readonly kind: 'refresh_token'; readonly refreshToken: string; readonly clientId: string };

interface CachedToken {
  readonly credentialHash: string;
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly clientId: string;
  readonly expiresAtMs: number;
}

export interface OfficialLoginOptions {
  readonly playerId?: number;
  readonly forceRefresh?: boolean;
  readonly signal?: AbortSignal;
}

function decodeJwtPayload(token: string) {
  const parts = token.split('.');

  if (parts.length !== 3 || !parts[1]) {
    return Option.none();
  }

  try {
    return Schema.decodeUnknownOption(jwtPayloadSchema)(
      JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
    );
  } catch {
    return Option.none();
  }
}

function detectRefreshClientId(refreshToken: string) {
  const decoded = decodeJwtPayload(refreshToken);

  return Option.isSome(decoded) && decoded.value.azp ? decoded.value.azp : officialLauncherClientId;
}

function tokenExpiresAtMs(accessToken: string, expiresIn?: number, now = Date.now()) {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    return now + expiresIn * 1000;
  }
  const decoded = decodeJwtPayload(accessToken);

  if (Option.isSome(decoded) && decoded.value.exp !== undefined && decoded.value.exp > 0) {
    return decoded.value.exp * 1000;
  }

  return now + defaultTokenTtlMs;
}

function parseAuthSource(username: string, password: string): AuthSource {
  const trimmed = username.trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'refresh_token' || lower.startsWith('refresh_token:')) {
    const explicitClientId = lower.startsWith('refresh_token:') ? trimmed.slice('refresh_token:'.length).trim() : '';
    const refreshToken = password.trim();

    return {
      kind: 'refresh_token',
      refreshToken,
      clientId: explicitClientId || detectRefreshClientId(refreshToken),
    };
  }

  return {
    kind: 'password',
    username,
    password,
    clientId: officialGameClientId,
  };
}

export class ZwiftRepository {
  static parseAuthSource = parseAuthSource;

  private readonly crypto = new CryptoRepository();

  private readonly tokenCache = new Map<string, CachedToken>();

  private readonly inFlightTokens = new Map<string, { readonly key: string; readonly promise: Promise<string> }>();

  private async requestTokenGrant(params: Record<string, string>, signal: AbortSignal): Promise<TokenResponse> {
    const response = await fetch(officialTokenUrl, {
      method: 'POST',
      headers: {
        'User-Agent': 'Zwift/1.5 (iPhone; iOS 9.0.2; Scale/2.00)',
        'Accept-Language': 'en-US;q=1',
      },
      body: new URLSearchParams(params),
      signal,
    });

    if (!response.ok) {
      throw new Error(t('zwift_login_was_rejected'), {
        cause: { status: response.status, grantType: params.grant_type },
      });
    }

    return Schema.decodeUnknownSync(tokenResponseSchema)(await response.json());
  }

  async officialTokens(username: string, password: string, signal = AbortSignal.timeout(30_000)) {
    const source = parseAuthSource(username, password);

    if (source.kind === 'refresh_token') {
      return this.requestTokenGrant(
        {
          client_id: source.clientId,
          grant_type: 'refresh_token',
          refresh_token: source.refreshToken,
        },
        signal,
      );
    }

    return this.requestTokenGrant(
      {
        client_id: source.clientId,
        username: source.username,
        password: source.password,
        grant_type: 'password',
      },
      signal,
    );
  }

  async officialLogin(username: string, password: string, options: OfficialLoginOptions = {}) {
    const source = parseAuthSource(username, password);
    const credentialHash = this.crypto.sha256(
      source.kind === 'refresh_token'
        ? `refresh_token\0${source.clientId}\0${source.refreshToken}`
        : `password\0${source.clientId}\0${source.username}\0${source.password}`,
    );
    const scopeKey = options.playerId === undefined ? `cred:${credentialHash}` : `rider:${options.playerId}`;
    const cached = this.tokenCache.get(scopeKey);
    const validCached = cached && cached.credentialHash === credentialHash ? cached : undefined;

    if (!options.forceRefresh && validCached && Date.now() + tokenRefreshSkewMs < validCached.expiresAtMs) {
      return validCached.accessToken;
    }

    const requestKey = `${credentialHash}:${options.forceRefresh ? 'force' : 'normal'}`;
    const existing = this.inFlightTokens.get(scopeKey);

    if (existing && existing.key === requestKey) {
      return existing.promise;
    }

    const promise = this.acquireCachedToken(
      scopeKey,
      credentialHash,
      source,
      validCached,
      options.signal ?? AbortSignal.timeout(30_000),
    );

    this.inFlightTokens.set(scopeKey, { key: requestKey, promise });

    try {
      return await promise;
    } finally {
      if (this.inFlightTokens.get(scopeKey)?.promise === promise) {
        this.inFlightTokens.delete(scopeKey);
      }
    }
  }

  private async acquireCachedToken(
    scopeKey: string,
    credentialHash: string,
    source: AuthSource,
    cached: CachedToken | undefined,
    signal: AbortSignal,
  ) {
    const refreshToken = cached?.refreshToken ?? (source.kind === 'refresh_token' ? source.refreshToken : null);
    const clientId = cached?.clientId ?? source.clientId;
    let tokens: TokenResponse | undefined;

    if (refreshToken) {
      try {
        tokens = await this.requestTokenGrant(
          {
            client_id: clientId,
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          },
          signal,
        );
      } catch (error) {
        if (source.kind !== 'password') {
          throw error;
        }
      }
    }

    if (!tokens) {
      if (source.kind !== 'password') {
        throw new Error(t('zwift_login_was_rejected'));
      }
      tokens = await this.requestTokenGrant(
        {
          client_id: source.clientId,
          username: source.username,
          password: source.password,
          grant_type: 'password',
        },
        signal,
      );
    }

    const entry: CachedToken = {
      credentialHash,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? refreshToken,
      clientId,
      expiresAtMs: tokenExpiresAtMs(tokens.access_token, tokens.expires_in),
    };
    this.tokenCache.set(scopeKey, entry);

    return entry.accessToken;
  }

  invalidate(playerId: number) {
    const scopeKey = `rider:${playerId}`;
    this.tokenCache.delete(scopeKey);
    this.inFlightTokens.delete(scopeKey);
  }

  officialHeaders = (token: string) => ({
    Authorization: t('zwift_bearer', { value1: token }),
    'User-Agent': 'Zwift/115 CFNetwork/758.0.2 Darwin/15.0.0',
    'Accept-Language': 'en-us',
  });
}
