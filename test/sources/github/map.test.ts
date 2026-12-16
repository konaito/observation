import { describe, expect, test } from "bun:test"
import { linkRules } from "../../../src/server/links"
import { eventType, githubTimeMs, toObservation } from "../../../src/sources/github/map"

const rules = linkRules({ REPO_ALIASES: "example/old-name=example/new-name", BARE_REF_REPOS: "example/repo" })
const RECEIVED = Date.UTC(2026, 11, 2, 0, 0, 0, 123)
const user = { login: "example" }
const installation = { id: 1, account: user }
const repository = (fullName = "example/repo") => ({ full_name: fullName, owner: user })

// JSON で届く payload に undefined の値は無い。キーごと落とす
const json = <T extends Record<string, unknown>>(o: T): T => JSON.parse(JSON.stringify(o))

const issue = (over: Record<string, unknown> = {}) => json({
  number: 1,
  title: "最初の issue",
  state: "open",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T01:00:00Z",
  closed_at: null,
  html_url: "https://github.com/example/repo/issues/1",
  user,
  labels: [],
  assignees: [],
  body: "",
  ...over,
})
const pr = (over: Record<string, unknown> = {}) => json({
  number: 3,
  title: "PR の題",
  state: "open",
  merged: false,
  merged_at: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T02:00:00Z",
  closed_at: null,
  html_url: "https://github.com/example/repo/pull/3",
  user,
  labels: [],
  assignees: [],
  body: "Closes #1",
  head: { ref: "feature" },
  ...over,
})
const onIssue = (action: string | undefined, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  ...(action === undefined ? {} : { action }),
  installation,
  repository: repository(),
  sender: user,
  issue: issue(over),
  ...extra,
})
const onPr = (action: string | undefined, over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  ...(action === undefined ? {} : { action }),
  installation,
  repository: repository(),
  sender: user,
  pull_request: pr(over),
  ...extra,
})
const prAsIssue = (action: string, over: Record<string, unknown> = {}) => ({
  action,
  installation,
  repository: repository(),
  sender: user,
  issue: issue({ number: 3, title: "PR の題", pull_request: { url: "https://api.github.com/repos/example/repo/pulls/3", merged_at: null }, body: "Refs #2", ...over }),
  comment: { body: "コメント" },
})

const typeOf = (event: string, payload: Record<string, any>) => toObservation("d-1", event, payload, rules, RECEIVED).events[0].type

// 設計6.1の表の行の順
describe("6.1 の表の type", () => {
  test("issues の opened は github.issue.created", () => {
    expect(typeOf("issues", onIssue("opened"))).toBe("github.issue.created")
  })

  test("issues のそれ以外は github.issue.<action>", () => {
    for (const action of ["closed", "reopened", "edited", "labeled", "transferred", "deleted"]) {
      expect(typeOf("issues", onIssue(action))).toBe(`github.issue.${action}`)
    }
  })

  test("pull_request の opened は github.pr.created", () => {
    expect(typeOf("pull_request", onPr("opened"))).toBe("github.pr.created")
  })

  test("pull_request の closed で merged は github.pr.merged", () => {
    expect(typeOf("pull_request", onPr("closed", { state: "closed", merged: true, merged_at: "2026-12-01T02:00:00Z" }))).toBe("github.pr.merged")
    expect(typeOf("pull_request", onPr("closed", { state: "closed", merged: undefined, merged_at: "2026-12-01T02:00:00Z" }))).toBe("github.pr.merged")
  })

  test("pull_request の closed でそれ以外は github.pr.closed", () => {
    expect(typeOf("pull_request", onPr("closed", { state: "closed" }))).toBe("github.pr.closed")
  })

  test("pull_request のそれ以外は github.pr.<action>", () => {
    for (const action of ["edited", "synchronize", "reopened", "labeled"]) {
      expect(typeOf("pull_request", onPr(action))).toBe(`github.pr.${action}`)
    }
  })

  test("issue へのコメントは github.issue.comment_<action>", () => {
    for (const action of ["created", "edited", "deleted"]) {
      expect(typeOf("issue_comment", onIssue(action, {}, { comment: { body: "c" } }))).toBe(`github.issue.comment_${action}`)
    }
  })

  test("PR へのコメントは github.pr.comment_<action>", () => {
    for (const action of ["created", "edited", "deleted"]) expect(typeOf("issue_comment", prAsIssue(action))).toBe(`github.pr.comment_${action}`)
  })

  test("pull_request_review は github.pr.review_<action>", () => {
    expect(typeOf("pull_request_review", onPr("submitted", {}, { review: { state: "approved" } }))).toBe("github.pr.review_submitted")
    expect(typeOf("pull_request_review", onPr("dismissed"))).toBe("github.pr.review_dismissed")
  })

  test("pull_request_review_comment は github.pr.review_comment_<action>", () => {
    expect(typeOf("pull_request_review_comment", onPr("created", {}, { comment: { body: "c" } }))).toBe("github.pr.review_comment_created")
  })

  test("表に無い event で issue か PR に結びつくものは github.<kind>.<頭を除いた名前>_<action>", () => {
    expect(typeOf("pull_request_review_thread", onPr("resolved"))).toBe("github.pr.review_thread_resolved")
    expect(typeOf("issue_dependencies", onIssue("blocked_by_added"))).toBe("github.issue.dependencies_blocked_by_added")
    expect(typeOf("sub_issues", onIssue("sub_issue_added"))).toBe("github.issue.sub_issues_sub_issue_added")
    expect(typeOf("sub_issues", onIssue(undefined))).toBe("github.issue.sub_issues")
  })

  test("ping は github.ping", () => {
    expect(typeOf("ping", { zen: "Keep it logically awesome.", hook_id: 1 })).toBe("github.ping")
  })

  test("installation と installation_repositories は github.<event>.<action>", () => {
    expect(typeOf("installation", { action: "created", installation, sender: user })).toBe("github.installation.created")
    expect(typeOf("installation_repositories", { action: "added", installation, sender: user })).toBe("github.installation_repositories.added")
  })

  test("表に無い event で issue か PR に結びつかないものは github.<event>、action があれば .<action>", () => {
    expect(typeOf("star", { action: "created", installation, repository: repository(), sender: user })).toBe("github.star.created")
    expect(typeOf("push", { installation, repository: repository(), sender: user })).toBe("github.push")
    expect(typeOf("milestone", { action: "edited", installation, repository: repository(), sender: user, changes: { title: { from: "v1" } } })).toBe("github.milestone.edited")
  })

  test("issues と pull_request で action が無いときは unknown", () => {
    expect(typeOf("issues", onIssue(undefined))).toBe("github.issue.unknown")
    expect(typeOf("pull_request", onPr(undefined))).toBe("github.pr.unknown")
  })

  test("eventType は既存の events の列だけで決まる", () => {
    expect(eventType("issues", "opened", "issue", "open")).toBe("github.issue.created")
    expect(eventType("pull_request", "closed", "pr", "merged")).toBe("github.pr.merged")
    expect(eventType("issues", "closed", "issue", "merged")).toBe("github.issue.closed")
    expect(eventType("issue_comment", "created", "pr", "open")).toBe("github.pr.comment_created")
    expect(eventType("ping", null, null, null)).toBe("github.ping")
  })
})

describe("toObservation の Event", () => {
  test("issue か PR に結びつく Event は、occurredAt が GitHub の updated_at で、after が題と状態", () => {
    const [e] = toObservation("d-1", "issues", onIssue("closed", { state: "closed", closed_at: "2026-12-01T01:00:00Z" }), rules, RECEIVED).events
    expect(e).toEqual({
      type: "github.issue.closed",
      dedupKey: "d-1",
      resourceExternalId: "example/repo#1",
      actor: "example",
      occurredAt: Date.UTC(2026, 11, 1, 1),
      before: null,
      after: { title: "最初の issue", state: "closed" },
      payload: null,
    })
  })

  test("題を変えた edited だけ before に前の題が入る", () => {
    const [e] = toObservation("d-2", "issues", onIssue("edited", { title: "直した題" }, { changes: { title: { from: "最初の issue" } } }), rules, RECEIVED).events
    expect(e.before).toEqual({ title: "最初の issue" })
    expect(e.after).toEqual({ title: "直した題", state: "open" })
    const [bodyOnly] = toObservation("d-3", "issues", onIssue("edited", {}, { changes: { body: { from: "前の本文" } } }), rules, RECEIVED).events
    expect(bodyOnly.before).toBeNull()
  })

  test("issue か PR に結びつかない Event は、occurredAt が受けた時刻で、resource と before と after が無い", () => {
    const [milestone] = toObservation("d-4", "milestone", { action: "edited", installation, repository: repository(), sender: user, changes: { title: { from: "v1" } } }, rules, RECEIVED).events
    expect(milestone).toMatchObject({ resourceExternalId: null, occurredAt: RECEIVED, before: null, after: null, actor: "example" })
  })

  test("ping は Resource を返さず、actor も無い", () => {
    const o = toObservation("d-5", "ping", { zen: "z", hook_id: 1 }, rules, RECEIVED)
    expect(o.events[0]).toEqual({ type: "github.ping", dedupKey: "d-5", resourceExternalId: null, actor: null, occurredAt: RECEIVED, before: null, after: null, payload: null })
    expect(o.resources).toEqual([])
  })

  test("installation は Resource を返さない", () => {
    const o = toObservation("d-6", "installation", { action: "created", installation, sender: user, repositories: [{ full_name: "example/repo" }] }, rules, RECEIVED)
    expect(o.events[0]).toMatchObject({ type: "github.installation.created", resourceExternalId: null, actor: "example", after: null })
    expect(o.resources).toEqual([])
  })

  test("updated_at の秒未満は切り捨て、時差は UTC に直す", () => {
    const fraction = toObservation("d-7", "issues", onIssue("edited", { updated_at: "2026-12-01T01:00:00.789Z" }), rules, RECEIVED)
    expect(fraction.events[0].occurredAt).toBe(Date.UTC(2026, 11, 1, 1))
    expect(fraction.resources[0].updatedAt).toBe(Date.UTC(2026, 11, 1, 1))
    const offset = toObservation("d-8", "issues", onIssue("edited", { updated_at: "2026-12-01T10:00:00+09:00" }), rules, RECEIVED)
    expect(offset.events[0].occurredAt).toBe(Date.UTC(2026, 11, 1, 1))
  })

  test("updated_at の無い issue へのコメントは、受けた時刻で積み、Resource を返さない", () => {
    const o = toObservation("d-9", "issue_comment", onIssue("created", { updated_at: undefined }, { comment: { body: "c" } }), rules, RECEIVED)
    expect(o.events[0]).toMatchObject({ type: "github.issue.comment_created", resourceExternalId: "example/repo#1", occurredAt: RECEIVED })
    expect(o.resources).toEqual([])
  })
})

describe("toObservation の Resource", () => {
  test("issue は items と同じ値で、data は repo、number、author の順", () => {
    const { resources } = toObservation("d-10", "issues", onIssue("opened"), rules, RECEIVED)
    expect(resources).toEqual([
      {
        type: "issue",
        externalId: "example/repo#1",
        title: "最初の issue",
        url: "https://github.com/example/repo/issues/1",
        state: "open",
        data: { repo: "example/repo", number: 1, author: "example" },
        createdAt: Date.UTC(2026, 11, 1),
        updatedAt: Date.UTC(2026, 11, 1, 1),
      },
    ])
    expect(Object.keys(resources[0].data)).toEqual(["repo", "number", "author"])
    expect("relationSets" in resources[0]).toBe(false)
  })

  test("改名した repo は stored の名前で、関連の相手も stored の名前", () => {
    const payload = {
      action: "opened",
      installation,
      repository: repository("example/new-name"),
      sender: user,
      pull_request: pr({ number: 8, html_url: "https://github.com/example/new-name/pull/8", body: "Closes example/new-name#7" }),
    }
    const o = toObservation("d-11", "pull_request", payload, rules, RECEIVED)
    expect(o.events[0].resourceExternalId).toBe("example/old-name#8")
    expect(o.resources[0]).toMatchObject({ externalId: "example/old-name#8", url: "https://github.com/example/new-name/pull/8", data: { repo: "example/old-name", number: 8, author: "example" } })
    expect(o.resources[0].relationSets).toEqual([{ origin: "github.body", relations: [{ toId: "github:example/old-name#7", type: "closes" }] }])
  })

  test("transferred は移した元を transferred で、移し先を届いた状態で返し、Event は1件", () => {
    const payload = {
      action: "transferred",
      installation,
      repository: repository(),
      sender: user,
      issue: issue({ number: 10, updated_at: "2026-12-01T03:00:00Z" }),
      changes: {
        new_repository: repository("example/moved"),
        new_issue: issue({ number: 5, html_url: "https://github.com/example/moved/issues/5", updated_at: "2026-12-01T03:00:02Z" }),
      },
    }
    const o = toObservation("d-12", "issues", payload, rules, RECEIVED)
    expect(o.events).toHaveLength(1)
    expect(o.events[0]).toMatchObject({ type: "github.issue.transferred", resourceExternalId: "example/repo#10", after: { title: "最初の issue", state: "transferred" } })
    expect(o.resources.map((r) => [r.externalId, r.state, r.updatedAt])).toEqual([
      ["example/repo#10", "transferred", Date.UTC(2026, 11, 1, 3)],
      ["example/moved#5", "open", Date.UTC(2026, 11, 1, 3, 0, 2)],
    ])
    expect(o.resources.every((r) => r.relationSets === undefined)).toBe(true)
  })

  test("PR の本文の参照は、origin github.body の組で、強い方の1行にする", () => {
    const o = toObservation("d-13", "pull_request", onPr("opened", { body: "Refs #1\nCloses #1\nexample/other#9 を見た" }), rules, RECEIVED)
    expect(o.resources[0].relationSets).toEqual([
      {
        origin: "github.body",
        relations: [
          { toId: "github:example/other#9", type: "mention" },
          { toId: "github:example/repo#1", type: "closes" },
        ],
      },
    ])
  })

  test("参照の無い本文と、body が null の PR は、関連を全部外す空の組", () => {
    for (const body of ["参照なし", null]) {
      const o = toObservation("d-14", "pull_request", onPr("edited", { body }), rules, RECEIVED)
      expect(o.resources[0].relationSets).toEqual([{ origin: "github.body", relations: [] }])
    }
  })

  test("本文のキーが無い payload は relationSets を付けない", () => {
    const o = toObservation("d-15", "pull_request", onPr("synchronize", { body: undefined }), rules, RECEIVED)
    expect(o.resources).toHaveLength(1)
    expect("relationSets" in o.resources[0]).toBe(false)
  })

  test("PR へのコメントは issue の形の本文から関連を作る", () => {
    const o = toObservation("d-16", "issue_comment", prAsIssue("created"), rules, RECEIVED)
    expect(o.resources[0]).toMatchObject({ type: "pr", externalId: "example/repo#3" })
    expect(o.resources[0].relationSets).toEqual([{ origin: "github.body", relations: [{ toId: "github:example/repo#2", type: "refs" }] }])
  })

  test("issue へのコメントは関連を付けない", () => {
    const o = toObservation("d-17", "issue_comment", onIssue("created", { body: "Closes #2" }, { comment: { body: "c" } }), rules, RECEIVED)
    expect("relationSets" in o.resources[0]).toBe(false)
  })

  test("merged と deleted の state", () => {
    expect(toObservation("d-18", "pull_request", onPr("closed", { state: "closed", merged: true }), rules, RECEIVED).resources[0].state).toBe("merged")
    expect(toObservation("d-19", "issues", onIssue("deleted"), rules, RECEIVED).resources[0].state).toBe("deleted")
  })

  test("created_at が無ければ createdAt は null", () => {
    expect(toObservation("d-20", "issues", onIssue("edited", { created_at: undefined }), rules, RECEIVED).resources[0].createdAt).toBeNull()
  })
})

describe("githubTimeMs", () => {
  test("SQLite の strftime('%s') と同じく秒に切り捨て、読めなければ null", () => {
    expect(githubTimeMs("2026-12-01T01:00:00Z")).toBe(Date.UTC(2026, 11, 1, 1))
    expect(githubTimeMs("2026-12-01T01:00:00.999Z")).toBe(Date.UTC(2026, 11, 1, 1))
    expect(githubTimeMs("2026-12-01T10:00:00+09:00")).toBe(Date.UTC(2026, 11, 1, 1))
    expect(githubTimeMs("2026-12-01T01:00:00")).toBe(Date.UTC(2026, 11, 1, 1))
    expect(githubTimeMs(null)).toBeNull()
    expect(githubTimeMs("not a time")).toBeNull()
  })
})
