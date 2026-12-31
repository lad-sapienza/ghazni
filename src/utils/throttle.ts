/**
 * The proxy in front of bdus.lad-sapienza.it allows 20 requests per second from
 * one address (burst 200), then answers 503. Every request to the API waits its
 * turn here, at half that rate.
 */
const SPACING_MS = 100;
let next = 0;

export async function throttle(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, next);
  next = at + SPACING_MS;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
}
