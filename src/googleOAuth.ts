import { Platform, requestUrl } from "obsidian";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DEFAULT_REDIRECT_URI = "http://127.0.0.1";

export interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const rand = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = base64UrlEncode(rand);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier)
  );
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function generateOAuthState(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)));
}

export function buildGoogleAuthUrl(
  clientId: string,
  redirectUri = DEFAULT_REDIRECT_URI,
  codeChallenge?: string,
  state?: string
): string {
  const params = new URLSearchParams({
    client_id: clientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    ...(codeChallenge
      ? { code_challenge: codeChallenge, code_challenge_method: "S256" }
      : {}),
    ...(state ? { state } : {}),
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

export function extractAuthCode(input: string): string {
  const trimmed = input.trim().replace(/^["']+|["']+$/g, "").trim();
  if (!trimmed) return "";

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const err = url.searchParams.get("error");
      if (err) {
        throw new Error(`Google authorization denied: ${err}`);
      }
      const code = url.searchParams.get("code");
      if (code) return code.trim();
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Google authorization denied:")) {
        throw e;
      }
    }
  }

  if (trimmed.startsWith("?") || /(?:^|&)code=/.test(trimmed) || /(?:^|&)error=/.test(trimmed)) {
    const qs = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    const params = new URLSearchParams(qs);
    const err = params.get("error");
    if (err) {
      throw new Error(`Google authorization denied: ${err}`);
    }
    const code = params.get("code");
    if (code) return code.trim();
  }

  if (/^4%2F/i.test(trimmed) && /%[0-9A-Fa-f]{2}/.test(trimmed)) {
    try {
      return decodeURIComponent(trimmed).trim();
    } catch {
      return trimmed;
    }
  }

  return trimmed;
}

export async function exchangeGoogleAuthCode(
  clientId: string,
  clientSecret: string,
  rawCodeOrUrl: string,
  redirectUri = DEFAULT_REDIRECT_URI,
  codeVerifier?: string
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const code = extractAuthCode(rawCodeOrUrl);
  if (!code) {
    throw new Error("Authorization code is empty.");
  }

  const body = new URLSearchParams({
    code,
    client_id: clientId.trim(),
    client_secret: clientSecret.trim(),
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  }).toString();

  const res = await requestUrl({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    throw: false,
  });

  if (res.status !== 200) {
    throw new Error(`Google OAuth exchange failed (${res.status}): ${res.text}`);
  }

  const data = res.json as OAuthTokenResponse;
  if (!data || typeof data.access_token !== "string") {
    throw new Error("Invalid Google OAuth token response.");
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
    expiresAt: Date.now() + (Number(data.expires_in ?? 3600) - 60) * 1000,
  };
}

let activeLoopbackCancel: (() => void) | null = null;

export function cancelActiveDesktopLoopbackOAuth(): void {
  if (activeLoopbackCancel) {
    activeLoopbackCancel();
    activeLoopbackCancel = null;
  }
}

export async function runDesktopLoopbackOAuth(
  clientId: string,
  clientSecret: string
): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  if (!Platform.isDesktopApp) {
    throw new Error("Loopback OAuth server is only supported on Desktop.");
  }
  cancelActiveDesktopLoopbackOAuth();

  const { codeVerifier, codeChallenge } = await generatePkcePair();
  const expectedState = generateOAuthState();
  const req = (window as unknown as { require?: (id: string) => unknown }).require;
  if (typeof req !== "function") {
    throw new Error("Loopback OAuth server is only supported on Obsidian Desktop.");
  }
  const http = req("http") as typeof import("http");

  return new Promise((resolve, reject) => {
    let settled = false;
    const sockets = new Set<import("net").Socket>();

    const cleanupServer = () => {
      window.clearTimeout(timer);
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
          // Ignore socket destroy errors
        }
      }
      sockets.clear();
      try {
        server.close();
      } catch {
        // Ignore close errors
      }
      if (activeLoopbackCancel === cancelSelf) {
        activeLoopbackCancel = null;
      }
    };

    const cancelSelf = () => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(new Error("Previous sign-in attempt was replaced by a new sign-in request."));
      }
    };
    activeLoopbackCancel = cancelSelf;

    const server = http.createServer((req, res) => {
      void (async () => {
        try {
          const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
          const errParam = reqUrl.searchParams.get("error");
          const code = reqUrl.searchParams.get("code");
          const returnedState = reqUrl.searchParams.get("state");

          if (errParam) {
            res.writeHead(400, {
              "Content-Type": "text/html; charset=utf-8",
              Connection: "close",
            });
            res.end(
              "<h3>Google authorization was cancelled or denied. You may close this tab.</h3>"
            );
            if (!settled) {
              settled = true;
              cleanupServer();
              const hint =
                errParam === "redirect_uri_mismatch"
                  ? " (Make sure your Google Cloud OAuth Client ID is type 'Desktop app', not 'Web application'.)"
                  : "";
              reject(new Error(`Google OAuth denied: ${errParam}${hint}`));
            }
            return;
          }

          if (!code) {
            res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
            res.end("Waiting for Google OAuth callback...");
            return;
          }

          if (returnedState !== expectedState) {
            res.writeHead(400, {
              "Content-Type": "text/html; charset=utf-8",
              Connection: "close",
            });
            res.end(
              "<h3>Invalid OAuth state parameter. Please restart sign-in from Obsidian.</h3>"
            );
            if (!settled) {
              settled = true;
              cleanupServer();
              reject(new Error("Google OAuth state mismatch (CSRF check failed)."));
            }
            return;
          }

          if (!settled) {
            settled = true;
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 80;
            const redirectUri = `http://127.0.0.1:${port}`;
            let tokens: { accessToken: string; refreshToken: string; expiresAt: number };
            try {
              tokens = await exchangeGoogleAuthCode(
                clientId,
                clientSecret,
                code,
                redirectUri,
                codeVerifier
              );
            } catch (exchangeErr) {
              res.writeHead(500, {
                "Content-Type": "text/html; charset=utf-8",
                Connection: "close",
              });
              res.end(
                "<h3>Google sign-in failed while exchanging authorization code. Check your Client Secret in Obsidian.</h3>"
              );
              cleanupServer();
              reject(
                exchangeErr instanceof Error ? exchangeErr : new Error(String(exchangeErr))
              );
              return;
            }
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              Connection: "close",
            });
            res.end(
              "<h3>Connected to Google Drive! You can close this browser tab and return to Obsidian.</h3>"
            );
            cleanupServer();
            resolve(tokens);
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanupServer();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      })();
    });

    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(new Error("Google sign-in timed out after 2 minutes."));
      }
    }, 120_000);

    server.on("error", (err) => {
      if (!settled) {
        settled = true;
        cleanupServer();
        reject(err);
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        settled = true;
        cleanupServer();
        reject(new Error("Could not bind local loopback OAuth port."));
        return;
      }
      const redirectUri = `http://127.0.0.1:${addr.port}`;
      const authUrl = buildGoogleAuthUrl(clientId, redirectUri, codeChallenge, expectedState);
      try {
        window.open(authUrl, "_blank");
      } catch (openErr) {
        if (!settled) {
          settled = true;
          cleanupServer();
          reject(
            openErr instanceof Error ? openErr : new Error("Failed to open browser window.")
          );
        }
      }
    });
  });
}
