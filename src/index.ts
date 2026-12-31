// opencode-skill-curator: reports duplicate and stale skills and archives
// them only after the user approves in a form. Nothing is ever deleted;
// archiving moves a skill folder into a hidden `.archive/` sibling, which
// skill discovery skips, and moving it back restores the skill.
//
// API surface used (server plugin API, @opencode/plugin):
// - ctx.skill.list()               skill inventory (id, name, description, path, content)
// - ctx.tool.hook("execute.after") observe `skill` tool calls for usage tracking
// - ctx.storage                    durable last-used timestamps
// - ctx.command.transform          `/skill-curator` manual trigger
// - ctx.session.form               approval before any archive move
// - ctx.session.synthetic          report delivery into the session

import { Plugin } from "@opencode/plugin"
import {
  archiveSkill,
  buildReport,
  formatReport,
  recordUsage,
  skillNameFromToolInput,
  type CuratorReport,
  type SkillLike,
  type UsageMap,
} from "./core.ts"

interface Options {
  /** Days without invocation before a skill is reported stale. Default 30. */
  staleDays: number
  /** Similarity in [0,1] at or above which a pair is reported. Default 0.5. */
  similarityThreshold: number
  /** Periodic report interval in hours. 0 (default) disables the timer. */
  intervalHours: number
  /** Hidden archive folder name. Default ".archive". */
  archiveDirName: string
}

const USAGE_KEY = "usage"
const LAST_REPORT_KEY = "lastReport"

function readOptions(raw: Record<string, unknown>): Options {
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    staleDays: num(raw.staleDays, 30),
    similarityThreshold: Math.min(1, num(raw.similarityThreshold, 0.5)),
    intervalHours: num(raw.intervalHours, 0),
    archiveDirName:
      typeof raw.archiveDirName === "string" && raw.archiveDirName.startsWith(".")
        ? raw.archiveDirName
        : ".archive",
  }
}

export default Plugin.define({
  id: "skill-curator",

  async setup(ctx) {
    const options = readOptions(ctx.options as Record<string, unknown>)

    const loadUsage = async (): Promise<UsageMap> =>
      ((await ctx.storage.get(USAGE_KEY)) as UsageMap | undefined) ?? {}

    // 1. Track skill invocations.
    await ctx.tool.hook("execute.after", async (event) => {
      if (event.status !== "completed") return
      const name = skillNameFromToolInput(event.tool, event.input)
      if (!name) return
      const usage = await loadUsage()
      await ctx.storage.set(USAGE_KEY, recordUsage(usage, name, Date.now()) as never)
    })

    const scan = async (): Promise<{ report: CuratorReport; skills: SkillLike[] }> => {
      const { data } = await ctx.skill.list()
      const skills: SkillLike[] = data.map((skill) => ({
        id: String(skill.id),
        name: String(skill.name),
        description: skill.description,
        path: String(skill.path),
        content: skill.content,
      }))
      const report = await buildReport(skills, await loadUsage(), options, Date.now())
      await ctx.storage.set(LAST_REPORT_KEY, report as never)
      return { report, skills }
    }

    // Ask the user which stale skills to archive; move only approved ones.
    const approveAndArchive = async (
      sessionID: string,
      report: CuratorReport,
      skills: SkillLike[],
    ): Promise<string> => {
      if (report.stale.length === 0) return "No stale skills to archive."
      const byId = new Map(skills.map((skill) => [skill.id, skill]))
      const form = await ctx.session.form.create({
        sessionID,
        title: "Archive stale skills?",
        fields: [
          {
            key: "archive",
            type: "multiselect",
            title: "Skills to move into .archive/ (restorable, nothing is deleted)",
            options: report.stale.map((skill) => ({
              value: skill.id,
              label: `${skill.name} (${skill.ageDays}d unused)`,
            })),
            default: [],
          },
        ],
      })
      const answer = await waitForForm(ctx, sessionID, form.id)
      const selected = Array.isArray(answer?.archive) ? (answer.archive as string[]) : []
      if (selected.length === 0) return "Nothing archived."
      const done: string[] = []
      const failed: string[] = []
      for (const id of selected) {
        const skill = byId.get(id)
        if (!skill) continue
        try {
          const destination = await archiveSkill(skill.path, options.archiveDirName)
          done.push(`${skill.name} -> ${destination}`)
        } catch (error) {
          failed.push(`${skill.name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (done.length > 0) await ctx.skill.reload()
      return [
        ...(done.length ? ["Archived:", ...done.map((line) => `- ${line}`)] : []),
        ...(failed.length ? ["Failed:", ...failed.map((line) => `- ${line}`)] : []),
      ].join("\n")
    }

    // 2. Manual trigger: /skill-curator [archive]
    await ctx.command.transform((editor) => {
      editor.add({
        name: "skill-curator",
        description: "Report duplicate and stale skills; add 'archive' to approve archiving stale ones",
        execute: async ({ sessionID, prompt }) => {
          const { report, skills } = await scan()
          let text = formatReport(report)
          if (/\barchive\b/i.test(prompt.text ?? "")) {
            text += `\n\n${await approveAndArchive(sessionID, report, skills)}`
          } else if (report.stale.length > 0) {
            text += "\n\nRun `/skill-curator archive` to choose which stale skills to archive."
          }
          await ctx.session.synthetic({ sessionID, text })
        },
      })
    })

    // 3. Optional periodic scan. Report-only: it never archives on its own,
    // it just refreshes the stored report for the next manual run.
    let timer: ReturnType<typeof setInterval> | undefined
    if (options.intervalHours > 0) {
      timer = setInterval(
        () => void scan().catch((error) => console.error("skill-curator scan failed", error)),
        options.intervalHours * 3_600_000,
      )
      timer.unref?.()
    }

    return () => {
      if (timer) clearInterval(timer)
    }
  },
})

async function waitForForm(
  ctx: Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0],
  sessionID: string,
  formID: string,
  timeoutMs = 10 * 60_000,
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const detail = await ctx.session.form.get({ sessionID, formID: formID as never })
    const state = (detail as { state?: { status?: string; answer?: Record<string, unknown> } }).state
    if (state?.status === "answered") return state.answer ?? {}
    if (state?.status === "cancelled") return null
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  return null
}
