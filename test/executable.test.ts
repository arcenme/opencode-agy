import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { resolveAgyExecutable } from "../src/executable";

const fixtures: string[] = [];
const previous = { HOME: process.env.HOME, PATH: process.env.PATH };

afterEach(() => {
  for (const key of ["HOME", "PATH"] as const) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy lookup test ")));
  fixtures.push(root);
  const home = join(root, "home");
  mkdirSync(home);
  process.env.HOME = home;
  return { root, home };
}

function fakeExecutable(path: string, mode = 0o700) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode });
  return path;
}

test("prefers the local home install over the home bin fallback", () => {
  const { home } = fixture();
  const fallback = fakeExecutable(join(home, "bin", "agy"));
  expect(resolveAgyExecutable()).toBe(fallback);
  const local = fakeExecutable(join(home, ".local", "bin", "agy"));
  expect(resolveAgyExecutable()).toBe(local);
});

test("an explicit absolute executable takes priority; invalid overrides do not fall back", () => {
  const { home, root } = fixture();
  const local = fakeExecutable(join(home, ".local", "bin", "agy"));
  const explicit = fakeExecutable(join(root, "custom install", "agy"));
  const nonExecutable = fakeExecutable(join(root, "not executable"), 0o600);
  expect(resolveAgyExecutable()).toBe(local);
  expect(resolveAgyExecutable(explicit)).toBe(explicit);
  for (const invalid of ["", "agy", "./agy", dirname(explicit), `${explicit}\0`, join(root, "missing"), nonExecutable]) {
    expect(resolveAgyExecutable(invalid)).toBeUndefined();
  }
});

test("ignores absolute and relative PATH entries even when they contain an executable", () => {
  const { root } = fixture();
  const injected = fakeExecutable(join(root, "project", "bin", "agy"));
  process.env.PATH = dirname(injected);
  expect(resolveAgyExecutable()).not.toBe(injected);
  process.env.PATH = relative(process.cwd(), dirname(injected));
  expect(resolveAgyExecutable()).not.toBe(injected);
});

test("automatic lookup follows trusted symlinks, not links into a workspace", () => {
  const { root, home } = fixture();
  const workspace = fakeExecutable(join(root, "project", "agy"));
  const bin = join(home, ".local", "bin");
  const local = join(bin, "agy");
  const fallback = fakeExecutable(join(home, "bin", "agy"));
  mkdirSync(bin, { recursive: true });
  symlinkSync(workspace, local);
  expect(resolveAgyExecutable()).toBe(fallback);
  expect(resolveAgyExecutable(local)).toBe(workspace); // An explicit override is deliberate.
  rmSync(local);
  const versioned = fakeExecutable(join(bin, "agy-v1"));
  symlinkSync("agy-v1", local);
  expect(resolveAgyExecutable()).toBe(versioned);
});
