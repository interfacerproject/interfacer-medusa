import assert from "node:assert/strict"
import { test } from "node:test"
import { askVies } from "../modules/interfacer/vies"

type Call = { url: string; body: Record<string, unknown> }
function fakeFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  }) as unknown as typeof fetch
}

test("a valid number: the consultation number is kept, the request splits country and number", async () => {
  const calls: Call[] = []
  const answer = await askVies("DE123456789", "IT12345678901", {
    fetchImpl: fakeFetch(200, { valid: true, requestIdentifier: "WAPIAAAAZ1", countryCode: "DE" }, calls) })
  assert.deepEqual(answer, { valid: true, request_identifier: "WAPIAAAAZ1", status: "ok" })
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /\/check-vat-number$/)
  assert.deepEqual(calls[0].body, { countryCode: "DE", vatNumber: "123456789",
    requesterMemberStateCode: "IT", requesterNumber: "12345678901" })
})

test("without a requester only the number is sent", async () => {
  const calls: Call[] = []
  await askVies("IT12345678901", null, { fetchImpl: fakeFetch(200, { valid: true }, calls) })
  assert.deepEqual(calls[0].body, { countryCode: "IT", vatNumber: "12345678901" })
})

test("an invalid number is a definite answer", async () => {
  assert.deepEqual(await askVies("DE123456789", null, { fetchImpl: fakeFetch(200, { valid: false }) }),
    { valid: false, request_identifier: null, status: "ok" })
})

test("VIES errors are no answer, with their code", async () => {
  for (const code of ["MS_UNAVAILABLE", "INVALID_REQUESTER_INFO"]) {
    for (const status of [200, 400, 500]) {
      const answer = await askVies("DE123456789", "IT12345678901", {
        fetchImpl: fakeFetch(status, { actionSucceed: false, errorWrappers: [{ error: code }] }) })
      assert.deepEqual(answer, { valid: null, request_identifier: null, status: code })
    }
  }
  assert.deepEqual(await askVies("DE123456789", null, { fetchImpl: fakeFetch(503, "busy") }),
    { valid: null, request_identifier: null, status: "http_503" })
})

test("an unreachable or slow VIES is no answer, never an exception", async () => {
  const down = (async () => { throw new Error("ECONNREFUSED") }) as unknown as typeof fetch
  assert.deepEqual(await askVies("DE123456789", null, { fetchImpl: down }),
    { valid: null, request_identifier: null, status: "unreachable" })
  const hang = ((_u: string, init: RequestInit) => new Promise((_, reject) =>
    init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch
  assert.deepEqual(await askVies("DE123456789", null, { fetchImpl: hang, timeoutMs: 50 }),
    { valid: null, request_identifier: null, status: "unreachable" })
})

test("INTERFACER_VIES=off: no call, no answer", async () => {
  const calls: Call[] = []
  process.env.INTERFACER_VIES = "off"
  try {
    assert.deepEqual(await askVies("DE123456789", null, { fetchImpl: fakeFetch(200, { valid: true }, calls) }),
      { valid: null, request_identifier: null, status: "disabled" })
    assert.equal(calls.length, 0)
  } finally { delete process.env.INTERFACER_VIES }
})
