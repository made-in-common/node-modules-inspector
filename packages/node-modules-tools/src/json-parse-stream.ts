import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { parser as createParser } from 'stream-json'
import Assembler from 'stream-json/assembler.js'

const DEFAULT_NATIVE_PARSE_MAX_BYTES = 64 * 1024 * 1024

export class JsonParseStreamError extends Error {
  constructor(
    message: string,
    public data: any,
  ) {
    super(message)
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk))
    return chunk
  return typeof chunk === 'string'
    ? Buffer.from(chunk, 'utf-8')
    : Buffer.from(chunk as Uint8Array)
}

function createNonArrayError(sourceName: string, value: unknown): JsonParseStreamError {
  console.error(`Failed to parse JSON output from ${sourceName}`)
  // eslint-disable-next-line no-console
  console.dir(value, { depth: 3 })
  return new JsonParseStreamError(`Failed to parse JSON output from ${sourceName}`, value)
}

function parseSingleJsonWithStreamJson<T>(
  stream: NodeJS.ReadableStream,
  bufferedChunks: Buffer[] = [],
): Promise<T> {
  const assembler = new Assembler()
  const parser = createParser.asStream()

  return new Promise<T>((resolve, reject) => {
    parser.on('data', (chunk) => {
      // @ts-expect-error casting
      assembler[chunk.name]?.(chunk.value)
    })
    parser.on('error', reject)
    stream.on('error', reject)
    parser.on('end', () => {
      resolve(assembler.current as T)
    })
    for (const chunk of bufferedChunks)
      parser.write(chunk)
    stream.pipe(parser)
  })
}

function parseConcatArraysWithStreamJson<T>(
  stream: NodeJS.ReadableStream,
  sourceName: string,
  bufferedChunks: Buffer[] = [],
): Promise<T[]> {
  const assembler = new Assembler()
  const parser = createParser.asStream({ jsonStreaming: true })
  const values: T[] = []

  return new Promise<T[]>((resolve, reject) => {
    parser.on('data', (chunk) => {
      // @ts-expect-error casting
      assembler[chunk.name]?.(chunk.value)
      if (assembler.done) {
        if (!Array.isArray(assembler.current)) {
          reject(createNonArrayError(sourceName, assembler.current))
          parser.destroy()
          return
        }
        values.push(...assembler.current)
      }
    })
    parser.on('error', reject)
    stream.on('error', reject)
    parser.on('end', () => {
      resolve(values)
    })
    for (const chunk of bufferedChunks)
      parser.write(chunk)
    stream.pipe(parser)
  })
}

/**
 * Buffers chunks up to `maxNativeBytes` so typical payloads can use native
 * `JSON.parse`; switches to streaming `stream-json` mid-flight if exceeded.
 */
function bufferOrStream<T>(
  stream: NodeJS.ReadableStream,
  maxNativeBytes: number,
  parseBuffered: (buffer: Buffer) => Promise<T> | T,
  parseStreaming: (stream: NodeJS.ReadableStream, buffered: Buffer[]) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let chunks: Buffer[] = []
    let totalBytes = 0
    let switchedToStreaming = false

    const onEnd = () => {
      if (switchedToStreaming)
        return
      const buffer = Buffer.concat(chunks, totalBytes)
      chunks = []
      Promise.resolve().then(() => parseBuffered(buffer)).then(resolve, reject)
    }

    const onError = (err: Error) => {
      if (!switchedToStreaming)
        reject(err)
    }

    const onData = (rawChunk: unknown) => {
      const chunk = toBuffer(rawChunk)
      totalBytes += chunk.byteLength
      chunks.push(chunk)

      if (totalBytes > maxNativeBytes) {
        switchedToStreaming = true
        stream.off('data', onData)
        stream.off('end', onEnd)
        stream.off('error', onError)
        const buffered = chunks
        chunks = []
        parseStreaming(stream, buffered).then(resolve, reject)
      }
    }

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

export function parseJsonStream<T>(
  stream: NodeJS.ReadableStream,
  maxNativeBytes = DEFAULT_NATIVE_PARSE_MAX_BYTES,
): Promise<T> {
  return bufferOrStream<T>(
    stream,
    maxNativeBytes,
    (buffer) => {
      const text = buffer.toString('utf-8')
      if (!text.trim())
        return undefined as T
      return JSON.parse(text) as T
    },
    parseSingleJsonWithStreamJson,
  )
}

export function parseJsonStreamWithConcatArrays<T>(
  stream: NodeJS.ReadableStream,
  sourceName: string,
  maxNativeBytes = DEFAULT_NATIVE_PARSE_MAX_BYTES,
): Promise<T[]> {
  return bufferOrStream<T[]>(
    stream,
    maxNativeBytes,
    (buffer) => {
      const text = buffer.toString('utf-8')
      if (!text.trim())
        return []
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      }
      catch {
        // Fallback to stream-json for concatenated JSON arrays (e.g. `[...][...]`)
        return parseConcatArraysWithStreamJson<T>(Readable.from([buffer]), sourceName)
      }
      if (!Array.isArray(parsed))
        throw createNonArrayError(sourceName, parsed)
      return parsed as T[]
    },
    (s, buffered) => parseConcatArraysWithStreamJson<T>(s, sourceName, buffered),
  )
}
