import { defineConfig } from "void/config"

export default defineConfig({
  worker: {
    compatibility_date: "2026-11-01",
    // この印が無いと、同じゾーンの observation への要求は Access を通らず、同じアカウントの workers.dev には届かない
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
  },
  cloudflare: {
    name: "observation-monitor",
    // void deploy は、応答を確かめる URL が無い Worker を失敗にする。外から呼べるのは Void の /__void/ だけ
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: true, traces: { enabled: false } },
  },
})
