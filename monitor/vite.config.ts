import { defineConfig } from "vite"
import { voidPlugin } from "void"

export default defineConfig({
  plugins: [voidPlugin()],
  server: { host: "127.0.0.1", port: 5318 },
})
