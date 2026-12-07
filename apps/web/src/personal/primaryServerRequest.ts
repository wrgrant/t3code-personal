import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";

/**
 * A JSON request to one of this machine's fork-only server routes: the cookie when the page is
 * served by that server, the desktop's bearer token otherwise.
 */
export async function requestPrimaryServer(
  route: string,
  init?: { method: "POST"; body: string },
): Promise<unknown> {
  const url = resolvePrimaryEnvironmentHttpUrl(route);
  const sameOrigin =
    window.desktopBridge === undefined && new URL(url).origin === window.location.origin;
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = sameOrigin ? null : await readDesktopPrimaryBearerToken();
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers,
    credentials: sameOrigin ? "include" : "omit",
  });
  if (!response.ok) throw new Error(`${route}: ${response.status}`);
  return response.json();
}
