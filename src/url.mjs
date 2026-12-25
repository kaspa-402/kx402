// The URL a payment is made for, written the way the gateway will see it. A payment is bound to its
// request, and it is on chain before the gateway answers, so the URL must be the same at both ends.
// Two things are lost on the way: a "?" with nothing after it and a "#fragment". fetch sends the
// request without either, so a payment bound to the URL as written is for a request the gateway
// never saw. Both are removed here, before the offer is fetched and before anything is signed.
export function resourceUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`not an http(s) URL: ${url}`);
  u.hash = "";
  if (u.search === "") u.search = ""; // drops a bare "?"
  return u.toString();
}
