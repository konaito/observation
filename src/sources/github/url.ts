import { resourceId } from "../../core/ids"
import { itemKey } from "../../server/github"
import type { RepoNames } from "../../server/repos"
import { GITHUB_SOURCE } from "./map"

/** allowed は ALLOWED_ACCOUNTS を parseAllowed で読んだ、小文字の名前の集まり */
export type GithubUrlRules = { names: RepoNames; allowed: ReadonlySet<string> }

const ITEM = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)\/([\w.-]+)\/(?:issues|pull)\/([1-9]\d{0,9})(?:\/.*)?$/

/** issue か PR の URL なら、観測した Resource と同じ id にする。repo の大文字と小文字は、URL に書いてあるまま使う */
export function githubIdFromUrl(url: string, { names, allowed }: GithubUrlRules): string | null {
  const parsed = URL.parse(url)
  const found = parsed?.origin === "https://github.com" ? ITEM.exec(parsed.pathname) : null
  if (!found) return null
  const repo = `${found[1]}/${found[2]}`
  // 受け口が許すかを見るのは、届いた名前（改名した後の名前）の owner。owner をまたぐ改名の前の URL も、同じ repo を指す
  const owner = names.displayRepo(repo).split("/")[0].toLowerCase()
  return allowed.has(owner) ? resourceId(GITHUB_SOURCE, itemKey(names.storageRepo(repo), Number(found[3]))) : null
}
