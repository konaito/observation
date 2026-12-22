export function resourceId(source: string, externalId: string): string {
  return `${source}:${externalId}`
}

export function sourceOfResourceId(id: string): string | undefined {
  const at = id.indexOf(":")
  return at > 0 ? id.slice(0, at) : undefined
}
