// Hook の定義の読み下しと、版の値の差（docs/design/phase-6-dashboard.md の8.3と8.5）。D1 に触らない
import { DEFAULT_MAX_ATTEMPTS } from "../../core/hooks/dispatch"
import { HOURLY_DEFAULT } from "../../core/hooks/send"
import { actionPaths, isSecret, secretNames } from "../../core/hooks/template"
import type { Condition, HookDefinition, Op, Targets } from "../../core/hooks/types"
import { needsApproval } from "../../core/interventions"
import type { Json } from "../../core/types"

/** quoted は Hook を書いた人の文字。画面は引用符で囲み、外から来た値と同じく見える形に替えて出す。code は path */
export type Part = string | { quoted: string } | { code: string }
export type ReadingLine = { key: string; label: string; parts: Part[] }

const OWN_VALUES = ["hook.", "execution."]

const OPS: Record<Op, (value: string) => Part[]> = {
  eq: (v) => ["が", { quoted: v }, "と同じ"],
  in: (v) => ["が", { quoted: v }, "のどれか"],
  contains: (v) => ["が", { quoted: v }, "を含む"],
  gt: (v) => ["が", { quoted: v }, "より大きい"],
  gte: (v) => ["が", { quoted: v }, "以上"],
  lt: (v) => ["が", { quoted: v }, "より小さい"],
  lte: (v) => ["が", { quoted: v }, "以下"],
  exists: () => ["がある"],
  empty: () => ["が空か、無い"],
}

const textOf = (value: Json | undefined) => (typeof value === "string" ? value : JSON.stringify(value ?? null))

export function conditionParts(condition: Condition): Part[] {
  if (condition.judge) return ["AIに問う", { quoted: condition.judge.question }, "（渡す値:", ...condition.judge.fields.flatMap((path, i): Part[] => [i === 0 ? " " : "、", { code: path }]), "）"]
  const parts: Part[] = [{ code: condition.path }, ...OPS[condition.op](textOf(condition.value))]
  if (condition.ignoreCase) parts.push("（大文字と小文字を区別しない）")
  return condition.not ? ["次の逆:", ...parts] : parts
}

const hostOf = (origin: string | undefined) => (origin === undefined ? null : (URL.parse(origin)?.host ?? null))

const secretParts = (place: string, names: string[]): Part[] => (names.length === 0 ? [] : [`。${place}に入れる秘密の値:`, ...names.flatMap((name, i): Part[] => [i === 0 ? " " : "、", { quoted: name }])])

const joined = (items: Part[][], by: string): Part[] => items.flatMap((item, i) => (i === 0 ? item : [by, ...item]))

/** 読み下しの行。定義だけから決まる */
export function readDefinition(definition: HookDefinition, targets: Targets): ReadingLine[] {
  const { trigger, conditions, action, policy = {} } = definition
  const host = hostOf(Object.hasOwn(targets, action.target) ? targets[action.target].origin : undefined)
  const paths = [...new Set(actionPaths(action))]
  const outside = paths.filter((path) => !isSecret(path) && !OWN_VALUES.some((own) => path.startsWith(own)))
  const own = paths.filter((path) => OWN_VALUES.some((value) => path.startsWith(value)))

  const when: Part[] =
    "schedule" in trigger
      ? ["時刻", { quoted: trigger.schedule.cron }, `（${trigger.schedule.timezone}）が来たとき`]
      : [...joined([trigger.event].flat().map((type) => [{ quoted: type }]), "か"), "のEventが届いたとき"]
  if ("event" in trigger && trigger.delayMinutes !== undefined) when.push(`。${trigger.delayMinutes}分待ち、resource.の条件は待った後の値で決める`)

  const lines: ReadingLine[] = [
    { key: "name", label: "名前", parts: [{ quoted: definition.name }] },
    { key: "trigger", label: "きっかけ", parts: when },
    {
      key: "conditions",
      label: "条件",
      parts:
        conditions.length === 0
          ? ["無い。きっかけのEventで毎回送る"]
          : joined(
              conditions.map((group) => ("any" in group ? ["次のどれか1つ（", ...joined(group.any.map(conditionParts), " / "), "）"] : conditionParts(group))),
              "。かつ ",
            ),
    },
    {
      key: "action",
      label: "すること",
      parts: [{ quoted: action.target }, host === null ? "（設定のtargetsに無い宛先）" : `（${host}）`, "へ", { code: `${action.method} ${action.path}` }, "を送る"],
    },
    {
      key: "outbound",
      label: "外へ出る値",
      parts: [
        host === null ? "送り先は設定に無い" : `送り先は${host}`,
        ...(outside.length === 0 ? ["。外から来た値になりうるものは入れない"] : ["。外から来た値になりうるもの:", ...outside.flatMap((path, i): Part[] => [i === 0 ? " " : "、", { code: path }])]),
        ...(own.length === 0 ? [] : ["。Observationの値:", ...own.flatMap((path, i): Part[] => [i === 0 ? " " : "、", { code: path }])]),
        ...secretParts("header", secretNames(Object.values(action.headers ?? {}))),
        ...secretParts("path", secretNames([action.path])),
      ],
    },
    {
      key: "approval",
      label: "承認",
      parts: [
        policy.approval === true
          ? "送る前に人の承認を待つ（policy.approval）"
          : needsApproval(definition, targets)
            ? "送る前に人の承認を待つ（宛先の設定）"
            : "承認は待たない",
      ],
    },
    {
      key: "track",
      label: "終わりまで追う",
      parts: action.track ? ["追う。", { code: `GET ${action.track.path}` }, "で状態を読む", ...(policy.review === true ? ["。成功した後に人の確認を待つ"] : [])] : ["追わない。相手が受け付けたら終わり"],
    },
    {
      key: "limits",
      label: "上限",
      parts: [
        `1時間に${policy.maxPerHour ?? HOURLY_DEFAULT}回まで始める。1回の実行で${policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS}回まで送る`,
        ...(policy.cooldownMinutes === undefined ? [] : [`。同じ対象では${policy.cooldownMinutes}分のあいだ送らない`]),
      ],
    },
  ]
  return lines
}

export type Difference = { path: string; before: Json | undefined; after: Json | undefined }

const isObject = (value: Json | undefined): value is { [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value)

/** 値の差。オブジェクトはキーの並びを見ず、配列は番号ごとに比べる。無い値は undefined */
export function differences(before: Json | undefined, after: Json | undefined, at: string[] = []): Difference[] {
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    return keys.flatMap((key) => differences(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, [...at, key]))
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    return Array.from({ length: Math.max(before.length, after.length) }, (_, i) => differences(before[i], after[i], [...at, String(i)])).flat()
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path: at.join("."), before, after }]
}

/** 試した結果の g 番目の条件の組の、k 番目の条件の読み下し */
export const conditionAt = (definition: HookDefinition, group: number, index: number): Part[] => {
  const found = definition.conditions[group]
  if (found === undefined) return []
  const condition = "any" in found ? found.any[index] : found
  return condition === undefined ? [] : conditionParts(condition)
}
