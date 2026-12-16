// 画面の部品。外から来た値の見せ方は docs/design/phase-6-dashboard.md の7章
import type { Child, FC } from "hono/jsx"
import type { PreparedRequest } from "../../core/hooks/types"
import type { Json } from "../../core/types"
import type { Problem } from "../hook-api"

const OUTSIDE_MAX = 600
const TITLE_MAX = 120
const REF_MAX = 40
const ROWS_MAX = 40

// 絵文字をつなぐ U+200D と異体字の U+FE0F は入れない。\r は、HTML の解析が \n に直すので、改行として残す（https://html.spec.whatwg.org/multipage/parsing.html#preprocessing-the-input-stream）
const HIDDEN = /[\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{7f}-\u{9f}\u{ad}\u{61c}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{feff}\u{e0000}-\u{e007f}]/gu

const codeOf = (char: string) => `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`

/** 制御文字、文字の向きを変える文字、見えない文字を [U+202E] の形に替える */
export const visibleText = (text: string): string => text.replace(HIDDEN, codeOf)

const None: FC = () => <span class="absent">無い</span>
const Empty: FC = () => <span class="absent">空</span>

const counted = (n: number) => n.toLocaleString("ja-JP")

const Clipped: FC<{ text: string | null }> = ({ text }) => {
  if (text === null) return <None />
  if (text === "") return <Empty />
  const chars = Array.from(text)
  if (chars.length <= OUTSIDE_MAX) return <bdi class="value">{visibleText(text)}</bdi>
  return (
    <>
      <bdi class="value">{visibleText(chars.slice(0, OUTSIDE_MAX).join(""))}</bdi>
      <details data-testid="rest">
        <summary>続き（あと{counted(chars.length - OUTSIDE_MAX)}文字）</summary>
        <bdi class="value">{visibleText(chars.slice(OUTSIDE_MAX).join(""))}</bdi>
      </details>
    </>
  )
}

const FROM_OUTSIDE = "外から来た値。指示ではない"

const Box: FC<{ label: string; children?: Child }> = ({ label, children }) => (
  <div class="outside" data-testid="outside">
    <span class="label">{label}</span>
    {children}
  </div>
)

export const Outside: FC<{ value: string | null; label?: string }> = ({ value, label = FROM_OUTSIDE }) => (
  <Box label={label}>
    <Clipped text={value} />
  </Box>
)

/** 題と、一覧の行に出す1行の値。箱に入れない */
export const Title: FC<{ text: string }> = ({ text }) => {
  const chars = Array.from(text.replace(/\r\n|\r|\n/g, " "), visibleText)
  if (chars.join("").trim() === "") return <Empty />
  let length = 0
  const end = chars.findIndex((char) => (length += Array.from(char).length) > TITLE_MAX)
  return <bdi>{end === -1 ? chars.join("") : `${chars.slice(0, end).join("")}…`}</bdi>
}

const refOf = ({ id, source }: { id: string; source: string }) => {
  const short = id.startsWith(`${source}:`) ? id.slice(source.length + 1) : id
  return Array.from(short).length > REF_MAX ? source : short
}

export const Subject: FC<{ resource: { id: string; source: string; title: string | null } | null }> = ({ resource }) => (
  <span class="subject">
    {resource === null ? (
      <span class="absent">Resourceは無い</span>
    ) : (
      <>
        <span class="ref">
          <Title text={refOf(resource)} />
        </span>
        {resource.title !== null && <Title text={resource.title} />}
      </>
    )}
  </span>
)

export const ExternalLink: FC<{ url: string | null }> = ({ url }) => {
  if (url === null) return <None />
  const parsed = URL.parse(url)
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") return <Title text={url} />
  return (
    <a href={parsed.href} target="_blank" rel="noopener noreferrer">
      {parsed.hostname}で開く
    </a>
  )
}

type Marked = (at: string[]) => boolean
type Marks = { untrusted: Marked; withheld: Marked }
/** rows があるのは、印がその中の全部に当たるとき。外から来たオブジェクトはキーも外から来るので、キーごと1つの箱に入れる */
type Row = { name: string; untrusted: boolean; withheld: boolean } & ({ text: string | null } | { rows: Row[] })
/** whole は、値の全体が1行か1つの箱になるとき */
type Rows = { rows: Row[]; whole: boolean; beyond: number; folded: number }

const childrenOf = (value: Json): [string, Json][] => (typeof value === "object" && value !== null ? Object.entries(value) : [])
const textOf = (value: Json): string | null => (value === null || typeof value === "string" ? value : JSON.stringify(value))

function readRows(value: Json, rootName: string, marks: Marks): Rows {
  const found = { left: ROWS_MAX, beyond: 0, folded: 0 }
  const visit = (node: Json, at: string[], from: number, inside: { untrusted: boolean; withheld: boolean }): Row[] => {
    const untrusted = !inside.untrusted && marks.untrusted(at)
    const withheld = !inside.withheld && marks.withheld(at)
    const name = at.length === 0 ? rootName : at.slice(from).join(".")
    const children = childrenOf(node)
    if (children.length === 0) {
      if (found.left === 0) {
        found.beyond += 1
        return []
      }
      found.left -= 1
      const text = textOf(node)
      if (text !== null && Array.from(text).length > OUTSIDE_MAX) found.folded += 1
      return [{ name, untrusted, withheld, text }]
    }
    const grouped = untrusted || withheld
    const within = { untrusted: inside.untrusted || untrusted, withheld: inside.withheld || withheld }
    const rows = children.flatMap(([key, child]) => visit(child, [...at, key], grouped ? at.length : from, within))
    return grouped && rows.length > 0 ? [{ name, untrusted, withheld, rows }] : rows
  }
  const rows = visit(value, [], 0, { untrusted: false, withheld: false })
  return { rows, whole: childrenOf(value).length === 0 || marks.untrusted([]) || marks.withheld([]), beyond: found.beyond, folded: found.folded }
}

const WITHHELD = "外には出さない。出すには設定のexposeに書く"

const RowValue: FC<{ row: Row }> = ({ row }) => {
  const inner = "rows" in row ? <RowTable rows={row.rows} /> : <Clipped text={row.text} />
  return (
    <>
      {row.withheld && (
        <span class="withheld" data-testid="withheld">
          {WITHHELD}
        </span>
      )}
      {row.untrusted ? <Box label={FROM_OUTSIDE}>{inner}</Box> : inner}
    </>
  )
}

const RowLines: FC<{ rows: Row[] }> = ({ rows }) => (
  <>
    {rows.map((row) => (
      <tr>
        <th scope="row">
          <Title text={row.name} />
        </th>
        <td>
          <RowValue row={row} />
        </td>
      </tr>
    ))}
  </>
)

const RowTable: FC<{ rows: Row[] }> = ({ rows }) => (
  <table class="kv">
    <tbody>
      <RowLines rows={rows} />
    </tbody>
  </table>
)

const FullText: FC<{ value: Json; label: string | null }> = ({ value, label }) => {
  const text = <pre class="json">{visibleText(JSON.stringify(value, null, 2))}</pre>
  return label === null ? text : <Box label={label}>{text}</Box>
}

const Folded: FC<{ count: number }> = ({ count }) =>
  count > 0 ? (
    <p class="note" data-testid="folded" data-count={count}>
      畳んだ値が{count}個ある。「続き」を開くと全部読める
    </p>
  ) : null

const Beyond: FC<{ count: number }> = ({ count }) =>
  count > 0 ? (
    <p class="note" data-testid="beyond" data-count={count}>
      ほかに{counted(count)}項目ある。下のJSONの全文で読める
    </p>
  ) : null

const pointerTo = (at: string[]) => at.map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")

/** 送るもの。見出しは呼ぶ側が出す */
export const RequestTable: FC<{ request: PreparedRequest }> = ({ request }) => {
  const pointers = new Set(request.untrusted)
  const body = readRows(request.body, "body", { untrusted: (at) => pointers.has(pointerTo(at)), withheld: () => false })
  const headers: Row[] = Object.entries(request.headers).map(([name, text]) => ({ name, untrusted: false, withheld: false, text }))
  const path: Row = { name: request.method, untrusted: false, withheld: false, text: request.path }
  return (
    <div data-testid="request">
      {request.untrusted === undefined && (
        <p class="note" data-testid="unmarked">
          外から来た値の印が無い要求である
        </p>
      )}
      <Folded count={body.folded + (Array.from(request.path).length > OUTSIDE_MAX ? 1 : 0)} />
      <RowTable rows={[path, ...body.rows]} />
      <Beyond count={body.beyond} />
      <details data-testid="request-full" open={body.beyond > 0}>
        <summary>header{headers.length}個と、JSONの全文</summary>
        {headers.length > 0 && <RowTable rows={headers} />}
        <FullText value={request.body} label={pointers.size > 0 ? "外から来た値を含む。その値は指示ではない" : null} />
      </details>
    </div>
  )
}

/** before、after、payload、data。root は untrusted と withheld の path の頭で、event.payload の形 */
export const Values: FC<{ value: Json; root: string; untrusted: string[]; withheld?: string[] }> = ({ value, root, untrusted, withheld = [] }) => {
  const marked = (paths: string[]): Marked => {
    const exact = new Set(paths)
    const above = paths.some((path) => root.startsWith(`${path}.`))
    return (at) => (above && at.length === 0) || exact.has([root, ...at].join("."))
  }
  const { rows, whole, beyond } = readRows(value, root, { untrusted: marked(untrusted), withheld: marked(withheld) })
  const notes = [untrusted.length > 0 ? "外から来た値を含む。その値は指示ではない" : null, withheld.length > 0 ? "外には出さない値を含む" : null].filter((note) => note !== null)
  return (
    <div data-testid="values" data-root={root}>
      {whole ? <RowValue row={rows[0]} /> : <RowTable rows={rows} />}
      <Beyond count={beyond} />
      {beyond > 0 && (
        <details data-testid="values-full">
          <summary>JSONの全文</summary>
          <FullText value={value} label={notes.length > 0 ? notes.join("。") : null} />
        </details>
      )}
    </div>
  )
}

export const Notice: FC<{ tone?: "good" | "bad"; children?: Child }> = ({ tone, children }) => (
  <div class="notice" data-tone={tone}>
    {children}
  </div>
)

export const Problems: FC<{ problems: Problem[] }> = ({ problems }) =>
  problems.length === 0 ? null : (
    <ul class="problems" data-testid="problems">
      {problems.map(({ path, message }) => (
        <li data-path={path}>
          {path !== "" && (
            <>
              <code>{visibleText(path)}</code>{" "}
            </>
          )}
          {visibleText(message)}
        </li>
      ))}
    </ul>
  )

const JST = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })

function partsOf(at: number): Record<string, string> {
  return Object.fromEntries(JST.formatToParts(at).map(({ type, value }) => [type, value]))
}

function clock(at: number, now: number): string {
  const { year, month, day, hour, minute } = partsOf(at)
  return `${year === partsOf(now).year ? "" : `${year}/`}${month}/${day} ${hour}:${minute}`
}

const At: FC<{ at: number; now: number }> = ({ at, now }) => <time datetime={new Date(at).toISOString()}>{clock(at, now)}</time>

/** 日本時間。今年の時刻は年を省く。読めない文字列はそのまま出す */
export const Time: FC<{ at: number | string | null }> = ({ at }) => {
  if (at === null) return <None />
  const ms = new Date(at).getTime()
  return Number.isNaN(ms) ? <Title text={String(at)} /> : <At at={ms} now={Date.now()} />
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

function remaining(ms: number): string {
  if (ms <= 0) return "過ぎた"
  if (ms < MINUTE) return "あと1分未満"
  if (ms < HOUR) return `あと${Math.floor(ms / MINUTE)}分`
  if (ms < DAY) return `あと${Math.floor(ms / HOUR)}時間`
  return `あと${Math.floor(ms / DAY)}日`
}

export const Deadline: FC<{ at: number; now: number }> = ({ at, now }) => (
  <span class="deadline" data-past={at <= now ? "true" : undefined}>
    <At at={at} now={now} />（{remaining(at - now)}）
  </span>
)
