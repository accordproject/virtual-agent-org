import assert from "node:assert/strict";
import { test } from "node:test";
import { withHeader } from "./maintainers-pull";

test("the copy is the registry's text under a header naming its commit", () => {
  const out = withHeader("areas:\r\n  concerto: {}\r\n\n\n", "accordproject/technical-steering-committee/maintainers.yaml", "55efe02ac4c7d8a1", "2026-12-05T10:00:00Z");
  assert.equal(
    out,
    "# Copied from accordproject/technical-steering-committee/maintainers.yaml at 55efe02ac4c7 (2026-12-05)\n" +
      "# by `npm run maintainers:pull`. Don't edit it here: change the TSC registry, then pull again.\n\nareas:\n  concerto: {}\n",
  );
});
