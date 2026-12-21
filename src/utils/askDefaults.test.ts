import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultAskBackground,
  envAskSkipPermissions,
  resolveAskSkipPermissions,
} from "./askDefaults.js";
import { Logger } from "./logger.js";

const KEYS = [
  "AGY_MCP_DEFAULT_BACKGROUND",
  "AGY_MCP_DEFAULT_SKIP_PERMISSIONS",
] as const;

function withEnv(
  vars: Partial<Record<(typeof KEYS)[number], string>>,
  fn: () => void,
) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) {
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    fn();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("ask defaults are off when the env vars are unset or invalid", () => {
  withEnv({}, () => {
    assert.equal(defaultAskBackground(), false);
    assert.equal(envAskSkipPermissions(), undefined);
    assert.equal(resolveAskSkipPermissions(undefined), undefined);
  });
  withEnv(
    {
      AGY_MCP_DEFAULT_BACKGROUND: "maybe",
      AGY_MCP_DEFAULT_SKIP_PERMISSIONS: "2",
    },
    () => {
      assert.equal(defaultAskBackground(), false);
      assert.equal(envAskSkipPermissions(), undefined);
    },
  );
});

test("ask defaults accept true/false spellings", () => {
  for (const value of ["1", "true", "YES", "on"]) {
    withEnv(
      {
        AGY_MCP_DEFAULT_BACKGROUND: value,
        AGY_MCP_DEFAULT_SKIP_PERMISSIONS: value,
      },
      () => {
        assert.equal(defaultAskBackground(), true, value);
        assert.equal(envAskSkipPermissions(), true, value);
      },
    );
  }
  for (const value of ["0", "false", "NO", "off"]) {
    withEnv(
      {
        AGY_MCP_DEFAULT_BACKGROUND: value,
        AGY_MCP_DEFAULT_SKIP_PERMISSIONS: value,
      },
      () => {
        assert.equal(defaultAskBackground(), false, value);
        assert.equal(envAskSkipPermissions(), false, value);
      },
    );
  }
});

test("explicit skipPermissions wins, mode disables the env default", () => {
  withEnv({ AGY_MCP_DEFAULT_SKIP_PERMISSIONS: "true" }, () => {
    assert.equal(resolveAskSkipPermissions(undefined), true);
    assert.equal(resolveAskSkipPermissions(undefined, "plan"), undefined);
    assert.equal(resolveAskSkipPermissions(false), false);
    assert.equal(resolveAskSkipPermissions(true, "auto"), true);
  });
});

test("unrecognized env values warn instead of silently falling back", () => {
  const original = Logger.warn;
  const warnings: string[] = [];
  Logger.warn = (message: string) => {
    warnings.push(message);
  };
  try {
    withEnv({ AGY_MCP_DEFAULT_BACKGROUND: "ture" }, () => {
      assert.equal(defaultAskBackground(), false);
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /AGY_MCP_DEFAULT_BACKGROUND/);
    assert.match(warnings[0], /ture/);
  } finally {
    Logger.warn = original;
  }
});
