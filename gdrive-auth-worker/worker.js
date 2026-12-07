/**
 * Stateless OAuth token proxy for Excalidraw Google Drive sync.
 *
 * Exchanges GIS authorization codes for access + refresh tokens and refreshes
 * expired access tokens without exposing GOOGLE_CLIENT_SECRET to the browser.
 * Refresh tokens are AES-GCM encrypted with TOKEN_ENCRYPTION_KEY and stored
 * client-side, so the worker needs no database and avoids third-party cookies.
 */

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DEFAULT_ALLOWED_ORIGINS = "https://ashytuna.github.io,http://localhost:3001";

const toBase64Url = (bytes) => {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const fromBase64Url = (str) => {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const importAesKey = async (secret) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
};

export const encryptToken = async (plaintext, secret) => {
  const key = await importAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
};

export const decryptToken = async (encoded, secret) => {
  try {
    const parts = typeof encoded === "string" ? encoded.split(".") : [];
    if (parts.length !== 2) {
      return null;
    }
    const key = await importAesKey(secret);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(parts[0]) },
      key,
      fromBase64Url(parts[1]),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
};

const getCorsHeaders = (request, env) => {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return {};
  }
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowed.includes(origin)) {
    return null;
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
};

const jsonResponse = (body, status, corsHeaders) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });

const readJsonBody = async (request) => {
  try {
    return await request.json();
  } catch {
    return null;
  }
};

const postGoogleToken = async (params) => {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
};

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (cors === null) {
      return new Response("Forbidden origin", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "method_not_allowed" }, 405, cors);
    }

    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.TOKEN_ENCRYPTION_KEY) {
      return jsonResponse({ error: "worker_not_configured" }, 500, cors);
    }

    const { pathname } = new URL(request.url);
    const body = await readJsonBody(request);
    if (!body) {
      return jsonResponse({ error: "invalid_json" }, 400, cors);
    }

    if (pathname === "/exchange") {
      if (typeof body.code !== "string" || !body.code) {
        return jsonResponse({ error: "missing_code" }, 400, cors);
      }
      const { ok, status, data } = await postGoogleToken({
        code: body.code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: "postmessage",
        grant_type: "authorization_code",
      });
      if (!ok || !data.access_token) {
        return jsonResponse(
          { error: data.error || "exchange_failed", error_description: data.error_description },
          status >= 400 ? status : 502,
          cors,
        );
      }
      const result = {
        access_token: data.access_token,
        expires_in: Number(data.expires_in || 3600),
      };
      if (data.refresh_token) {
        result.refresh_token_enc = await encryptToken(
          data.refresh_token,
          env.TOKEN_ENCRYPTION_KEY,
        );
      }
      return jsonResponse(result, 200, cors);
    }

    if (pathname === "/refresh") {
      const refreshToken = await decryptToken(body.refresh_token_enc, env.TOKEN_ENCRYPTION_KEY);
      if (!refreshToken) {
        return jsonResponse({ error: "invalid_grant" }, 401, cors);
      }
      const { ok, status, data } = await postGoogleToken({
        refresh_token: refreshToken,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        grant_type: "refresh_token",
      });
      if (!ok || !data.access_token) {
        const isRevoked = data.error === "invalid_grant";
        return jsonResponse(
          { error: data.error || "refresh_failed", error_description: data.error_description },
          isRevoked ? 401 : status >= 400 ? status : 502,
          cors,
        );
      }
      return jsonResponse(
        {
          access_token: data.access_token,
          expires_in: Number(data.expires_in || 3600),
        },
        200,
        cors,
      );
    }

    if (pathname === "/revoke") {
      const refreshToken = await decryptToken(body.refresh_token_enc, env.TOKEN_ENCRYPTION_KEY);
      if (refreshToken) {
        await fetch(GOOGLE_REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refreshToken }),
        }).catch(() => {});
      }
      return jsonResponse({ ok: true }, 200, cors);
    }

    return jsonResponse({ error: "not_found" }, 404, cors);
  },
};
