/**
 * Google Identity Services auth for Excalidraw Drive sync.
 *
 * When `VITE_APP_GDRIVE_AUTH_URL` is configured, uses the GIS authorization
 * code model (`initCodeClient`) with a tiny stateless Worker that holds the
 * client secret and returns an encrypted refresh token, allowing silent
 * access-token renewal across sessions without re-prompting every hour.
 *
 * When `VITE_APP_GDRIVE_AUTH_URL` is unset, falls back to the client-only
 * GIS token model (`initTokenClient`, ~1h access tokens, no refresh token).
 */

const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";
const SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const TOKEN_STORAGE_KEY = "excalidraw-gdrive-token";
const REFRESH_STORAGE_KEY = "excalidraw-gdrive-refresh";
// treat tokens as expired a bit early so in-flight requests don't 401
const EXPIRY_MARGIN_MS = 60 * 1000;

export const GOOGLE_CLIENT_ID = import.meta.env.VITE_APP_GOOGLE_CLIENT_ID || "";
export const GDRIVE_AUTH_URL = (
  import.meta.env.VITE_APP_GDRIVE_AUTH_URL || ""
).replace(/\/$/, "");

export const isDriveSyncAvailable = () => !!GOOGLE_CLIENT_ID;
const hasRefreshFlow = () => !!GDRIVE_AUTH_URL;

type StoredToken = { accessToken: string; expiresAt: number };

// minimal typings of the GIS bits we use
type TokenResponse = {
  access_token?: string;
  expires_in?: number | string;
  error?: string;
  error_description?: string;
};
type CodeResponse = {
  code?: string;
  error?: string;
  error_description?: string;
};
type TokenClient = {
  callback: (response: TokenResponse) => void;
  error_callback?: (error: { type: string; message?: string }) => void;
  requestAccessToken: (overrides?: { prompt?: string }) => void;
};
type CodeClient = {
  requestCode: () => void;
};
declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: TokenResponse) => void;
            error_callback?: (error: {
              type: string;
              message?: string;
            }) => void;
          }) => TokenClient;
          initCodeClient: (config: {
            client_id: string;
            scope: string;
            ux_mode?: "popup" | "redirect";
            select_account?: boolean;
            callback: (response: CodeResponse) => void;
            error_callback?: (error: {
              type: string;
              message?: string;
            }) => void;
          }) => CodeClient;
          revoke: (token: string, done?: () => void) => void;
        };
      };
    };
  }
}

export class DriveAuthError extends Error {}

let gisPromise: Promise<void> | null = null;

const loadGIS = () => {
  if (!gisPromise) {
    gisPromise = new Promise<void>((resolve, reject) => {
      if (window.google?.accounts?.oauth2) {
        return resolve();
      }
      const script = document.createElement("script");
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        gisPromise = null;
        reject(new DriveAuthError("Failed to load Google Identity Services"));
      };
      document.head.appendChild(script);
    });
  }
  return gisPromise;
};

let tokenClient: TokenClient | null = null;
let refreshPromise: Promise<string | null> | null = null;

const readStoredToken = (): StoredToken | null => {
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredToken) : null;
  } catch {
    return null;
  }
};

const storeToken = (token: StoredToken | null) => {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(token));
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch (error) {
    console.error(error);
  }
};

const readStoredRefreshToken = (): string | null => {
  try {
    return localStorage.getItem(REFRESH_STORAGE_KEY) || null;
  } catch {
    return null;
  }
};

const storeRefreshToken = (token: string | null) => {
  try {
    if (token) {
      localStorage.setItem(REFRESH_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(REFRESH_STORAGE_KEY);
    }
  } catch (error) {
    console.error(error);
  }
};

/** valid (non-expired) access token, or null if expired/missing */
export const getAccessToken = (): string | null => {
  const token = readStoredToken();
  if (token && token.expiresAt - EXPIRY_MARGIN_MS > Date.now()) {
    return token.accessToken;
  }
  return null;
};

/** true if we have a valid access token or a refresh token we can renew with */
export const hasStoredAuth = (): boolean =>
  !!getAccessToken() || (hasRefreshFlow() && !!readStoredRefreshToken());

/** drops the cached access token so the next request refreshes or re-auths */
export const invalidateAccessToken = () => storeToken(null);

const refreshAccessToken = async (
  authUrl: string,
  refreshTokenEnc: string,
): Promise<string | null> => {
  const response = await fetch(`${authUrl}/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token_enc: refreshTokenEnc }),
  });

  if (response.status === 401) {
    // refresh token revoked or expired (e.g. 7-day Testing limit) -> re-auth
    storeToken(null);
    storeRefreshToken(null);
    return null;
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new DriveAuthError(
      body.error_description || body.error || `Auth refresh failed (${response.status})`,
    );
  }

  const data = (await response.json()) as TokenResponse;
  if (!data.access_token) {
    throw new DriveAuthError("Auth worker returned no access token");
  }
  storeToken({
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  });
  return data.access_token;
};

/**
 * Returns a valid access token, silently refreshing via the auth worker if
 * expired. Returns null only when interactive sign-in is required.
 */
export const ensureAccessToken = async (
  authUrl = GDRIVE_AUTH_URL,
): Promise<string | null> => {
  const cached = getAccessToken();
  if (cached) {
    return cached;
  }
  if (!authUrl) {
    return null;
  }
  const refreshTokenEnc = readStoredRefreshToken();
  if (!refreshTokenEnc) {
    return null;
  }
  if (!refreshPromise) {
    refreshPromise = refreshAccessToken(authUrl, refreshTokenEnc).finally(
      () => {
        refreshPromise = null;
      },
    );
  }
  return refreshPromise;
};

const requestAccessTokenViaCode = async (opts: {
  prompt?: "" | "consent" | "select_account";
}): Promise<string> => {
  const code = await new Promise<string>((resolve, reject) => {
    const codeClient = window.google!.accounts.oauth2.initCodeClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPE,
      ux_mode: "popup",
      select_account: opts.prompt === "select_account",
      callback: (response) => {
        if (response.error || !response.code) {
          reject(
            new DriveAuthError(
              response.error_description || response.error || "auth failed",
            ),
          );
          return;
        }
        resolve(response.code);
      },
      error_callback: (error) => {
        reject(new DriveAuthError(error.message || error.type));
      },
    });
    codeClient.requestCode();
  });

  const response = await fetch(`${GDRIVE_AUTH_URL}/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });

  const data = (await response.json().catch(() => ({}))) as TokenResponse & {
    refresh_token_enc?: string;
  };
  if (!response.ok || !data.access_token) {
    throw new DriveAuthError(
      data.error_description || data.error || "token exchange failed",
    );
  }

  storeToken({
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  });
  if (data.refresh_token_enc) {
    storeRefreshToken(data.refresh_token_enc);
  }
  return data.access_token;
};

/**
 * Opens the Google popup. Must be called from a user gesture (click).
 */
export const requestAccessToken = async (
  opts: { prompt?: "" | "consent" | "select_account" } = {},
): Promise<string> => {
  await loadGIS();

  if (hasRefreshFlow()) {
    return requestAccessTokenViaCode(opts);
  }

  return new Promise<string>((resolve, reject) => {
    if (!tokenClient) {
      tokenClient = window.google!.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: SCOPE,
        callback: () => {},
      });
    }
    tokenClient.callback = (response) => {
      if (response.error || !response.access_token) {
        reject(
          new DriveAuthError(
            response.error_description || response.error || "auth failed",
          ),
        );
        return;
      }
      storeToken({
        accessToken: response.access_token,
        expiresAt: Date.now() + Number(response.expires_in || 3600) * 1000,
      });
      resolve(response.access_token);
    };
    // popup closed / blocked
    tokenClient.error_callback = (error) => {
      reject(new DriveAuthError(error.message || error.type));
    };
    tokenClient.requestAccessToken({ prompt: opts.prompt ?? "" });
  });
};

export const revokeAccess = async () => {
  const token = readStoredToken();
  const refreshTokenEnc = readStoredRefreshToken();
  storeToken(null);
  storeRefreshToken(null);
  if (refreshTokenEnc && hasRefreshFlow()) {
    await fetch(`${GDRIVE_AUTH_URL}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token_enc: refreshTokenEnc }),
    }).catch((error) => console.warn(error));
  }
  if (token) {
    try {
      await loadGIS();
      window.google?.accounts.oauth2.revoke(token.accessToken);
    } catch (error) {
      console.warn(error);
    }
  }
};
