import assert from "node:assert/strict";
import { test } from "node:test";
import { needsRepositoryExclusion, repositoryBadge, shouldSuggestExclusion } from "../src/lib/repositories.ts";
import type { RepositoryInfo } from "../src/lib/api.ts";

const repository: RepositoryInfo = { kind: "repository", parent: "", ignored: false, tracked: false, dismissed: false };

test("independent repositories need exclusion and an unprotected badge", () => {
  assert.equal(shouldSuggestExclusion(repository), true);
  assert.equal(repositoryBadge(repository), "Unprotected Git");
  const ignored = { ...repository, ignored: true };
  assert.equal(shouldSuggestExclusion(ignored), false);
  assert.equal(repositoryBadge(ignored), "Git repository");
});

test("ignore rules do not protect tracked files", () => {
  const tracked = { ...repository, ignored: true, tracked: true };
  assert.equal(shouldSuggestExclusion(tracked), true);
  assert.equal(repositoryBadge(tracked), "Unprotected Git");
});

test("No suppresses future suggestions while keeping manual exclusion and warning", () => {
  const dismissed = { ...repository, dismissed: true };
  assert.equal(shouldSuggestExclusion(dismissed), false);
  assert.equal(needsRepositoryExclusion(dismissed), true);
  assert.equal(repositoryBadge(dismissed), "Unprotected Git");
});

test("intentional submodules preserve parent tracking without exclusion prompts", () => {
  const submodule: RepositoryInfo = { ...repository, kind: "submodule", tracked: true };
  assert.equal(shouldSuggestExclusion(submodule), false);
  assert.equal(needsRepositoryExclusion(submodule), false);
  assert.equal(repositoryBadge(submodule), "Submodule");
});
