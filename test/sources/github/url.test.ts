import { describe, expect, test } from "bun:test"
import { parseAllowed } from "../../../src/server/github"
import { repoNames } from "../../../src/server/repos"
import { githubIdFromUrl } from "../../../src/sources/github/url"
import { toObservation } from "../../../src/sources/github/map"
import { linkRules } from "../../../src/server/links"
import opened from "../../fixtures/issues-opened.json"

const REPO_ALIASES = "example/old-name=example/new-name,acme/moved=example/arrived"
const rules = { names: repoNames(REPO_ALIASES), allowed: parseAllowed("Example, partner") }
const idOf = (url: string) => githubIdFromUrl(url, rules)

describe("githubIdFromUrl", () => {
  test("issue と PR の URL は、webhook から書く Resource と同じ id になる", () => {
    const { resources } = toObservation("d", "issues", opened, linkRules({ REPO_ALIASES }), 0)
    const url = opened.issue.html_url
    expect(url).toStartWith("https://github.com/")
    expect(githubIdFromUrl(url, { names: repoNames(undefined), allowed: parseAllowed(opened.repository.owner.login) })).toBe(`github:${resources[0].externalId}`)
    expect(idOf("https://github.com/example/app/issues/12")).toBe("github:example/app#12")
    expect(idOf("https://github.com/example/app/pull/7")).toBe("github:example/app#7")
    expect(idOf("https://github.com/partner/a.b_c-d/pull/7")).toBe("github:partner/a.b_c-d#7")
  })

  test("コメントへのリンク、問い合わせ、PR の下のページは、同じ issue か PR を指す", () => {
    for (const rest of ["#issuecomment-1", "?notification_referrer_id=1", "/", "/files", "/commits/0123abc", "/files#diff-1", "#discussion_r1"]) expect(idOf(`https://github.com/example/app/pull/7${rest}`)).toBe("github:example/app#7")
    expect(idOf("HTTPS://GitHub.com/example/app/issues/12")).toBe("github:example/app#12")
  })

  test("改名した repo は、新旧どちらの名前でも D1 にある名前にそろえる", () => {
    for (const name of ["example/old-name", "example/new-name", "Example/New-Name"]) expect(idOf(`https://github.com/${name}/issues/3`)).toBe("github:example/old-name#3")
  })

  test("owner をまたぐ改名では、いまの名前の owner が許されていれば、前の名前の URL も指す", () => {
    expect(idOf("https://github.com/example/arrived/issues/3")).toBe("github:acme/moved#3")
    expect(idOf("https://github.com/acme/moved/issues/3")).toBe("github:acme/moved#3")
    expect(githubIdFromUrl("https://github.com/example/arrived/issues/3", { ...rules, allowed: parseAllowed("acme") })).toBeNull()
  })

  test("許していない owner は指さない。owner の大文字と小文字は問わない", () => {
    for (const owner of ["acme", "examples", "exampl", "example-x"]) expect(idOf(`https://github.com/${owner}/app/issues/1`)).toBeNull()
    expect(idOf("https://github.com/EXAMPLE/app/issues/1")).toBe("github:EXAMPLE/app#1")
    expect(githubIdFromUrl("https://github.com/example/app/issues/1", { ...rules, allowed: parseAllowed(undefined) })).toBeNull()
  })

  test.each([
    "https://github.com/example/app",
    "https://github.com/example/app/issues",
    "https://github.com/example/app/issues/",
    "https://github.com/example/app/issues/new",
    "https://github.com/example/app/pulls/1",
    "https://github.com/example/app/discussions/1",
    "https://github.com/example/app/commit/1",
    "https://github.com/example/app/actions/runs/1",
    "https://github.com/example/app/issues/1a",
    "https://github.com/example/app/issues/0",
    "https://github.com/example/app/issues/01",
    "https://github.com/example/app/issues/-1",
    "https://github.com/example/app/issues/12345678901",
    "https://github.com/orgs/example/issues/1",
    "https://github.com/example/issues/1",
    "https://github.com/example//issues/1",
    "https://github.com/example%2Fapp/issues/1",
    "https://github.com/example/app%2Fissues/1",
    "http://github.com/example/app/issues/1",
    "https://github.com:8443/example/app/issues/1",
    "https://gist.github.com/example/app/issues/1",
    "https://api.github.com/repos/example/app/issues/1",
    "https://github.com.example.com/example/app/issues/1",
    "https://github.com@example.com/example/app/issues/1",
    "https://example.com/https://github.com/example/app/issues/1",
    "//github.com/example/app/issues/1",
    "example/app#1",
    "",
  ])("issue と PR のほかは指さない: %s", (url) => {
    expect(idOf(url)).toBeNull()
  })
})
