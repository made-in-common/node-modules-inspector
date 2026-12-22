import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  JsonParseStreamError,
  parseJsonStream,
  parseJsonStreamWithConcatArrays,
} from '../src/json-parse-stream'

describe('json-parse-stream', () => {
  it('parses single JSON objects via native JSON.parse fast path', async () => {
    const data = {
      a: 1,
      b: ['x', 'y'],
      nested: { ok: true },
    }
    const stream = Readable.from([
      JSON.stringify(data),
    ])
    const result = await parseJsonStream<typeof data>(stream)
    expect(result).toEqual(data)
  })

  it('handles empty streams', async () => {
    expect(await parseJsonStream(Readable.from(['   ']))).toBeUndefined()
    expect(await parseJsonStreamWithConcatArrays(Readable.from(['   ']), 'test')).toEqual([])
  })

  it('falls back to stream-json when stream exceeds maxNativeBytes', async () => {
    const payload = [
      { id: 1, name: 'alpha' },
      { id: 2, name: 'beta' },
    ]
    const json = JSON.stringify(payload)
    // Split across multiple chunks with a tiny native limit so mid-stream switch triggers
    const chunks = [
      json.slice(0, 12),
      json.slice(12, 24),
      json.slice(24),
    ]
    const result = await parseJsonStream<typeof payload>(Readable.from(chunks), 16)
    expect(result).toEqual(payload)

    const arrayResult = await parseJsonStreamWithConcatArrays<typeof payload[number]>(
      Readable.from(chunks),
      'test',
      16,
    )
    expect(arrayResult).toEqual(payload)
  })

  it('parses single JSON array via native fast path', async () => {
    const payload = [
      { name: 'a' },
      { name: 'b' },
    ]
    const result = await parseJsonStreamWithConcatArrays<typeof payload[number]>(
      Readable.from([
        JSON.stringify(payload),
      ]),
      'pnpm ls',
    )
    expect(result).toEqual(payload)
  })

  it('falls back to stream-json for concatenated JSON arrays', async () => {
    const raw = '[{"id":1},{"id":2}]\n[{"id":3}]'
    const result = await parseJsonStreamWithConcatArrays<{ id: number }>(
      Readable.from([raw]),
      'pnpm ls',
    )
    expect(result).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])
  })

  it('throws JsonParseStreamError for non-array JSON in both fast and streaming paths', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dirSpy = vi.spyOn(console, 'dir').mockImplementation(() => {})
    try {
      const errorPayload = {
        error: { message: 'Invalid string length' },
      }
      await expect(
        parseJsonStreamWithConcatArrays(Readable.from([
          JSON.stringify(errorPayload),
        ]), 'pnpm ls'),
      ).rejects.toMatchObject({
        name: 'Error',
        data: errorPayload,
      })

      await expect(
        parseJsonStreamWithConcatArrays(Readable.from([
          JSON.stringify(errorPayload),
        ]), 'pnpm ls', 8),
      ).rejects.toBeInstanceOf(JsonParseStreamError)
    }
    finally {
      errSpy.mockRestore()
      dirSpy.mockRestore()
    }
  })
})
