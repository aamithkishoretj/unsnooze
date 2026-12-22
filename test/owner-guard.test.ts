import assert from "node:assert/strict";
import { test } from "node:test";
import { assertOwnedRepo, ForbiddenRepoError, pushUrl } from "../src/owner-guard.ts";

test("the user's own forks are allowed", () => {
  assert.equal(assertOwnedRepo("aamithkishoretj/excalidraw").name, "excalidraw");
  assert.equal(pushUrl("aamithkishoretj/uptime-kuma"), "https://github.com/aamithkishoretj/uptime-kuma.git");
});

test("upstream repos, look-alike owners and malformed names are refused", () => {
  const refused = [
    "excalidraw/excalidraw",
    "louislam/uptime-kuma",
    "aamithkishoretj2/excalidraw",
    "xaamithkishoretj/excalidraw",
    "aamithkishoretj-org/excalidraw",
    "AamithKishoreTJ/excalidraw",
    "aamithkishoretj/excalidraw/../../excalidraw/excalidraw",
    "aamithkishoretj/..",
    "aamithkishoretj/",
    "aamithkishoretj",
    " aamithkishoretj/excalidraw",
    "aamithkishoretj/excalidraw\n",
    "https://github.com/aamithkishoretj/excalidraw",
    "evil.com/aamithkishoretj/excalidraw",
    "",
  ];
  for (const repo of refused) {
    assert.throws(() => assertOwnedRepo(repo), ForbiddenRepoError, repo);
    assert.throws(() => pushUrl(repo), ForbiddenRepoError, repo);
  }
});
