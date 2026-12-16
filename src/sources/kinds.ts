// lib/settings.ts から void.config.ts が読むので、Worker の値や binding を使うファイルを import しない
import { freeeSettings, type FreeeSetting, type FreeeSource } from "./freee/settings"
import { gcalSettings, type GcalSetting, type GcalSource } from "./gcal/settings"
import { gmailSettings, type GmailSetting, type GmailSource } from "./gmail/settings"
import { meetingSettings, type MeetingSetting, type MeetingSource } from "./meeting/settings"
import type { KindSettings } from "./settings"
import { slackSettings, type SlackSetting, type SlackSource } from "./slack/settings"

export type Source = GmailSource | GcalSource | MeetingSource | SlackSource | FreeeSource
export type SourceSetting = GmailSetting | GcalSetting | MeetingSetting | SlackSetting | FreeeSetting
export type SourceKind = Source["kind"]

export const KINDS: Record<SourceKind, KindSettings> = { gmail: gmailSettings, gcal: gcalSettings, meeting: meetingSettings, slack: slackSettings, freee: freeeSettings }

export const RETENTION_DAYS = 90

// Google の3種は、Google Workspace の AI Tools Addendum の読み方を導入する人が決めるまで、AI に値を渡さない（docs/design/phase-5-ai.md の7.4）
const AI_ACCESS: Record<SourceKind, boolean> = { gmail: false, gcal: false, meeting: false, slack: true, freee: true }

/** AI の判定と MCP に値を渡すか */
export const aiAccessOf = (source: Pick<Source, "kind" | "aiAccess">): boolean => source.aiAccess ?? AI_ACCESS[source.kind]

export function withDefaults(setting: SourceSetting): Source {
  const { poll, defaults } = KINDS[setting.kind]
  return { ...(poll && { everyMinutes: poll.everyMinutes }), retentionDays: RETENTION_DAYS, expose: [], ...defaults, ...setting } as Source
}

/** SOURCES は lib/settings.ts が検査して書く。無い Worker は、どの Source も読まない */
export const sourcesIn = (env: { SOURCES?: string }): Source[] => (env.SOURCES ? JSON.parse(env.SOURCES) : [])
