// GET /: issue と PR のいまの状態の一覧（items）。更新の新しい順に LIST_LIMIT 件まで
import { events, items } from "@schema"
import { defineHandler } from "void"
import { db, desc, eq } from "void/db"
import { Layout, formatTime, kindLabel } from "../src/server/layout"
import { repoNames } from "../src/server/repos"

const LIST_LIMIT = 300

export const GET = defineHandler(async (c) => {
  const { displayRepo } = repoNames((c.env as { REPO_ALIASES?: string }).REPO_ALIASES)
  const filter = c.req.query("state") === "all" ? "all" : "open"
  const base = db.select().from(items)
  const rows = await (filter === "open" ? base.where(eq(items.state, "open")) : base).orderBy(desc(items.updatedAt)).limit(LIST_LIMIT)
  // count(*) は events を毎回全部読むので使わない。events_received_idx で最後の1件だけ読む
  const last = await db.select({ receivedAt: events.receivedAt }).from(events).orderBy(desc(events.receivedAt)).limit(1).get()
  return c.html(
    <Layout title="observation">
      <header>
        <h1>
          <a href="/">observation</a>
        </h1>
        <span class="sub" data-testid="last-received">
          最後に受けた時刻 {last ? formatTime(last.receivedAt) : "なし"}
        </span>
      </header>
      <nav>
        <a href="/?state=open" aria-current={filter === "open" ? "page" : undefined}>
          open
        </a>
        <a href="/?state=all" aria-current={filter === "all" ? "page" : undefined}>
          すべて
        </a>
        <a href="/stats">統計</a>
        <a href="/inbox" data-testid="inbox-entry">
          自分の番
        </a>
      </nav>
      {rows.length === 0 ? (
        <p class="empty">まだ何も届いていない</p>
      ) : (
        <table data-testid="items">
          <thead>
            <tr>
              <th>repo</th>
              <th>種類</th>
              <th>状態</th>
              <th>題</th>
              <th>更新</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr data-key={r.key}>
                <td class="nowrap">{displayRepo(r.repo)}</td>
                <td class="nowrap">{kindLabel[r.kind] ?? r.kind}</td>
                <td class="nowrap">
                  <span class="state" data-state={r.state}>
                    {r.state}
                  </span>
                </td>
                <td>
                  <a href={`/item?repo=${encodeURIComponent(r.repo)}&number=${r.number}`}>
                    #{r.number} {r.title}
                  </a>
                </td>
                <td class="nowrap">{formatTime(r.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Layout>,
  )
})
