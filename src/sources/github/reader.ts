import type { SourceReader } from "../../core/hooks/types"

export const githubReader: SourceReader = {
  async payloads(exec, dedupKeys) {
    throw new Error("まだ無い: #33")
  },
  async details(exec, externalIds) {
    throw new Error("まだ無い: #33")
  },
}
