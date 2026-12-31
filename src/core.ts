// Pure curator logic, kept free of the OpenCode plugin API so it can be
// unit-tested with plain Node. The plugin entrypoint (index.ts) wires this
// to ctx.skill / ctx.tool.hook / ctx.storage / ctx.session.form.

import { existsSync } from "node:fs"
import { mkdir, rename, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

export interface SkillLike {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

export interface UsageRecord {
  lastUsedAt: number
  count: number
}

export type UsageMap = Record<string, UsageRecord>

export interface DuplicatePair {
  a: string
  b: string
  similarity: number
}

export interface StaleSkill {
  id: string
  name: string
  lastUsedAt: number | null
  ageDays: number
  basis: "usage" | "modified"
}

export interface CuratorReport {
  generatedAt: number
  totalSkills: number
  duplicates: DuplicatePair[]
  stale: StaleSkill[]
}

const DAY_MS = 86_400_000

/** Lowercase word tokens, splitting camelCase and non-alphanumerics. */
export function tokenize(text: string): Set<string> {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  const tokens = spaced.toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) ?? []
  return new Set(tokens.filter((t) => t.length > 1))
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection++
  return intersection / (a.size + b.size - intersection)
}

/**
 * Similarity between two skills in [0, 1]. Name and description weigh more
 * than body text, because bodies share boilerplate (headings, examples).
 */
export function skillSimilarity(a: SkillLike, b: SkillLike): number {
  const headA = tokenize(`${a.name} ${a.description ?? ""}`)
  const headB = tokenize(`${b.name} ${b.description ?? ""}`)
  const bodyA = tokenize(a.content)
  const bodyB = tokenize(b.content)
  const head = jaccard(headA, headB)
  const body = jaccard(bodyA, bodyB)
  const nameBonus = a.name.toLowerCase() === b.name.toLowerCase() ? 0.2 : 0
  return Math.min(1, 0.6 * head + 0.4 * body + nameBonus)
}

export function findDuplicates(skills: SkillLike[], threshold: number): DuplicatePair[] {
  const pairs: DuplicatePair[] = []
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const similarity = skillSimilarity(skills[i], skills[j])
      if (similarity >= threshold) {
        pairs.push({ a: skills[i].id, b: skills[j].id, similarity: round3(similarity) })
      }
    }
  }
  return pairs.sort((x, y) => y.similarity - x.similarity)
}

/**
 * A skill is stale when it has not been invoked for `staleDays`. Skills with
 * no usage record fall back to the SKILL.md modification time, and get the
 * same grace period, so a freshly written skill is never flagged at once.
 */
export async function findStale(
  skills: SkillLike[],
  usage: UsageMap,
  staleDays: number,
  now: number,
): Promise<StaleSkill[]> {
  const stale: StaleSkill[] = []
  for (const skill of skills) {
    const record = usage[skill.id] ?? usage[skill.name]
    let lastUsedAt: number | null = record?.lastUsedAt ?? null
    let basis: StaleSkill["basis"] = "usage"
    if (lastUsedAt === null) {
      basis = "modified"
      try {
        lastUsedAt = (await stat(skill.path)).mtimeMs
      } catch {
        continue // path not on disk (embedded/remote skill); cannot judge
      }
    }
    const ageDays = (now - lastUsedAt) / DAY_MS
    if (ageDays >= staleDays) {
      stale.push({
        id: skill.id,
        name: skill.name,
        lastUsedAt: basis === "usage" ? lastUsedAt : null,
        ageDays: Math.floor(ageDays),
        basis,
      })
    }
  }
  return stale.sort((x, y) => y.ageDays - x.ageDays)
}

export async function buildReport(
  skills: SkillLike[],
  usage: UsageMap,
  options: { staleDays: number; similarityThreshold: number },
  now: number,
): Promise<CuratorReport> {
  return {
    generatedAt: now,
    totalSkills: skills.length,
    duplicates: findDuplicates(skills, options.similarityThreshold),
    stale: await findStale(skills, usage, options.staleDays, now),
  }
}

export function recordUsage(usage: UsageMap, skillKey: string, now: number): UsageMap {
  const prev = usage[skillKey]
  return {
    ...usage,
    [skillKey]: { lastUsedAt: now, count: (prev?.count ?? 0) + 1 },
  }
}

/** Extract the invoked skill name from a `skill` tool call input, if present. */
export function skillNameFromToolInput(tool: string, input: unknown): string | null {
  if (tool !== "skill" || typeof input !== "object" || input === null) return null
  const record = input as Record<string, unknown>
  for (const key of ["name", "id", "skill"]) {
    const value = record[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return null
}

/**
 * Archive a skill by moving its folder into a hidden `.archive/` sibling.
 * Hidden folders are skipped by skill discovery, so an archived skill stops
 * being offered, and moving it back restores it. Nothing is ever deleted.
 * Returns the archive destination path.
 */
export async function archiveSkill(skillPath: string, archiveDirName = ".archive"): Promise<string> {
  const skillDir = dirname(skillPath)
  if (basename(skillPath) !== "SKILL.md") {
    throw new Error(`refusing to archive non-skill path: ${skillPath}`)
  }
  if (basename(skillDir) === archiveDirName || dirname(skillDir).endsWith(archiveDirName)) {
    throw new Error(`skill is already archived: ${skillPath}`)
  }
  if (!existsSync(skillDir)) throw new Error(`skill folder not found: ${skillDir}`)
  const archiveRoot = join(dirname(skillDir), archiveDirName)
  await mkdir(archiveRoot, { recursive: true })
  let destination = join(archiveRoot, basename(skillDir))
  if (existsSync(destination)) {
    destination = join(archiveRoot, `${basename(skillDir)}-${Date.now()}`)
  }
  await rename(skillDir, destination)
  return destination
}

/** Move an archived skill folder back next to `.archive/`. Returns the restored path. */
export async function restoreSkill(archivedDir: string, archiveDirName = ".archive"): Promise<string> {
  if (basename(dirname(archivedDir)) !== archiveDirName) {
    throw new Error(`not an archived skill folder: ${archivedDir}`)
  }
  if (!existsSync(archivedDir)) throw new Error(`archived folder not found: ${archivedDir}`)
  const destination = join(dirname(dirname(archivedDir)), basename(archivedDir))
  if (existsSync(destination)) {
    throw new Error(`cannot restore, destination already exists: ${destination}`)
  }
  await rename(archivedDir, destination)
  return destination
}

export function formatReport(report: CuratorReport): string {
  const lines: string[] = [
    `Skill curator report (${new Date(report.generatedAt).toISOString()})`,
    `Skills scanned: ${report.totalSkills}`,
    "",
  ]
  if (report.duplicates.length === 0) {
    lines.push("Likely duplicates: none")
  } else {
    lines.push("Likely duplicates (similarity):")
    for (const pair of report.duplicates) {
      lines.push(`- ${pair.a} <-> ${pair.b} (${pair.similarity.toFixed(2)})`)
    }
  }
  lines.push("")
  if (report.stale.length === 0) {
    lines.push("Stale skills: none")
  } else {
    lines.push("Stale skills (not used recently):")
    for (const skill of report.stale) {
      const basis = skill.basis === "usage" ? "last invoked" : "file modified, never invoked since tracking began"
      lines.push(`- ${skill.name} (${skill.ageDays}d, ${basis})`)
    }
  }
  return lines.join("\n")
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}
