import assert from "node:assert/strict";
import { test } from "node:test";
import { REPOS_MARKER, addRepoToNetworkYaml, renderContext, workflowRisks } from "./repos";

const NETWORK = `github:
  org: accordproject
  # Add real repos in Phase 1.
  sandbox_repo: accordproject/sandbox
  repos:
    - accordproject/concerto # in scope
  # trailing comment
`;

test("addRepoToNetworkYaml appends the repo and keeps comments", () => {
  const out = addRepoToNetworkYaml(NETWORK, "accordproject/web-components")!;
  assert.equal(out, NETWORK.replace("# in scope\n", "# in scope\n    - accordproject/web-components\n"));
});

test("addRepoToNetworkYaml returns null when the repo is already listed", () => {
  assert.equal(addRepoToNetworkYaml(NETWORK, "AccordProject/Concerto"), null);
});

test("renderContext lists the repos and the sandbox in place of the marker", () => {
  const out = renderContext(`## Repos in scope\n\n${REPOS_MARKER}\n\n## Next`, ["accordproject/concerto"], "accordproject/sandbox");
  assert.equal(out, "## Repos in scope\n\n- accordproject/concerto\n- accordproject/sandbox (for testing the network itself)\n\n## Next");
});

test("renderContext marks date-versioned repos (decision 96)", () => {
  const out = renderContext(REPOS_MARKER, ["accordproject/concerto", "accordproject/template-playground"], "", ["AccordProject/Template-Playground"]);
  assert.equal(out, "- accordproject/concerto\n- accordproject/template-playground (date versions: vYYYY.MM.DD)");
});

test("renderContext refuses a context file without the marker", () => {
  assert.throws(() => renderContext("## Repos in scope\n", [], ""), /missing the line/);
});

test("workflowRisks flags pull_request_target and runners that aren't GitHub-hosted", () => {
  const wf = `on:
  pull_request_target:
    types: [opened]
jobs:
  build:
    runs-on: [self-hosted, linux]
  test:
    runs-on: \${{ inputs.runner }}
  gpu:
    runs-on: gpu-box
  lint:
    runs-on: ubuntu-latest
`;
  assert.deepEqual(workflowRisks(wf), [
    "uses pull_request_target",
    "job build runs on self-hosted, linux, not a GitHub-hosted runner",
    "job test picks its runner from an expression; check it by hand",
    "job gpu runs on gpu-box, not a GitHub-hosted runner",
  ]);
});

test("workflowRisks resolves a runner from the job's matrix", () => {
  const wf = (os: string) => `on: pull_request
jobs:
  build:
    strategy:
      matrix:
        os: [${os}]
        include:
          - os: macos-latest
    runs-on: \${{ matrix.os }}
`;
  assert.deepEqual(workflowRisks(wf("windows-latest, ubuntu-latest")), []);
  assert.deepEqual(workflowRisks(wf("ubuntu-latest, my-runner")), ["job build runs on my-runner, not a GitHub-hosted runner"]);
});

test("workflowRisks matches runner labels case-insensitively, as GitHub does", () => {
  assert.deepEqual(workflowRisks("on: pull_request\njobs:\n  t:\n    runs-on: macOS-latest\n"), []);
});

test("workflowRisks passes an ordinary pull_request workflow", () => {
  assert.deepEqual(workflowRisks("on: [push, pull_request]\njobs:\n  t:\n    runs-on: ubuntu-latest\n"), []);
});

test("workflowRisks flags a reusable workflow from another repo, whose runners it can't read", () => {
  const wf = `on: pull_request
jobs:
  build:
    uses: some-org/shared/.github/workflows/build.yml@main
    secrets: inherit
  test:
    uses: ./.github/workflows/test.yml
`;
  assert.deepEqual(workflowRisks(wf), [
    "job build calls some-org/shared/.github/workflows/build.yml@main, a workflow in another repo whose runners aren't checked; check it by hand",
  ]);
});

test("workflowRisks passes a reusable workflow from another repo that no pull request starts", () => {
  // As the in-scope repos' stale.yml calls accordproject/.github's: fork code never runs there.
  const wf = "on:\n  schedule:\n    - cron: '30 1 * * *'\n  workflow_dispatch:\njobs:\n  stale:\n    uses: accordproject/.github/.github/workflows/stale.yml@main\n";
  assert.deepEqual(workflowRisks(wf), []);
});

test("workflowRisks checks a reusable workflow in the repo as a file of its own", () => {
  // The caller's local call passes; the called file's own jobs are what gets checked.
  assert.deepEqual(workflowRisks("on: pull_request\njobs:\n  t:\n    uses: ./.github/workflows/t.yml\n"), []);
  assert.deepEqual(workflowRisks("on: workflow_call\njobs:\n  t:\n    runs-on: self-hosted\n"), ["job t runs on self-hosted, not a GitHub-hosted runner"]);
});
