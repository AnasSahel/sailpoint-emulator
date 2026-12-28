import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Level, coverage } from "../scripts/coverage.ts";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

test("the README tells how many operations are real", () => {
  const { operations, distinct, levels } = coverage();
  assert.ok(readme.includes(`**${distinct.toLocaleString("en-US")} distinct operations**`), `distinct: ${distinct}`);
  assert.ok(readme.includes(`${operations.toLocaleString("en-US")} in total`), `total: ${operations}`);
  const rows: [string, Level][] = [["Real rules", "rules"], ["Plain storage", "storage"], ["Sample", "sample"]];
  for (const [label, level] of rows) {
    const { reads, writes } = levels[level];
    assert.ok(readme.includes(`| ${label} | ${reads} | ${writes} | ${reads + writes} |`), `${label}: ${reads} reads, ${writes} writes`);
  }
  assert.ok(readme.includes(`These ${levels.sample.writes} writes report success and change nothing`));
});

test("the README publishes Docker on this machine only", () => {
  for (const [, address] of readme.matchAll(/docker run .*-p (\S+)/g)) assert.match(address!, /^127\.0\.0\.1:/);
});
