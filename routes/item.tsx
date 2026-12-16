// GET /item?repo=<owner/name>&number=<N>: 1件の issue・PR に届いたイベントの履歴（新しい順に HISTORY_LIMIT 件まで）
import { events, items } from "@schema"
import { defineHandler } from "void"
import { and, db, desc, eq } from "void/db"
import { Layout, formatTime, kindLabel } from "../src/server/layout"
import { itemKey } from "../src/server/github"
import { repoNames } from "../src/server/repos"
import { yonabeRowsFor, type YonabeEnv, type YonabeRow } from "../src/server/yonabe-db"

// yonabe_requests の outcome を画面に出す言葉
const outcomeLabel: Record<string, string> = {
  pending: "送信中",
  accepted: "受け付けた",
  active: "動いている run あり",
  rejected: "断られた",
  limited: "上限",
  failed: "失敗",
  unconfigured: "未設定",
  skipped: "頼まない",
}

const HISTORY_LIMIT = 500

export const GET = defineHandler(async (c) => {
  const env = c.env as YonabeEnv & { REPO_ALIASES?: string; DB: D1Database }
  const { displayRepo, storageRepo } = repoNames(env.REPO_ALIASES)
  const repo = storageRepo(c.req.query("repo") ?? "")
  const shown = displayRepo(repo)
  const number = Number(c.req.query("number"))
  if (!repo || !Number.isInteger(number) || number <= 0) return c.text("repo と number を指定する", 400)
  const item = await db.select().from(items).where(eq(items.key, itemKey(repo, number))).get()
  const history = await db
    .select({
      id: events.id,
      event: events.event,
      action: events.action,
      actor: events.actor,
      state: events.state,
      title: events.title,
      receivedAt: events.receivedAt,
    })
    .from(events)
    .where(and(eq(events.repo, repo), eq(events.number, number)))
    .orderBy(desc(events.receivedAt))
    .limit(HISTORY_LIMIT)
  if (!item && history.length === 0) return c.text("not found", 404)
  // yonabe ラベルで Yonabe に頼んだ結果。読めなくても履歴は出す
  const yonabe: YonabeRow[] = await yonabeRowsFor(env, repo, number).catch((e) => {
    console.error(`yonabe rows ${repo}#${number}: ${e}`)
    return []
  })
  const title = item?.title ?? history[0]?.title ?? ""
  return c.html(
    <Layout title={`${shown}#${number} - observation`}>
      <header>
        <h1>
          <a href="/">observation</a>
        </h1>
      </header>
      <h2 data-testid="item-title">
        {shown}#{number} {title}
      </h2>
      {item && (
        <dl>
          <dt>種類</dt>
          <dd>{kindLabel[item.kind] ?? item.kind}</dd>
          <dt>状態</dt>
          <dd>
            <span class="state" data-state={item.state}>
              {item.state}
            </span>
          </dd>
          <dt>作った人</dt>
          <dd>{item.author}</dd>
          <dt>更新</dt>
          <dd>{formatTime(item.updatedAt)}</dd>
          {item.url && (
            <>
              <dt>GitHub</dt>
              <dd>
                <a href={item.url}>{item.url}</a>
              </dd>
            </>
          )}
        </dl>
      )}
      {yonabe.length > 0 && (
        <section>
          <h2>Yonabe</h2>
          <table data-testid="yonabe">
            <thead>
              <tr>
                <th>頼んだ時刻</th>
                <th>付けた人</th>
                <th>結果</th>
                <th>run</th>
                <th>PR</th>
                <th>理由</th>
              </tr>
            </thead>
            <tbody>
              {yonabe.map((y) => (
                <tr data-delivery={y.deliveryId} data-outcome={y.outcome} data-run-state={y.runState ?? ""} data-hook={y.hook?.state}>
                  <td class="nowrap">{formatTime(y.requestedAt)}</td>
                  <td class="nowrap">{y.sender}</td>
                  <td class="nowrap">
                    {y.hook ? "Hook に任せた" : (outcomeLabel[y.outcome] ?? y.outcome)}
                    {y.httpStatus !== null && <span class="badge">HTTP {y.httpStatus}</span>}
                    {y.attempts > 1 && <span class="badge">{y.attempts}回</span>}
                  </td>
                  <td class="nowrap" data-testid="yonabe-run">
                    {y.runId && (y.threadUrl ? <a href={y.threadUrl}>{y.runId}</a> : y.runId)}
                    {y.runState && <span class="badge">{y.runState}</span>}
                  </td>
                  <td class="nowrap" data-testid="yonabe-pr">
                    {y.prUrl ? <a href={y.prUrl}>#{y.prNumber ?? ""}</a> : ""}
                  </td>
                  <td class="note-cell">
                    {y.reason}
                    {y.hook?.text}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <table data-testid="history">
        <thead>
          <tr>
            <th>受けた時刻</th>
            <th>イベント</th>
            <th>操作した人</th>
            <th>その時の状態</th>
          </tr>
        </thead>
        <tbody>
          {history.map((h) => (
            <tr data-event-id={String(h.id)}>
              <td class="nowrap">{formatTime(h.receivedAt)}</td>
              <td class="nowrap">
                {h.event}
                {h.action ? `.${h.action}` : ""}
              </td>
              <td class="nowrap">{h.actor}</td>
              <td class="nowrap">{h.state}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Layout>,
  )
})
