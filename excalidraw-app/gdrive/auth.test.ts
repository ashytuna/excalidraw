import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker, {
  decryptToken,
  encryptToken,
} from "../../gdrive-auth-worker/worker";

import { DriveAuthError, ensureAccessToken, getAccessToken } from "./auth";

const TOKEN_KEY = "excalidraw-gdrive-token";
const REFRESH_KEY = "excalidraw-gdrive-refresh";
const AUTH_URL = "https://auth.example.workers.dev";

describe("gdrive auth refresh flow", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns cached access token without calling worker", async () => {
    localStorage.setItem(
      TOKEN_KEY,
      JSON.stringify({
        accessToken: "valid-token",
        expiresAt: Date.now() + 10 * 60 * 1000,
      }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    expect(await ensureAccessToken(AUTH_URL)).toBe("valid-token");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refreshes expired access token via worker and deduplicates concurrent calls", async () => {
    localStorage.setItem(
      TOKEN_KEY,
      JSON.stringify({ accessToken: "old", expiresAt: Date.now() - 1000 }),
    );
    localStorage.setItem(REFRESH_KEY, "enc-refresh-1");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ access_token: "fresh-token", expires_in: 3600 }),
        { status: 200 },
      ),
    );

    const [t1, t2] = await Promise.all([
      ensureAccessToken(AUTH_URL),
      ensureAccessToken(AUTH_URL),
    ]);

    expect(t1).toBe("fresh-token");
    expect(t2).toBe("fresh-token");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getAccessToken()).toBe("fresh-token");
  });

  it("clears stored refresh token and returns null when worker responds 401", async () => {
    localStorage.setItem(REFRESH_KEY, "revoked-refresh");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 401 }),
    );

    expect(await ensureAccessToken(AUTH_URL)).toBeNull();
    expect(localStorage.getItem(REFRESH_KEY)).toBeNull();
  });

  it("preserves stored refresh token on transient worker errors", async () => {
    localStorage.setItem(REFRESH_KEY, "enc-refresh-2");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "server_error" }), { status: 503 }),
    );

    await expect(ensureAccessToken(AUTH_URL)).rejects.toThrow(DriveAuthError);
    expect(localStorage.getItem(REFRESH_KEY)).toBe("enc-refresh-2");
  });
});

describe("gdrive-auth-worker", () => {
  const env = {
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    TOKEN_ENCRYPTION_KEY: "test-secret-key",
    ALLOWED_ORIGINS: "https://ashytuna.github.io",
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("round-trips AES-GCM token encryption and rejects tampered ciphertext", async () => {
    const enc = await encryptToken("1//refresh-token-abc", env.TOKEN_ENCRYPTION_KEY);
    expect(enc).not.toContain("refresh-token-abc");
    expect(await decryptToken(enc, env.TOKEN_ENCRYPTION_KEY)).toBe(
      "1//refresh-token-abc",
    );
    expect(await decryptToken(`${enc}x`, env.TOKEN_ENCRYPTION_KEY)).toBeNull();
    expect(await decryptToken(enc, "wrong-key")).toBeNull();
  });

  it("rejects requests from disallowed origins", async () => {
    const res = await worker.fetch(
      new Request("https://worker.test/refresh", {
        method: "POST",
        headers: { Origin: "https://evil.example" },
      }),
      env,
    );
    expect(res.status).toBe(403);
  });

  it("exchanges code and refreshes encrypted token", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "at-1",
            expires_in: 3600,
            refresh_token: "rt-1",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ access_token: "at-2", expires_in: 3600 }),
          { status: 200 },
        ),
      );

    const exchangeRes = await worker.fetch(
      new Request("https://worker.test/exchange", {
        method: "POST",
        headers: {
          Origin: "https://ashytuna.github.io",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ code: "auth-code" }),
      }),
      env,
    );
    expect(exchangeRes.status).toBe(200);
    expect(exchangeRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://ashytuna.github.io",
    );
    const exchanged = await exchangeRes.json();
    expect(exchanged.access_token).toBe("at-1");
    expect(exchanged.refresh_token_enc).toBeTruthy();

    const refreshRes = await worker.fetch(
      new Request("https://worker.test/refresh", {
        method: "POST",
        headers: {
          Origin: "https://ashytuna.github.io",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refresh_token_enc: exchanged.refresh_token_enc }),
      }),
      env,
    );
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toEqual({
      access_token: "at-2",
      expires_in: 3600,
    });
  });
});
