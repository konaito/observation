// POST /webhook/github: GitHub App の webhook。ここだけ Cloudflare Access の外（bypass のアプリ）。
// 認証は X-Hub-Signature-256（生の本文の HMAC-SHA256）だけ。署名の合わない要求は何も保存しない。
import { foreignInstallations, events, itemMeta, items, links } from "@schema"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { defineHandler } from "void"
import { and, db, eq, sql } from "void/db"
import { d1Executor } from "../../src/core/d1"
import { record } from "../../src/core/store"
import type { Rejection } from "../../src/core/types"
import { isInstallationEvent, itemKey, metaOf, parseAllowed, summarize, targetOf, transferTarget, type Meta, type Summary } from "../../src/server/github"
import { extractLinks, linkRules, prBodyOf } from "../../src/server/links"
import { actionVars } from "../../src/server/action-env"
import { linkYonabePr, startYonabe, type YonabeEnv } from "../../src/server/yonabe-db"
import { acceptBeforeBody, github, type GithubEnv } from "../../src/sources/github/adapter"

// D1 の1行は 2MB まで。本文を残すのはこの大きさまで
const PAYLOAD_MAX_BYTES = 900 * 1024
// D1 の1文の束縛パラメータの上限（100）を links の列の数（6）で割った行数
const LINKS_PER_INSERT = 16

type Env = YonabeEnv & GithubEnv & { ALLOWED_ACCOUNTS?: string; DB: D1Database }

export const POST = defineHandler(async (c) => {
  const env = c.env as Env
  const refuse = (r: Rejection) => c.json(r.body, r.status as ContentfulStatusCode)
  const before = acceptBeforeBody(c.req.raw.headers, env)
  if (!before.ok) return refuse(before.rejection)
  const accepted = await github.accept({ headers: c.req.raw.headers, body: await c.req.text() }, env)
  if (!accepted.ok) return refuse(accepted.rejection)
  const { deliveryId, event, raw, bytes, payload } = accepted.value

  const rules = linkRules(env)
  const s = summarize(event, payload, rules.names)
  const now = Date.now()
  const allowed = parseAllowed(env.ALLOWED_ACCOUNTS)
  // アカウントの無いイベントは App 自体への ping だけ。それ以外で許可していないアカウントのものは積まない
  if (!(s.account === null ? event === "ping" : allowed.has(s.account.toLowerCase()))) {
    if (isInstallationEvent(event)) {
      await db
        .insert(foreignInstallations)
        .values({ deliveryId, event, action: s.action, accountLogin: s.account, installationId: s.installationId, receivedAt: now })
        .onConflictDoNothing()
      console.warn(`foreign installation: ${s.account} ${s.installationId} ${event}.${s.action}`)
    }
    return c.json({ ok: true, stored: false, reason: "account not allowed" }, 202)
  }

  const inserted = await db
    .insert(events)
    .values({
      deliveryId,
      event,
      action: s.action,
      installationId: s.installationId,
      account: s.account,
      repo: s.repo,
      number: s.number,
      kind: s.kind,
      title: s.title,
      state: s.state,
      actor: s.actor,
      itemUpdatedAt: s.itemUpdatedAt,
      receivedAt: now,
      payload: bytes <= PAYLOAD_MAX_BYTES ? raw : null,
      payloadBytes: bytes,
    })
    .onConflictDoNothing()
    .returning({ id: events.id })
  if (inserted.length === 0) return c.json({ ok: true, stored: false, reason: "duplicate delivery" })

  const written = await writeItem(s, event, now, metaOf(targetOf(payload)))

  // PR の本文が指す issue を入れ直す。items を書かなかった（古い）delivery では触らない。
  // 遅れて届いた opened が、edited で消した参照を戻さないようにするため
  const body = s.kind === "pr" ? prBodyOf(event, payload) : undefined
  if (written && body !== undefined && s.repo && s.number !== null && s.itemUpdatedAt) {
    const repo = s.repo
    const number = s.number
    const prUpdatedAt = s.itemUpdatedAt
    const rows = extractLinks(body, repo, rules).map((l) => ({ prRepo: repo, prNumber: number, issueRepo: l.issueRepo, issueNumber: l.issueNumber, kind: l.kind, prUpdatedAt }))
    const del = db.delete(links).where(and(eq(links.prRepo, repo), eq(links.prNumber, number)))
    // D1 の1文の束縛パラメータは100まで。links は1行6値なので、16行ずつの INSERT に分けて同じ batch に入れる
    const inserts = []
    for (let i = 0; i < rows.length; i += LINKS_PER_INSERT) inserts.push(db.insert(links).values(rows.slice(i, i + LINKS_PER_INSERT)))
    if (inserts.length > 0) await db.batch([del, ...inserts])
    else await del
  }

  // 別の repo へ移した issue は、移し先の行も書く（移し先の opened と前後しても updated_at の新しい方が残る）
  const moved = transferTarget(event, payload, rules.names)
  if (moved) await writeItem(moved.summary, event, now, moved.meta)

  // 既存の表はもう書き終えている。Core の欠けは scripts/backfill-core.ts を流し直せば埋まるので、ここの失敗で応答を変えない。
  // waitUntil に回さないのは、手元の開発サーバーに ExecutionContext が無く、試験で書く順が変わるため
  try {
    await record(d1Executor(env.DB), github, github.normalize(accepted.value, env, now), now)
  } catch (e) {
    console.error(`core ${deliveryId}: ${e}`)
  }

  // yonabe ラベルなら Yonabe に PR を頼む。保存はもう終わっているので、ここの失敗で webhook を失敗にしない。
  // 呼ぶのは応答の後（waitUntil）。新しく積んだ delivery だけがここに来るので、同じ delivery の再送では呼ばない
  if (s.repo && actionVars(env).url) {
    try {
      await linkYonabePr(event, payload, s.repo, now)
      const work = await startYonabe(env, event, payload, deliveryId, s.repo, now)
      if (work) {
        const logged = work().catch((e) => console.error(`yonabe ${deliveryId}: ${e}`))
        try {
          c.executionCtx.waitUntil(logged)
        } catch {
          // 手元の開発サーバーには ExecutionContext が無い。仕事はそのまま走る
        }
      }
    } catch (e) {
      console.error(`yonabe ${deliveryId}: ${e}`)
    }
  }
  return c.json({ ok: true, stored: true, id: inserted[0].id })
})

// items を1行書き、書けたら item_meta も書く。GitHub の updated_at が古い delivery では上書きせず false を返す
async function writeItem(s: Summary, event: string, now: number, meta: Meta | undefined): Promise<boolean> {
  if (!s.repo || s.number === null || !s.kind || s.title === null || !s.state || !s.itemUpdatedAt) return false
  const row = {
    key: itemKey(s.repo, s.number),
    repo: s.repo,
    number: s.number,
    kind: s.kind,
    title: s.title,
    state: s.state,
    url: s.url,
    author: s.author,
    updatedAt: s.itemUpdatedAt,
    createdAt: s.createdAt,
    closedAt: s.closedAt ?? null,
    mergedAt: s.mergedAt ?? null,
    lastEvent: event,
    lastAction: s.action,
    lastReceivedAt: now,
  }
  // 届く順は前後するので、GitHub の updated_at が古い delivery では上書きしない
  const written = await db
    .insert(items)
    .values(row)
    .onConflictDoUpdate({
      target: items.key,
      set: {
        kind: row.kind,
        title: row.title,
        // transferred は同じ updated_at の別の delivery（status_changed など）が遅れて届いても open に戻さない
        state: sql`CASE WHEN ${items.state} = 'transferred' AND excluded.updated_at = ${items.updatedAt} THEN ${items.state} ELSE excluded.state END`,
        url: row.url,
        author: row.author,
        updatedAt: row.updatedAt,
        lastEvent: row.lastEvent,
        lastAction: row.lastAction,
        lastReceivedAt: row.lastReceivedAt,
        // 統計の列。payload にキーが無い値（undefined）は上書きしない。created_at は変わらないので null では消さない
        createdAt: sql`coalesce(excluded.created_at, ${items.createdAt})`,
        ...(s.closedAt !== undefined && { closedAt: row.closedAt }),
        ...(s.mergedAt !== undefined && { mergedAt: row.mergedAt }),
      },
      setWhere: sql`excluded.updated_at >= ${items.updatedAt}`,
    })
    .returning({ key: items.key })
  if (written.length === 0) return false
  if (meta) {
    const m = { key: row.key, labels: JSON.stringify(meta.labels), assignees: JSON.stringify(meta.assignees), body: meta.body, updatedAt: row.updatedAt }
    await db
      .insert(itemMeta)
      .values(m)
      .onConflictDoUpdate({
        target: itemMeta.key,
        set: { labels: m.labels, assignees: m.assignees, body: m.body, updatedAt: m.updatedAt },
        setWhere: sql`excluded.updated_at >= ${itemMeta.updatedAt}`,
      })
  }
  return true
}
