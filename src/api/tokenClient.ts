import type { TokenResponse, WidgetConfig } from "../types";

/**
 * Asks OUR token server for a Direct Line token. The Direct Line secrets for the three
 * Copilot Studio agents live only on that server; the browser only ever sees a short-lived token.
 */
export async function fetchDirectLineToken(config: WidgetConfig): Promise<TokenResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const authToken = config.authToken ?? readStoredToken(config.authStorageKey);
  if (authToken) headers.Authorization = `Bearer ${authToken}`;

  const res = await fetch(config.tokenUrl, {
    method: "POST",
    headers,
    // requestedAudience is a hint only; the server decides from the verified portal token.
    body: JSON.stringify({ requestedAudience: config.audience, region: config.region }),
  });
  if (!res.ok) throw new Error(`Could not start chat (${res.status})`);

  const data = (await res.json()) as Partial<TokenResponse>;
  if (!data.token || !data.domain || !data.userId || !data.audience) {
    throw new Error("Token server returned an incomplete response");
  }
  return data as TokenResponse;
}

/**
 * Reads the portal's login token from localStorage (VETTING's portal keeps it under "accessToken").
 * Read fresh for every chat so a renewed login is picked up. Some apps store it JSON-encoded with
 * quotes, so those are removed. The token server checks it; the widget never decodes or trusts it.
 */
function readStoredToken(key: string | undefined): string | undefined {
  if (!key) return undefined;
  try {
    const raw = window.localStorage.getItem(key)?.trim();
    if (!raw) return undefined;
    const token = raw.replace(/^"(.*)"$/, "$1");
    return token && token !== "null" && token !== "undefined" ? token : undefined;
  } catch {
    // Storage can be blocked (privacy settings, sandboxed iframes): fall back to an anonymous chat.
    return undefined;
  }
}
