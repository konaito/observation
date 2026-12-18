// /hooks/new: 見本とJSONで Hook を作る。「確かめる」は保存せず、「作る」は止めた状態で作る（docs/design/phase-6-dashboard.md の8.1から8.3）
import type { Context } from "hono"
import type { FC } from "hono/jsx"
import { defineHandler } from "void"
import type { TryResult } from "../../../src/core/hooks/try"
import type { HookDefinition } from "../../../src/core/hooks/types"
import { addHook, checkDefinition, type Problem, type Reply } from "../../../src/server/hook-api"
import { screenOf, type Screen } from "../../../src/server/screen/context"
import { readForm } from "../../../src/server/screen/form"
import { CheckPanel, definitionText, DefinitionField, readChoices, readTyped, together, typedProblems, type Checked, type Choices } from "../../../src/server/screen/hooks"
import { pathTo } from "../../../src/server/screen/nav"
import { renderScreen, seeOther } from "../../../src/server/screen/page"
import { Notice, Problems, Title, visibleText } from "../../../src/server/screen/parts"
import { readDefinition } from "../../../src/server/screen/reading"
import { SAMPLES, samplesFor, type Sample } from "../../../src/server/screen/samples"

const COPY = "copy:"
const NO_EVENT_TYPE = "example.thing.happened"

type Picked = { sample: string; type: string; target: string; eventId: number | null }
type Typed = { text: string; problems: Problem[]; checked: Checked | null; error: string | null }
type Status = 200 | 400 | 404 | 409 | 413

const positive = (text: string | undefined) => (text !== undefined && /^[1-9]\d{0,15}$/.test(text) ? Number(text) : null)

function picked(c: Context, screen: Screen, choices: Choices | null): Picked {
  const targets = Object.keys(screen.deps.targets)
  const target = c.req.query("target") ?? ""
  return {
    sample: c.req.query("sample") ?? SAMPLES[0].name,
    type: c.req.query("type") || choices?.event?.type || choices?.types[0]?.type || NO_EVENT_TYPE,
    target: targets.includes(target) ? target : (targets[0] ?? ""),
    eventId: positive(c.req.query("event")),
  }
}

const samplesOf = (screen: Screen): Sample[] => samplesFor(screen.deps.judge != null)

function filled(c: Context, screen: Screen, pick: Picked, choices: Choices): HookDefinition {
  if (pick.sample.startsWith(COPY) && choices.copied) return { ...choices.copied, name: `${choices.copied.name}の写し` }
  const sample = samplesOf(screen).find(({ name }) => name === pick.sample) ?? SAMPLES[0]
  const made = sample.make({ event: pick.type, target: pick.target, origin: new URL(c.req.url).origin, notify: screen.deps.notify != null })
  const resourceId = choices.event?.resourceId ?? null
  return sample.choosesEvent && resourceId !== null ? { ...made, conditions: [{ path: "event.resourceId", op: "eq", value: resourceId }, ...made.conditions] } : made
}

const SampleForm: FC<{ pick: Picked; choices: Choices; samples: Sample[]; targets: Screen["deps"]["targets"] }> = ({ pick, choices, samples, targets }) => (
  <form method="get" class="inline-form" data-testid="sample-form">
    <div>
      <label class="field" for="sample">
        見本
      </label>
      <select id="sample" name="sample">
        {samples.map(({ name, label }) => (
          <option value={name} selected={pick.sample === name}>
            {label}
          </option>
        ))}
        {choices.copies.map(({ id, name }) => (
          <option value={`${COPY}${id}`} selected={pick.sample === `${COPY}${id}`}>
            写し: {visibleText(name)}
          </option>
        ))}
      </select>
    </div>
    <div>
      <label class="field" for="type">
        きっかけ（直近1,000件のEvent）
      </label>
      <select id="type" name="type">
        {choices.types.length === 0 && <option value={NO_EVENT_TYPE}>まだEventが無い</option>}
        {choices.types.map(({ type, n }) => (
          <option value={visibleText(type)} selected={pick.type === type}>
            {visibleText(type)}（{n}件）
          </option>
        ))}
      </select>
    </div>
    <div>
      <label class="field" for="target">
        宛先
      </label>
      <select id="target" name="target">
        {Object.entries(targets).map(([name, { approval }]) => (
          <option value={name} selected={pick.target === name}>
            {name}
            {approval === true ? "（承認が要る）" : ""}
          </option>
        ))}
      </select>
    </div>
    {pick.eventId !== null && <input type="hidden" name="event" value={String(pick.eventId)} />}
    <button class="button" type="submit">
      見本を入れる
    </button>
  </form>
)

async function page(c: Context, screen: Screen, choices: Choices, typed: Typed, status: Status) {
  const pick = picked(c, screen, choices)
  const noTargets = Object.keys(screen.deps.targets).length === 0
  return renderScreen(
    c,
    { title: "Hookを作る", screen: "hooks", status },
    <>
      <div class="lead">
        <h2>Hookを作る</h2>
        <a href="/hooks">一覧へ戻る</a>
      </div>
      {noTargets && (
        <div data-testid="no-targets">
          <Notice tone="bad">
            宛先が設定に1つも無いので、作れない。observation.config.jsonのtargetsに宛先を書き、デプロイし直す。例: <code>{'"targets": { "notify": { "origin": "https://notify.example.com" } }'}</code>
          </Notice>
        </div>
      )}
      {pick.eventId !== null && choices.event === null && <Notice tone="bad">id が {pick.eventId} のEventは無い。保持期間で消えたかもしれない</Notice>}
      <SampleForm pick={pick} choices={choices} samples={samplesOf(screen)} targets={screen.deps.targets} />
      <div class="two">
        <form method="post" data-testid="definition-form">
          {typed.error !== null && (
            <Notice tone="bad">
              <Title text={typed.error} />
            </Notice>
          )}
          <Problems problems={typed.problems} />
          <DefinitionField text={typed.text} />
          <div class="actions">
            <button class="button" type="submit" name="do" value="check" data-testid="check">
              確かめる
            </button>
            <button class="button" type="submit" name="do" value="create" data-variant="primary" data-testid="create">
              作る
            </button>
          </div>
          <p class="note">作ったHookは止まっている。1件の画面で試してから有効にする</p>
        </form>
        <div data-testid="check-panel">
          {typed.checked === null ? <p class="note">「確かめる」を押すと、読み下しと、直近のEventに当てた結果がここに出る。保存せず、送らない</p> : <CheckPanel checked={typed.checked} />}
        </div>
      </div>
    </>,
  )
}

const checkedOf = (reply: Reply, screen: Screen): Checked => {
  const definition = reply.body.definition as HookDefinition
  return { definition, lines: readDefinition(definition, screen.deps.targets, screen.deps.notify), results: reply.body.results as TryResult[] }
}

const problemsOf = (reply: Reply) => typedProblems((reply.body.details as Problem[] | undefined) ?? [])

export const GET = defineHandler(async (c) => {
  const screen = screenOf(c)
  const sample = c.req.query("sample") ?? ""
  const choices = await readChoices(screen.exec, { copy: sample.startsWith(COPY) ? sample.slice(COPY.length) : null, eventId: positive(c.req.query("event")) })
  const text = definitionText(filled(c, screen, picked(c, screen, choices), choices))
  return page(c, screen, choices, { text, problems: [], checked: null, error: null }, 200)
})

export const POST = defineHandler(async (c) => {
  const screen = screenOf(c)
  const x = together(screen.exec)
  const choicesOf = () => readChoices(x, { copy: null, eventId: null })
  const read = await readForm(c)
  if (!read.ok) return page(c, screen, await choicesOf(), { text: "", problems: [], checked: null, error: read.status === 413 ? "送った定義が大きすぎる" : "フォームの形が違う" }, read.status)
  const { form } = read
  const text = form.get("definition") ?? ""
  const action = form.get("do")
  if (action !== "check" && action !== "create") return page(c, screen, await choicesOf(), { text, problems: [], checked: null, error: "知らない操作" }, 400)
  const typed = readTyped(text)
  if (!typed.ok) return page(c, screen, await choicesOf(), { text, problems: [typed.problem], checked: null, error: null }, 400)
  if (action === "check") {
    const [choices, reply] = await Promise.all([choicesOf(), checkDefinition(x, screen.deps, { definition: typed.value })])
    if (reply.status !== 200) return page(c, screen, choices, { text, problems: problemsOf(reply), checked: null, error: null }, 400)
    return page(c, screen, choices, { text, problems: [], checked: checkedOf(reply, screen), error: null }, 200)
  }
  const reply = await addHook(screen.exec, screen.deps, screen.caller, { definition: typed.value })
  if (reply.status === 201) return seeOther(c, pathTo.hook((reply.body.hook as { id: string }).id))
  const status = reply.status === 404 || reply.status === 409 ? reply.status : 400
  return page(c, screen, await choicesOf(), { text, problems: problemsOf(reply), checked: null, error: typeof reply.body.error === "string" && reply.status !== 400 ? reply.body.error : null }, status)
})
