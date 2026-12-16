export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

// D1 の1文は束縛が100個まで、SQL が100KBまで
export type Statement = { sql: string; params: (string | number | null)[] }
export type StatementResult = { rows: Record<string, unknown>[]; changes: number }
// D1 の batch と同じく、渡した文の列を1つの transaction で流す
export type Executor = { batch(statements: Statement[]): Promise<StatementResult[]> }

// origin ごとに入れ直す関連の組。relations が [] なら、その origin の行を全部外す
export type RelationSet = { origin: string; relations: { toId: string; type: string }[] }

export type ResourceDraft = {
  type: string
  externalId: string
  title: string | null
  url: string | null
  state: string | null
  data: { [key: string]: Json }
  createdAt: number | null
  updatedAt: number
  // 渡した origin の関連だけを入れ直す。渡さない origin には触らない
  relationSets?: RelationSet[]
}

export type EventDraft = {
  type: string
  dedupKey: string
  resourceExternalId: string | null
  actor: string | null
  occurredAt: number
  before: { [key: string]: Json } | null
  after: { [key: string]: Json } | null
  payload: string | null
}

export type Observation = { events: EventDraft[]; resources: ResourceDraft[] }

export type IncomingRequest = { headers: Headers; body: string }
export type Rejection = { status: number; body: { [key: string]: Json } }

export type SourceAdapter<Env, Accepted> = {
  // source の値。導入ごとの実体の id で、type の頭（Adapter の種類）とは別
  id: string
  statesKeptOnTie?: readonly string[]
  accept(request: IncomingRequest, env: Env): Promise<{ ok: true; value: Accepted } | { ok: false; rejection: Rejection }>
  normalize(accepted: Accepted, env: Env, receivedAt: number): Observation
}
