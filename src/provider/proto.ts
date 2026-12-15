/**
 * Minimal protobuf wire encoder/decoder — no dependencies.
 * Covers the Cascade protocol subset: varint, fixed32/64, length-delimited
 * (strings, bytes, embedded messages), repeated fields via repeated tags.
 */

export type Scalar = bigint | number | boolean
export type Bytes = Uint8Array
export type Message = Map<number, Array<Scalar | Bytes | Message>>

// ---------- encoding ----------

export function varint(v: number | bigint): Uint8Array {
  let n = BigInt(v)
  const out: number[] = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n !== 0n) b |= 0x80
    out.push(b)
  } while (n !== 0n)
  return new Uint8Array(out)
}

export function zigzag(v: number | bigint): bigint {
  const n = BigInt(v)
  return (n << 1n) ^ (n >> 63n)
}

export function tag(field: number, wire: number): Uint8Array {
  return varint((field << 3) | wire)
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0)
  const out = new Uint8Array(len)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

/** wire 0 — varint field */
export function fVarint(field: number, v: number | bigint): Uint8Array {
  return concat(tag(field, 0), varint(v))
}

/** wire 2 — length-delimited: string */
export function fString(field: number, s: string): Uint8Array {
  return fBytes(field, new TextEncoder().encode(s))
}

/** wire 2 — length-delimited: raw bytes */
export function fBytes(field: number, b: Uint8Array): Uint8Array {
  return concat(tag(field, 2), varint(b.length), b)
}

/** wire 2 — embedded message (takes an already-encoded body) */
export function fMessage(field: number, body: Uint8Array): Uint8Array {
  return fBytes(field, body)
}

/** wire 5 — 32-bit */
export function fFixed32(field: number, v: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, v, true)
  return concat(tag(field, 5), b)
}

/** wire 5 — float32 (Cascade pricing fields) */
export function fFloat32(field: number, v: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setFloat32(0, v, true)
  return concat(tag(field, 5), b)
}

/** wire 1 — 64-bit / float64 */
export function fFixed64(field: number, v: number | bigint): Uint8Array {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, BigInt(v), true)
  return concat(tag(field, 1), b)
}

// ---------- decoding ----------

export class Reader {
  pos = 0
  constructor(public buf: Uint8Array, public end = buf.length) {}

  varint(): bigint {
    let result = 0n, shift = 0n
    for (;;) {
      const b = this.buf[this.pos++]
      result |= BigInt(b & 0x7f) << shift
      if (!(b & 0x80)) return result
      shift += 7n
    }
  }

  /** tag → {field, wire} */
  readTag(): { field: number; wire: number } {
    const t = Number(this.varint())
    return { field: t >>> 3, wire: t & 7 }
  }

  bytes(): Uint8Array {
    const len = Number(this.varint())
    const out = this.buf.subarray(this.pos, this.pos + len)
    this.pos += len
    return out
  }

  string(): string {
    return new TextDecoder().decode(this.bytes())
  }

  fixed32(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos).getUint32(0, true)
    this.pos += 4
    return v
  }

  float32(): number {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos).getFloat32(0, true)
    this.pos += 4
    return v
  }

  fixed64(): bigint {
    const v = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos).getBigUint64(0, true)
    this.pos += 8
    return v
  }

  skip(wire: number): void {
    switch (wire) {
      case 0: this.varint(); break
      case 1: this.pos += 8; break
      case 2: this.pos += Number(this.varint()); break
      case 5: this.pos += 4; break
      default: throw new Error(`unknown wire type ${wire}`)
    }
  }

  get done(): boolean { return this.pos >= this.end }
}

/** Decode a whole message into field → values map. wire-2 stays raw bytes. */
export function decodeMessage(buf: Uint8Array): Message {
  const r = new Reader(buf)
  const msg: Message = new Map()
  while (!r.done) {
    const { field, wire } = r.readTag()
    let v: Scalar | Bytes
    switch (wire) {
      case 0: {
        const n = r.varint()
        v = n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n
        break
      }
      case 1: v = r.fixed64(); break
      case 2: v = r.bytes(); break
      case 5: v = r.fixed32(); break
      default: throw new Error(`unknown wire type ${wire} at field ${field}`)
    }
    const arr = msg.get(field) ?? []
    arr.push(v)
    msg.set(field, arr)
  }
  return msg
}

/** Decode a unary Connect/protobuf response body. */
export async function decodeResponseMessage(response: Response): Promise<Message> {
  return decodeMessage(new Uint8Array(await response.arrayBuffer()))
}

// ---------- convenience getters ----------

export function getScalar(msg: Message, field: number): Scalar | undefined {
  return msg.get(field)?.[0] as Scalar | undefined
}
export function getString(msg: Message, field: number): string | undefined {
  const v = msg.get(field)?.[0]
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : undefined
}
function getBytesList(msg: Message, field: number): Uint8Array[] {
  return (msg.get(field) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array)
}

export function getStrings(msg: Message, field: number): string[] {
  return getBytesList(msg, field).map((b) => new TextDecoder().decode(b))
}
export function getBytes(msg: Message, field: number): Uint8Array | undefined {
  const v = msg.get(field)?.[0]
  return v instanceof Uint8Array ? v : undefined
}
export function getSubMessage(msg: Message, field: number): Message | undefined {
  const b = getBytes(msg, field)
  return b ? decodeMessage(b) : undefined
}
export function getSubMessages(msg: Message, field: number): Message[] {
  return getBytesList(msg, field).map(decodeMessage)
}
