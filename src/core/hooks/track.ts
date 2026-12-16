import type { Executor, Json } from "../types"
import type { HookDeps, RunResult, RunState, Track } from "./types"

/** state は、読めないか、値が track.states に無ければ null */
export type RunReading = { state: RunState | null; url: string | null; artifactUrls: string[]; question: string | null; error: string | null }

export type AcceptedRun = { runId: string | null; runState: Extract<RunState, "queued" | "unknown" | "failed">; result: RunResult }

export function readRun(track: Track, body: Json): RunReading {
  throw new Error("まだ無い: #61")
}

/** 受け付けられた要求（2xx か acceptStatus）の応答から、仕事の id と最初の状態を決める（docs/design/phase-3-executions.md の3.3） */
export function acceptedRun(track: Track, status: number, text: string): AcceptedRun {
  throw new Error("まだ無い: #61")
}

/** 受け付けられてから24時間を過ぎていれば null（同じ4.2） */
export function nextCheckAt(acceptedAt: number, now: number): number | null {
  throw new Error("まだ無い: #61")
}

/** 読む時刻の来た実行の状態を読んで書き、期限の来た介入を閉じる（同じ4.1） */
export async function trackRuns(exec: Executor, deps: HookDeps): Promise<void> {
  throw new Error("まだ無い: #61")
}
