// GET /settings: 何が足りないか。どう直すか（docs/design/phase-6-dashboard.md の10章）。読むだけで、変えるのは設定ファイルと void secret put
import type { Child, FC } from "hono/jsx"
import { defineHandler } from "void"
import { screenOf } from "../../src/server/screen/context"
import { pathTo } from "../../src/server/screen/nav"
import { renderScreen } from "../../src/server/screen/page"
import { Notice, Outside, Time, Title } from "../../src/server/screen/parts"
import type { SecretPresence, SecretState } from "../../src/server/screen/secrets"
import { readSettings, type AccessRow, type AiState, type AiView, type HookName, type Missing, type SettingsEnv, type SettingsView, type SourceRow, type TargetRow, type TokenRow } from "../../src/server/screen/settings"
import type { Tone } from "../../src/server/screen/words"

const Status: FC<{ tone?: Tone; children?: Child }> = ({ tone, children }) => (
  <span class="status" data-tone={tone}>
    {children}
  </span>
)

const SECRET_WORDS: Record<SecretState, string> = { present: "ある", absent: "無い", malformed: "形が違う" }

const PutSecret: FC<{ name: string }> = ({ name }) => <code>bunx void secret put {name}</code>

const separated = (items: Child[]) => items.flatMap((item, i) => (i === 0 ? [item] : ["、", item]))

const Users: FC<{ hooks: HookName[]; watches: string[] }> = ({ hooks, watches }) =>
  hooks.length + watches.length === 0 ? (
    <span class="absent">使うものは無い</span>
  ) : (
    <>
      {separated([
        ...hooks.map(({ id, name }) => (
          <span data-hook={id}>
            Hook「
            <a href={pathTo.hook(id)}>
              <Title text={name} />
            </a>
            」
          </span>
        )),
        ...watches.map((id) => (
          <span data-watch={id}>
            watches「
            <Title text={id} />」
          </span>
        )),
      ])}
    </>
  )

const STOPS: Record<string, string> = { auth: "認証が通らない", config: "設定が違う" }
const stopWord = (reason: string | null | undefined) => (reason == null ? "" : Object.hasOwn(STOPS, reason) ? `${STOPS[reason]}（${reason}）` : reason)

const Failure: FC<{ error: string | null | undefined }> = ({ error }) => (error == null ? null : <Outside value={error} label="失敗の記録" />)

const sourceName = ({ id, name }: SourceRow) => (name === undefined ? id : `${id}:${name}`)

const ACCESS_WORDS: Record<AccessRow["key"], string> = { teamDomain: "チームのドメイン", aud: "aud", mcp: "/mcpのaud" }

type MissingCells = { name: string; state: string; what: Child; word: string; detail: Child; fix: Child }

function cellsOf(missing: Missing): MissingCells {
  switch (missing.kind) {
    case "source": {
      const { source } = missing
      return {
        name: sourceName(source),
        state: "stopped",
        what: (
          <>
            Source「
            <Title text={sourceName(source)} />」
          </>
        ),
        word: "止まった",
        detail: (
          <>
            {stopWord(source.stoppedReason)} <Time at={source.stoppedAt ?? null} />
            <Failure error={source.lastError} />
          </>
        ),
        fix: "設定か認証の値を直してデプロイすると、次の処理で動き直す",
      }
    }
    case "target": {
      const { target } = missing
      return {
        name: target.name,
        state: "absent",
        what: (
          <>
            宛先「
            <Title text={target.name} />」
          </>
        ),
        word: "無い",
        detail: <Users hooks={target.hooks} watches={target.watches} />,
        fix: "設定のtargetsに戻すか、Hookを止める",
      }
    }
    case "hook-secret": {
      const { secret } = missing
      return {
        name: `${secret.target}.${secret.name}`,
        state: "absent",
        what: (
          <>
            宛先「
            <Title text={secret.target} />
            」の秘密の値「
            <Title text={secret.name} />」
          </>
        ),
        word: "無い",
        detail: <Users hooks={secret.hooks} watches={secret.watches} />,
        fix: (
          <>
            <PutSecret name="HOOK_SECRETS" />
            。いまある値も一緒に入れる
          </>
        ),
      }
    }
    case "secret": {
      const { secret } = missing
      return {
        name: secret.name,
        state: secret.state,
        what: secret.name,
        word: SECRET_WORDS[secret.state],
        detail: (
          <>
            {secret.uses.join("、")}
            {secret.error !== null && <div class="note">{secret.error}</div>}
          </>
        ),
        fix: <PutSecret name={secret.name} />,
      }
    }
    case "ai-stopped":
      return {
        name: "ai",
        state: "stopped",
        what: "AIの判定",
        word: "止まった",
        detail: (
          <>
            {stopWord(missing.reason)} <Time at={missing.at} />
          </>
        ),
        fix: "設定のaiかAI_API_KEYを直してデプロイすると、次の処理で動き直す",
      }
    case "ai-settings":
      return {
        name: "ai",
        state: "absent",
        what: "AIの判定の設定",
        word: "無い",
        detail: <Users hooks={missing.hooks} watches={[]} />,
        fix: "設定にaiを書いてデプロイするか、Hookを止める",
      }
    case "access":
      return {
        name: missing.access.key,
        state: "absent",
        what: `Accessの${ACCESS_WORDS[missing.access.key]}`,
        word: "無い",
        detail: "ログインの確かめ",
        fix: "設定のaccessに書いてデプロイする",
      }
  }
}

const MissingTable: FC<{ missing: Missing[] }> = ({ missing }) => (
  <section data-testid="missing" data-count={missing.length}>
    <h3>足りないもの</h3>
    {missing.length === 0 ? (
      <Notice tone="good">足りないものは無い</Notice>
    ) : (
      <table class="cards">
        <thead>
          <tr>
            <th>もの</th>
            <th>状態</th>
            <th>使う所と理由</th>
            <th>直し方</th>
          </tr>
        </thead>
        <tbody>
          {missing.map((item) => {
            const { name, state, what, word, detail, fix } = cellsOf(item)
            return (
              <tr data-kind={item.kind} data-name={name} data-state={state}>
                <td class="main-cell">{what}</td>
                <td class="nowrap">
                  <Status tone="bad">{word}</Status>
                </td>
                <td>{detail}</td>
                <td>{fix}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    )}
  </section>
)

const METHODS: Record<Exclude<SourceRow["method"], "poll">, string> = { webhook: "Webhookで受ける", push: "APIで受ける" }

const SourceState: FC<{ source: SourceRow }> = ({ source }) => {
  if (source.method !== "poll") return <Status>{METHODS[source.method]}</Status>
  if (source.state === "stopped") return <Status tone="bad">止まった</Status>
  if (source.state === "failing") return <Status tone="bad">失敗が{source.failures}回続いている</Status>
  return source.lastRunAt === null ? <Status>まだ読んでいない</Status> : <Status tone="good">動いている</Status>
}

const scopeText = (scope: SourceRow["scope"]) =>
  Object.entries(scope ?? {})
    .map(([key, value]) => `${key}: ${[value].flat().map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("、")}`)
    .join("。")

const Sources: FC<{ sources: SourceRow[]; observing: boolean }> = ({ sources, observing }) => (
  <section data-testid="sources">
    <h3>Source</h3>
    {observing ? (
      <p class="note">変えるのは、設定のsourcesとwatches</p>
    ) : (
      <p class="note" data-testid="no-sources">
        Sourceはまだ無い。足し方は、READMEの「Source」の節にある
      </p>
    )}
    <table class="cards">
      <thead>
        <tr>
          <th>id</th>
          <th>種類</th>
          <th>状態</th>
          <th>取得範囲</th>
          <th>残す期間</th>
          <th>最後に受けた時刻</th>
          <th>最後の失敗</th>
        </tr>
      </thead>
      <tbody>
        {sources.map((source) => (
          <tr data-source={sourceName(source)} data-state={source.state}>
            <td class="main-cell">
              <Title text={sourceName(source)} />
            </td>
            <td>{source.kind}</td>
            <td>
              <SourceState source={source} />
            </td>
            <td>{source.scope === undefined || Object.keys(source.scope).length === 0 ? null : <Title text={scopeText(source.scope)} />}</td>
            <td class="nowrap">{source.retentionDays === undefined ? "消さない" : `${source.retentionDays}日残す`}</td>
            <td class="nowrap">{source.lastEventAt === null ? <span class="absent">まだ届いていない</span> : <><Time at={source.lastEventAt} />に届いた</>}</td>
            <td>{source.lastError == null ? null : <Failure error={source.lastError} />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </section>
)

const Targets: FC<{ targets: TargetRow[] }> = ({ targets }) => (
  <section data-testid="targets">
    <h3>宛先</h3>
    <p class="note">変えるのは、設定のtargetsと、HOOK_SECRETS</p>
    {targets.length === 0 ? (
      <p class="empty" data-testid="no-targets">
        宛先はまだ無い。足し方は、READMEの「Hook」の節にある
      </p>
    ) : (
      <table class="cards">
        <thead>
          <tr>
            <th>名前</th>
            <th>origin</th>
            <th>承認</th>
            <th>使う有効なHookとwatches</th>
            <th>秘密の値</th>
          </tr>
        </thead>
        <tbody>
          {targets.map(({ name, origin, approval, hooks, watches, secrets }) => (
            <tr data-target={name} data-state={origin === null ? "absent" : "present"}>
              <td class="main-cell">
                <Title text={name} />
              </td>
              <td>{origin === null ? <Status tone="bad">設定に無い</Status> : origin}</td>
              <td>{origin === null ? null : approval ? "承認が要る" : "承認はHookが決める"}</td>
              <td>
                <Users hooks={hooks} watches={watches} />
              </td>
              <td>
                {secrets.length === 0 ? (
                  <span class="absent">秘密の値は使わない</span>
                ) : (
                  separated(
                    secrets.map((secret) => (
                      <span data-testid="hook-secret" data-name={secret.name} data-state={secret.state}>
                        <Title text={secret.name} /> <Status tone={secret.state === "present" ? undefined : "bad"}>{SECRET_WORDS[secret.state]}</Status>
                      </span>
                    )),
                  )
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </section>
)

const Secrets: FC<{ secrets: SecretPresence[]; lacking: Set<string> }> = ({ secrets, lacking }) => (
  <section data-testid="secrets">
    <h3>秘密の値</h3>
    <p class="note">
      入れるのは<PutSecret name="<名前>" />。値は、この画面のどこにも出さない
    </p>
    <table class="cards">
      <thead>
        <tr>
          <th>名前</th>
          <th>状態</th>
          <th>使う所</th>
        </tr>
      </thead>
      <tbody>
        {secrets.map(({ name, state, use, uses, error }) => (
          <tr data-secret={name} data-state={state} data-use={use}>
            <td class="main-cell">{name}</td>
            <td class="nowrap">
              <Status tone={lacking.has(name) ? "bad" : undefined}>{SECRET_WORDS[state]}</Status>
            </td>
            <td>
              {use === "unused" ? <span class="absent">いまの設定では使わない</span> : uses.join("、")}
              {error !== null && <div class="note">{error}</div>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </section>
)

const AI_STATES: Record<AiState, { word: string; tone?: Tone }> = {
  ready: { word: "動いている", tone: "good" },
  "no-key": { word: "AI_API_KEYが無いか、形が違うので動かない", tone: "bad" },
  stopped: { word: "止まった", tone: "bad" },
  paused: { word: "相手が混んでいるので待っている", tone: "bad" },
  limited: { word: "1日の上限に達した", tone: "bad" },
}

/** 1回の額は0.0001ドルより小さいことがある */
const dollars = (nusd: number) => `${Number((nusd / 1e9).toFixed(6))}ドル`

const AiJudge: FC<{ ai: AiView | null }> = ({ ai }) => (
  <section data-testid="ai" data-state={ai?.state ?? "unconfigured"}>
    <h3>AIの判定</h3>
    {ai === null ? (
      <p class="note">設定していない。使うときは、設定のaiとAI_API_KEYの両方を入れる</p>
    ) : (
      <>
        <p class="note">変えるのは、設定のaiとAI_API_KEY。回数と額は、直近24時間で数える</p>
        <table class="kv">
          <tbody>
            <tr>
              <th scope="row">状態</th>
              <td>
                <Status tone={AI_STATES[ai.state].tone}>{AI_STATES[ai.state].word}</Status>
                {ai.state === "stopped" && ai.usage.stopped !== null && (
                  <>
                    {" "}
                    {stopWord(ai.usage.stopped.reason)} <Time at={ai.usage.stopped.at} />
                  </>
                )}
                {ai.state === "paused" && (
                  <>
                    （<Time at={ai.usage.pausedUntil} />まで）
                  </>
                )}
              </td>
            </tr>
            <tr>
              <th scope="row">モデル</th>
              <td>
                <Title text={ai.model} />
              </td>
            </tr>
            <tr data-ai="calls" data-count={ai.usage.calls} data-limit={ai.limits.callsPerDay}>
              <th scope="row">回数</th>
              <td>
                {ai.usage.calls}回。上限は{ai.limits.callsPerDay}回、1つのHookは{ai.limits.callsPerHookPerDay}回
              </td>
            </tr>
            <tr data-ai="test-calls" data-count={ai.usage.testCalls} data-limit={ai.limits.testCallsPerDay}>
              <th scope="row">そのうち試した回数</th>
              <td>
                {ai.usage.testCalls}回。上限は{ai.limits.testCallsPerDay}回
              </td>
            </tr>
            <tr data-ai="cost" data-nusd={ai.usage.costNusd} data-limit={ai.limits.usdPerDay}>
              <th scope="row">額</th>
              <td>
                {dollars(ai.usage.costNusd)}。上限は{ai.limits.usdPerDay}ドル
              </td>
            </tr>
          </tbody>
        </table>
      </>
    )}
  </section>
)

const TOKEN_WORDS: Record<TokenRow["key"], string> = { apiClientIds: "/api/を読むトークン", hookClientIds: "Hookと実行のトークン", eventClients: "Eventを送るトークン" }

const Access: FC<Pick<SettingsView, "access" | "tokens">> = ({ access, tokens }) => (
  <section data-testid="access">
    <h3>Access</h3>
    <p class="note">変えるのは、設定のaccess</p>
    <table class="kv">
      <tbody>
        {access.map(({ key, present, optional }) => (
          <tr data-access={key} data-state={present ? "present" : "absent"}>
            <th scope="row">{ACCESS_WORDS[key]}</th>
            <td>
              <Status tone={present || optional ? undefined : "bad"}>{present ? "ある" : "無い"}</Status>
              {key === "mcp" && !present && "。/mcpは使えない。使うときは、設定のaccess.mcpに書く"}
            </td>
          </tr>
        ))}
        {tokens.map(({ key, count }) => (
          <tr data-access={key} data-count={count}>
            <th scope="row">{TOKEN_WORDS[key]}</th>
            <td>{count}個</td>
          </tr>
        ))}
      </tbody>
    </table>
  </section>
)

export const GET = defineHandler(async (c) => {
  const { exec, deps, now } = screenOf(c)
  const view = await readSettings(exec, c.env as SettingsEnv, deps.targets, now)
  return renderScreen(
    c,
    { title: "設定", screen: "settings" },
    <>
      <div class="lead">
        <h2>設定</h2>
        <span class="sub">
          この画面は読むだけ。変えるのは、手元の<code>observation.config.json</code>と<code>bunx void secret put</code>
        </span>
      </div>
      <MissingTable missing={view.missing} />
      <Sources sources={view.sources} observing={view.observing} />
      <Targets targets={view.targets} />
      <Secrets secrets={view.secrets} lacking={new Set(view.missing.flatMap((item) => (item.kind === "secret" ? [item.secret.name] : [])))} />
      <AiJudge ai={view.ai} />
      <Access access={view.access} tokens={view.tokens} />
    </>,
  )
})
