import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  archiveSkill,
  buildReport,
  findDuplicates,
  findStale,
  recordUsage,
  restoreSkill,
  skillNameFromToolInput,
  skillSimilarity,
  type SkillLike,
} from "../src/core.ts"

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 31)

function skill(partial: Partial<SkillLike> & { id: string }): SkillLike {
  return {
    name: partial.id,
    description: "",
    path: `/nonexistent/${partial.id}/SKILL.md`,
    content: "",
    ...partial,
  }
}

test("similarity: near-duplicates score high, unrelated skills score low", () => {
  const a = skill({
    id: "deploy-app",
    description: "Deploy the app to production with the release script",
    content: "Run the release script, check health endpoint, rollback on failure.",
  })
  const b = skill({
    id: "deploy-application",
    description: "Deploy the application to production using the release script",
    content: "Run the release script, verify the health endpoint, rollback on failure.",
  })
  const c = skill({
    id: "write-poem",
    description: "Write a haiku about the seasons",
    content: "Count syllables five seven five, pick a seasonal image.",
  })
  assert.ok(skillSimilarity(a, b) >= 0.5, `dup similarity ${skillSimilarity(a, b)}`)
  assert.ok(skillSimilarity(a, c) < 0.3, `unrelated similarity ${skillSimilarity(a, c)}`)
  const pairs = findDuplicates([a, b, c], 0.5)
  assert.equal(pairs.length, 1)
  assert.deepEqual([pairs[0].a, pairs[0].b], ["deploy-app", "deploy-application"])
})

test("stale: usage record decides, fresh skills are not flagged", async () => {
  const old = skill({ id: "old" })
  const fresh = skill({ id: "fresh" })
  const usage = {
    old: { lastUsedAt: NOW - 45 * DAY, count: 3 },
    fresh: { lastUsedAt: NOW - 2 * DAY, count: 1 },
  }
  const stale = await findStale([old, fresh], usage, 30, NOW)
  assert.equal(stale.length, 1)
  assert.equal(stale[0].id, "old")
  assert.equal(stale[0].ageDays, 45)
  assert.equal(stale[0].basis, "usage")
})

test("stale: no usage record falls back to file modification time", async () => {
  const root = await mkdtemp(join(tmpdir(), "curator-"))
  const dir = join(root, "skills", "forgotten")
  await mkdir(dir, { recursive: true })
  const path = join(dir, "SKILL.md")
  await writeFile(path, "# forgotten\n")
  const old = new Date(NOW - 90 * DAY)
  await utimes(path, old, old)
  const stale = await findStale([skill({ id: "forgotten", path })], {}, 30, NOW)
  assert.equal(stale.length, 1)
  assert.equal(stale[0].basis, "modified")
  assert.equal(stale[0].lastUsedAt, null)
})

test("usage tracking: recordUsage increments and stamps", () => {
  let usage = recordUsage({}, "deploy-app", NOW)
  usage = recordUsage(usage, "deploy-app", NOW + DAY)
  assert.deepEqual(usage["deploy-app"], { lastUsedAt: NOW + DAY, count: 2 })
})

test("tool input: only skill tool calls yield a name", () => {
  assert.equal(skillNameFromToolInput("skill", { name: "deploy-app" }), "deploy-app")
  assert.equal(skillNameFromToolInput("skill", { id: "x" }), "x")
  assert.equal(skillNameFromToolInput("read", { name: "deploy-app" }), null)
  assert.equal(skillNameFromToolInput("skill", null), null)
  assert.equal(skillNameFromToolInput("skill", {}), null)
})

test("archive and restore round-trip, nothing deleted", async () => {
  const root = await mkdtemp(join(tmpdir(), "curator-"))
  const dir = join(root, "skills", "old-skill")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "SKILL.md"), "# old\nbody\n")
  await writeFile(join(dir, "notes.txt"), "keep me\n")

  const destination = await archiveSkill(join(dir, "SKILL.md"))
  assert.equal(destination, join(root, "skills", ".archive", "old-skill"))
  assert.equal(existsSync(dir), false)
  assert.equal(await readFile(join(destination, "notes.txt"), "utf8"), "keep me\n")

  const restored = await restoreSkill(destination)
  assert.equal(restored, dir)
  assert.equal(await readFile(join(dir, "SKILL.md"), "utf8"), "# old\nbody\n")
})

test("archive refuses non-skill paths and double archive", async () => {
  await assert.rejects(() => archiveSkill("/tmp/whatever/README.md"), /non-skill/)
  const root = await mkdtemp(join(tmpdir(), "curator-"))
  const dir = join(root, "skills", ".archive", "gone")
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "SKILL.md"), "# gone\n")
  await assert.rejects(() => archiveSkill(join(dir, "SKILL.md")), /already archived/)
})

test("integration: report over a fake skills folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "curator-"))
  const make = async (name: string, description: string, body: string, ageDays: number) => {
    const dir = join(root, "skills", name)
    await mkdir(dir, { recursive: true })
    const path = join(dir, "SKILL.md")
    await writeFile(path, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`)
    const when = new Date(NOW - ageDays * DAY)
    await utimes(path, when, when)
    return skill({ id: name, name, description, path, content: body })
  }
  const skills = [
    await make("deploy-app", "Deploy the app to production", "Run release script and check health.", 1),
    await make("deploy-application", "Deploy the application to production", "Run the release script, check health.", 1),
    await make("ancient", "Forgotten workflow", "Nobody runs this.", 120),
  ]
  const report = await buildReport(skills, {}, { staleDays: 30, similarityThreshold: 0.5 }, NOW)
  assert.equal(report.totalSkills, 3)
  assert.equal(report.duplicates.length, 1)
  assert.deepEqual(report.stale.map((s) => s.id), ["ancient"])
})
