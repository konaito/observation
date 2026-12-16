// GET /stats: issue と PR の統計。?repo=<owner/name> で1つの repo に絞る。
// 読む行を窓で抑える。items は索引（created_at、closed_at、state）で「窓の中で作られた行」「窓の中で閉じた行」「いま open の行」だけを読み、
// events は内訳のために直近 EVENT_WINDOW_DAYS 日だけを1回 GROUP BY する。events を全件は読まない。
import { events, items } from "@schema"
import { defineHandler } from "void"
import { and, asc, count, db, eq, gte, isNull, type SQL } from "void/db"
import { Layout, formatTime, kindLabel } from "../src/server/layout"
import {
  actorBreakdown,
  closeDurations,
  dailyCounts,
  formatDuration,
  jstDay,
  jstDayStartMs,
  openSeries,
  quantiles,
  repoBreakdown,
  statsWindow,
  type Kind,
  type StatItem,
} from "../src/server/stats"
import { repoNames } from "../src/server/repos"

// 日ごとの件数、close までの時間、open の推移、repo ごとの item の件数の窓（日）
const WINDOW_DAYS = 30
// events を数える内訳の窓（日）。events は1日に数千件増えるので短くする
const EVENT_WINDOW_DAYS = 7
// これより少ない件数の中央値と p90 には「少ない」と出す
const FEW = 10
const DAY_MS = 86_400_000

export const GET = defineHandler(async (c) => {
  const { displayRepo, storageRepo } = repoNames((c.env as { REPO_ALIASES?: string }).REPO_ALIASES)
  const repoParam = c.req.query("repo")
  const repo = repoParam ? storageRepo(repoParam) : null
  const now = Date.now()
  // 集計を始めた時刻。events_received_idx で最初の1件だけ読む
  const first = await db.select({ receivedAt: events.receivedAt }).from(events).orderBy(asc(events.receivedAt)).limit(1).get()
  const w = statsWindow(now, first?.receivedAt ?? null, WINDOW_DAYS)
  const eventStartMs = Math.max(w.startMs, jstDayStartMs(w.today) - (EVENT_WINDOW_DAYS - 1) * DAY_MS)

  const cols = {
    key: items.key,
    repo: items.repo,
    kind: items.kind,
    state: items.state,
    createdAt: items.createdAt,
    closedAt: items.closedAt,
    mergedAt: items.mergedAt,
  }
  const byRepo = (cond: SQL) => (repo ? and(cond, eq(items.repo, repo))! : cond)
  const [created, closed, open, unknown, allEventCounts] = await Promise.all([
    db.select(cols).from(items).where(byRepo(gte(items.createdAt, w.startIso))),
    db.select(cols).from(items).where(byRepo(gte(items.closedAt, w.startIso))),
    db.select(cols).from(items).where(byRepo(eq(items.state, "open"))),
    db.select({ n: count() }).from(items).where(byRepo(isNull(items.createdAt))).get(),
    // repo で絞るときも SQL では絞らない。repo の条件を付けると events_item_idx でその repo の全期間を読むので、窓（events_received_idx）で読んでから JS で絞る
    db
      .select({ repo: events.repo, actor: events.actor, kind: events.kind, n: count() })
      .from(events)
      .where(gte(events.receivedAt, eventStartMs))
      .groupBy(events.repo, events.actor, events.kind),
  ])
  const eventCounts = repo ? allEventCounts.filter((e) => e.repo === repo) : allEventCounts
  const rows = [...new Map<string, StatItem>([...created, ...closed, ...open].map((r) => [r.key, r])).values()]

  const daily = dailyCounts(rows, w.days)
  const durations = closeDurations(rows, w.startMs)
  const opens = openSeries(rows, w.days, now)
  const repos = repoBreakdown(rows, eventCounts, w.startMs)
  const actors = actorBreakdown(eventCounts)
  const unknownCount = unknown?.n ?? 0
  const q = (k: Kind) => quantiles(durations[k])

  return c.html(
    <Layout title="統計 - observation">
      <header>
        <h1>
          <a href="/">observation</a>
        </h1>
        <span class="sub" data-testid="collection-start" data-ms={first?.receivedAt ?? ""}>
          集計の開始 {first ? formatTime(first.receivedAt) : "まだ無い"}
        </span>
      </header>
      <nav>
        <a href="/?state=open">open</a>
        <a href="/?state=all">すべて</a>
        <a href="/stats" aria-current="page">
          統計
        </a>
      </nav>
      <p class="note" data-testid="window" data-start-day={w.startDay} data-event-start-day={jstDay(eventStartMs)}>
        {`日ごとの件数、close までの時間、open の推移、repo ごとの item の件数は ${w.startDay} から今日まで（最大${WINDOW_DAYS}日、集計を始める前の日は出さない）。イベントの件数は ${jstDay(eventStartMs)} から（最大${EVENT_WINDOW_DAYS}日）。日付は JST。`}
        {repo && (
          <>
            {" "}
            <span data-testid="repo-filter" data-repo={repo}>
              {displayRepo(repo)} に絞っている（<a href="/stats">解除</a>）
            </span>
          </>
        )}
      </p>
      {unknownCount > 0 && (
        <p class="note" data-testid="unknown" data-count={unknownCount}>
          作られた時刻が分からない item が {unknownCount} 件ある。日ごとの件数、close までの時間、open の残りには数えず、repo ごとの open の件数にだけ数える。
        </p>
      )}

      <section>
        <h2>日ごとの件数</h2>
        <p class="note">いまの状態から数える。reopen してから閉じ直した item は、最後の close の日に1回だけ数える。</p>
        <table data-testid="daily">
          <thead>
            <tr>
              <th>日付</th>
              <th class="num">Issue 作成</th>
              <th class="num">Issue close</th>
              <th class="num">PR 作成</th>
              <th class="num">PR merge</th>
              <th class="num">PR close（merge なし）</th>
            </tr>
          </thead>
          <tbody>
            {[...daily].reverse().map((d) => (
              <tr data-day={d.day}>
                <td class="nowrap">
                  {d.day}
                  {d.day === w.today ? "（今日）" : ""}
                </td>
                <td class="num" data-field="issue-opened">{d.issue.opened}</td>
                <td class="num" data-field="issue-closed">{d.issue.closed}</td>
                <td class="num" data-field="pr-opened">{d.pr.opened}</td>
                <td class="num" data-field="pr-merged">{d.pr.merged}</td>
                <td class="num" data-field="pr-closed">{d.pr.closed}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>close までの時間</h2>
        <p class="note">Issue は作成から close まで、PR は作成から merge まで。{w.startDay} 以降に閉じたものだけ。集計を始める前に作られた item も入る。</p>
        <table data-testid="durations">
          <thead>
            <tr>
              <th>種類</th>
              <th class="num">件数</th>
              <th class="num">中央値</th>
              <th class="num">p90</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {(["issue", "pr"] as const).map((k) => {
              const s = q(k)
              return (
                <tr data-kind={k} data-n={s.n} data-median-sec={s.median ?? ""} data-p90-sec={s.p90 ?? ""}>
                  <td>{kindLabel[k]}</td>
                  <td class="num">{s.n}</td>
                  <td class="num">{formatDuration(s.median)}</td>
                  <td class="num">{formatDuration(s.p90)}</td>
                  <td class="note-cell" data-few={s.n < FEW ? "true" : "false"}>
                    {s.n === 0 ? "まだ無い" : s.n < FEW ? `${FEW}件未満で少ない。目安にとどめる` : ""}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </section>

      <section>
        <h2>open の残り</h2>
        <p class="note">各日の終わりに open だった件数。今日はいまの時点。観測した item だけを数える（集計を始める前に作られ、その後イベントが来ていない item は入らない）。</p>
        <table data-testid="open-series">
          <thead>
            <tr>
              <th>日付</th>
              <th class="num">Issue</th>
              <th class="num">PR</th>
            </tr>
          </thead>
          <tbody>
            {[...opens].reverse().map((o) => (
              <tr data-day={o.day}>
                <td class="nowrap">
                  {o.day}
                  {o.day === w.today ? "（いま）" : ""}
                </td>
                <td class="num" data-field="issue">{o.issue}</td>
                <td class="num" data-field="pr">{o.pr}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>repo ごと</h2>
        {repos.length === 0 ? (
          <p class="empty">まだ無い</p>
        ) : (
          <table data-testid="repos">
            <thead>
              <tr>
                <th>repo</th>
                <th class="num">イベント</th>
                <th class="num">Issue 作成</th>
                <th class="num">Issue close</th>
                <th class="num">PR 作成</th>
                <th class="num">PR merge</th>
                <th class="num">PR close</th>
                <th class="num">open Issue</th>
                <th class="num">open PR</th>
              </tr>
            </thead>
            <tbody>
              {repos.map((r) => (
                <tr data-repo={r.repo}>
                  <td>{r.repo.startsWith("(") ? r.repo : <a href={`/stats?repo=${encodeURIComponent(r.repo)}`}>{displayRepo(r.repo)}</a>}</td>
                  <td class="num" data-field="events">{r.events}</td>
                  <td class="num" data-field="issue-opened">{r.issueOpened}</td>
                  <td class="num" data-field="issue-closed">{r.issueClosed}</td>
                  <td class="num" data-field="pr-opened">{r.prOpened}</td>
                  <td class="num" data-field="pr-merged">{r.prMerged}</td>
                  <td class="num" data-field="pr-closed">{r.prClosed}</td>
                  <td class="num" data-field="open-issue">{r.openIssue}</td>
                  <td class="num" data-field="open-pr">{r.openPr}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2>actor ごと</h2>
        <p class="note">webhook の送り手（sender）ごとのイベント数。login が [bot] で終わるものに bot と付ける。</p>
        {actors.length === 0 ? (
          <p class="empty">まだ無い</p>
        ) : (
          <table data-testid="actors">
            <thead>
              <tr>
                <th>actor</th>
                <th class="num">Issue</th>
                <th class="num">PR</th>
                <th class="num">その他</th>
                <th class="num">計</th>
              </tr>
            </thead>
            <tbody>
              {actors.map((a) => (
                <tr data-actor={a.actor} data-bot={a.bot ? "true" : "false"}>
                  <td>
                    {a.actor}
                    {a.bot && <span class="badge">bot</span>}
                  </td>
                  <td class="num" data-field="issue">{a.issue}</td>
                  <td class="num" data-field="pr">{a.pr}</td>
                  <td class="num" data-field="other">{a.other}</td>
                  <td class="num" data-field="total">{a.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Layout>,
  )
})
