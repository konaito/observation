import type { Observation, SourceAdapter } from "../../src/core/types"

export type TestEnv = { TEST_TOKEN?: string }

export type TestBody = {
  delivery: string
  thing: string
  title: string
  state: string
  updatedAt: number
  actor?: string
  refs?: string[]
}

export type TestAccepted = { body: TestBody; raw: string }

export const TEST_ORIGIN = "test.body"

export function testAdapter(options: { id?: string; statesKeptOnTie?: readonly string[] } = {}): SourceAdapter<TestEnv, TestAccepted> {
  return {
    id: options.id ?? "test",
    statesKeptOnTie: options.statesKeptOnTie,
    async accept(request, env) {
      if (!env.TEST_TOKEN || request.headers.get("x-test-token") !== env.TEST_TOKEN) return { ok: false, rejection: { status: 401, body: { error: "bad token" } } }
      try {
        return { ok: true, value: { body: JSON.parse(request.body) as TestBody, raw: request.body } }
      } catch {
        return { ok: false, rejection: { status: 400, body: { error: "bad json" } } }
      }
    },
    normalize({ body, raw }): Observation {
      return {
        events: [
          {
            type: "test.thing.updated",
            dedupKey: body.delivery,
            resourceExternalId: body.thing,
            actor: body.actor ?? null,
            occurredAt: body.updatedAt,
            before: null,
            after: { title: body.title, state: body.state },
            payload: raw,
          },
        ],
        resources: [
          {
            type: "thing",
            externalId: body.thing,
            title: body.title,
            url: null,
            state: body.state,
            data: { thing: body.thing },
            createdAt: null,
            updatedAt: body.updatedAt,
            relationSets: body.refs === undefined ? undefined : [{ origin: TEST_ORIGIN, relations: body.refs.map((toId) => ({ toId, type: "refs" })) }],
          },
        ],
      }
    },
  }
}
