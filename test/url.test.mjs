import test from "node:test";
import assert from "node:assert/strict";
import { resourceUrl } from "../src/url.mjs";

const G = "https://gw.example/exact";

test("a bare ? is dropped", () => {
  assert.equal(new URL(G + "?").toString(), G + "?"); // the URL parser keeps it: this is the case that lost payments
  assert.equal(resourceUrl(G + "?"), G);
  assert.equal(resourceUrl(G + "?#x"), G);
});

test("a fragment is dropped; a real query is kept as it is", () => {
  assert.equal(resourceUrl(G + "#top"), G);
  assert.equal(resourceUrl(G + "?q=a%20b&x=#top"), G + "?q=a%20b&x=");
  assert.equal(resourceUrl(G + "?ticker=NACHO"), G + "?ticker=NACHO");
  assert.equal(resourceUrl(G), G);
});

test("anything that is not an http(s) URL is refused", () => {
  assert.throws(() => resourceUrl("exact?"));
  assert.throws(() => resourceUrl("file:///etc/passwd"), /not an http\(s\) URL/);
});
