import type { Shell } from "./shell"

export type ScreenName = "inbox" | "overview" | "hooks" | "executions" | "events" | "resources" | "settings"
export type ScreenEntry = { name: ScreenName; path: string; label: string; ready: boolean }

/** 画面を作った人が、自分の行の ready を true にする */
export const SCREENS: ScreenEntry[] = [
  { name: "inbox", path: "/inbox", label: "自分の番", ready: false },
  { name: "overview", path: "/overview", label: "概要", ready: false },
  { name: "hooks", path: "/hooks", label: "Hook", ready: false },
  { name: "executions", path: "/executions", label: "実行", ready: false },
  { name: "events", path: "/events", label: "Event", ready: false },
  { name: "resources", path: "/resources", label: "Resource", ready: false },
  { name: "settings", path: "/settings", label: "設定", ready: false },
]

const at = (path: string) => (id: string | number) => `${path}/${encodeURIComponent(id)}`

/** 1件の画面の住所を作るのは、ここだけにする */
export const pathTo: { inbox(id: string): string; hook(id: string): string; execution(id: string): string; event(id: number): string; resource(id: string): string } = {
  inbox: at("/inbox"),
  hook: at("/hooks"),
  execution: at("/executions"),
  event: at("/events"),
  resource: at("/resources"),
}

/** readShell は、これより1件多くまで数える */
export const WAITING_SHOWN = 50

export type NavLink = { path: string; label: string; current: boolean; count: string | null }

export function navLinks(screens: ScreenEntry[], current: ScreenName | null, shell: Shell | null): NavLink[] {
  const waiting = shell?.waiting ?? 0
  const count = waiting === 0 ? null : waiting > WAITING_SHOWN ? `${WAITING_SHOWN}+` : String(waiting)
  return [
    ...screens.filter((screen) => screen.ready).map(({ name, path, label }) => ({ path, label, current: name === current, count: name === "inbox" ? count : null })),
    { path: "/", label: "issueとPR", current: false, count: null },
  ]
}

export const screenAt = (pathname: string): ScreenName | null => SCREENS.find(({ path }) => pathname === path || pathname.startsWith(`${path}/`))?.name ?? null
