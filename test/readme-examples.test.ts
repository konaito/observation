import { expect, test } from "bun:test"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const script = join(root, ".claude/skills/verify-observation/scripts/readme-check.ts")

// executions-local.sh だけが流していた検査を、CI でも流す。#101 では README の設定の例が検査を通らないまま CI を抜けた
test("README の英日の JSON の例は、設定、Hook の定義、HOOK_SECRETS の検査を通る", () => {
  const run = Bun.spawnSync([process.execPath, script, root], { cwd: root })
  const output = `${run.stdout.toString()}${run.stderr.toString()}`
  expect({ exitCode: run.exitCode, output }).toEqual({ exitCode: 0, output: expect.stringContaining("PASS") })
  expect(output).toMatch(/^README\.md: [1-9]\d* 個/m)
  expect(output).toMatch(/^README\.ja\.md: [1-9]\d* 個/m)
}, 30_000)
