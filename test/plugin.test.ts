import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "../src/index.ts"

// Minimal fake of the server plugin context: only the surface the plugin
// touches. This verifies wiring (hook, command, form approval, archive)
// without a running OpenCode server.
test("plugin wiring: tracking, report, approved archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "curator-plugin-"))
  const make = async (name: string, ageDays: number) => {
    const dir = join(root, "skills", name)
    await mkdir(dir, { recursive: true })
    const path = join(dir, "SKILL.md")
    await writeFile(path, `# ${name}\n`)
    const when = new Date(Date.now() - ageDays * 86_400_000)
    await utimes(path, when, when)
    return { id: name, name, description: `${name} workflow`, path, content: `# ${name}` }
  }
  const skills = [await make("active", 1), await make("ancient", 90)]

  const storage = new Map<string, unknown>()
  let toolHook: ((event: unknown) => Promise<void>) | undefined
  let command: { execute: (input: unknown) => Promise<void> } | undefined
  const synthetic: string[] = []
  let formAnswer: Record<string, unknown> = { archive: ["ancient"] }

  const ctx = {
    options: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
    },
    tool: {
      hook: async (_name: string, callback: typeof toolHook) => {
        toolHook = callback
        return { dispose: async () => {} }
      },
    },
    skill: {
      list: async () => ({ data: skills }),
      reload: async () => {},
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => {
        callback({ add: (definition: typeof command) => (command = definition) })
        return { dispose: async () => {} }
      },
    },
    session: {
      synthetic: async ({ text }: { text: string }) => void synthetic.push(text),
      form: {
        create: async () => ({ id: "form-1" }),
        get: async () => ({ state: { status: "answered", answer: formAnswer } }),
      },
    },
  }

  const cleanup = await (plugin as { setup: (c: unknown) => Promise<unknown> }).setup(ctx)
  assert.ok(toolHook && command, "hook and command registered")

  // Skill invocation is tracked.
  await toolHook!({ status: "completed", tool: "skill", input: { name: "active" } })
  await toolHook!({ status: "completed", tool: "read", input: { name: "ancient" } })
  const usage = storage.get("usage") as Record<string, { count: number }>
  assert.equal(usage["active"].count, 1)
  assert.equal(usage["ancient"], undefined)

  // Report-only run archives nothing.
  await command!.execute({ sessionID: "s1", prompt: { text: "" }, delivery: "queue" })
  assert.match(synthetic.at(-1)!, /ancient \(90d/)
  assert.equal(existsSync(join(root, "skills", "ancient")), true)

  // Archive run moves only the approved skill into .archive/.
  await command!.execute({ sessionID: "s1", prompt: { text: "archive" }, delivery: "queue" })
  assert.equal(existsSync(join(root, "skills", "ancient")), false)
  assert.equal(existsSync(join(root, "skills", ".archive", "ancient", "SKILL.md")), true)
  assert.equal(existsSync(join(root, "skills", "active")), true)
  assert.match(synthetic.at(-1)!, /Archived:/)

  if (typeof cleanup === "function") cleanup()
})
