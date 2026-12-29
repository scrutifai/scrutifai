// Silero VAD (github.com/snakers4/silero-vad, MIT): how likely it is that a piece of sound holds a voice. This runs its
// small network (16 kHz) from the weights in silero_vad.onnx, after TinyASR's src/vad.rs (GPL-3.0-or-later, so this
// file is too). No imports, so node --test can
// load this file.

const H = 128 // memory cells
const CTX = 64 // samples of the piece before that each piece is seen with
/** Samples in one piece (32 ms at 16 kHz). */
export const PIECE = 512

const LAYERS = [
  { from: 129, to: 128, stride: 1 },
  { from: 128, to: 64, stride: 2 },
  { from: 64, to: 64, stride: 2 },
  { from: 64, to: 128, stride: 1 },
]
const sigmoid = (v: number) => 1 / (1 + Math.exp(-v))

export class Silero {
  private basis: Float32Array // 258 x 256
  private convs: { w: Float32Array; b: Float32Array }[]
  private ih: Float32Array
  private hh: Float32Array
  private bias: Float32Array
  private outW: Float32Array
  private outB: number
  private h = new Float32Array(H)
  private c = new Float32Array(H)
  private before = new Float32Array(CTX)

  constructor(file: Uint8Array) {
    const all = weights(file)
    const prefix = all.has('16k/stft.forward_basis_buffer') ? '16k/' : 'If_0_then_branch__Inline_0__'
    const get = (name: string, n: number) => {
      const v = all.get(prefix + name)
      if (v?.length !== n) throw new Error(`the speech detector file is not the expected one (${name})`)
      return v
    }
    this.basis = get('stft.forward_basis_buffer', 258 * 256)
    this.convs = LAYERS.map((l, i) => ({ w: get(`encoder.${i}.reparam_conv.weight`, l.to * l.from * 3), b: get(`encoder.${i}.reparam_conv.bias`, l.to) }))
    this.ih = get('decoder.rnn.weight_ih', 4 * H * H)
    this.hh = get('decoder.rnn.weight_hh', 4 * H * H)
    const a = get('decoder.rnn.bias_ih', 4 * H)
    const b = get('decoder.rnn.bias_hh', 4 * H)
    this.bias = a.map((v, i) => v + b[i])
    this.outW = get('decoder.decoder.2.weight', H)
    this.outB = get('decoder.decoder.2.bias', 1)[0]
  }

  /** The next PIECE samples: 0 (no voice) to 1. */
  feed(x: Float32Array): number {
    const n = CTX + PIECE
    const a = new Float32Array(n + 64)
    a.set(this.before)
    a.set(x, CTX)
    for (let i = 0; i < 64; i++) a[n + i] = a[n - 2 - i]
    this.before = x.slice(PIECE - CTX)
    // How much of each pitch, in four moments: [channel][moment].
    let len = 4
    let y = new Float32Array(129 * len)
    for (let t = 0; t < len; t++) {
      for (let k = 0; k < 129; k++) {
        let re = 0
        let im = 0
        for (let i = 0; i < 256; i++) {
          re += this.basis[k * 256 + i] * a[t * 128 + i]
          im += this.basis[(129 + k) * 256 + i] * a[t * 128 + i]
        }
        y[k * len + t] = Math.sqrt(re * re + im * im)
      }
    }
    LAYERS.forEach(({ from, to, stride }, l) => {
      const { w, b } = this.convs[l]
      const outLen = Math.floor((len - 1) / stride) + 1
      const out = new Float32Array(to * outLen)
      for (let o = 0; o < to; o++) {
        for (let t = 0; t < outLen; t++) {
          let s = b[o]
          for (let j = 0; j < 3; j++) {
            const at = t * stride + j - 1
            if (at < 0 || at >= len) continue
            for (let i = 0; i < from; i++) s += w[(o * from + i) * 3 + j] * y[i * len + at]
          }
          out[o * outLen + t] = Math.max(0, s)
        }
      }
      y = out
      len = outLen
    })
    const g = new Float32Array(4 * H)
    for (let r = 0; r < 4 * H; r++) {
      let s = this.bias[r]
      for (let i = 0; i < H; i++) s += this.ih[r * H + i] * y[i] + this.hh[r * H + i] * this.h[i]
      g[r] = s
    }
    let z = this.outB
    for (let j = 0; j < H; j++) {
      this.c[j] = sigmoid(g[H + j]) * this.c[j] + sigmoid(g[j]) * Math.tanh(g[2 * H + j])
      this.h[j] = sigmoid(g[3 * H + j]) * Math.tanh(this.c[j])
      z += Math.max(0, this.h[j]) * this.outW[j]
    }
    return sigmoid(z)
  }
}

/** The numbers in an ONNX file, by name: its list of weights and its Constant nodes, also inside branches. */
export function weights(file: Uint8Array): Map<string, Float32Array> {
  const found = new Map<string, Float32Array>()
  const text = (b: Uint8Array) => new TextDecoder().decode(b)
  const tensor = (b: Uint8Array) => {
    let name = ''
    let raw: Uint8Array | null = null
    let type = 0
    for (const [n, v] of fields(b)) {
      if (n === 2 && typeof v === 'number') type = v
      if (n === 8 && typeof v !== 'number') name = text(v)
      if (n === 9 && typeof v !== 'number') raw = v
    }
    return { name, data: type === 1 && raw ? new Float32Array(raw.slice().buffer) : null }
  }
  const graph = (b: Uint8Array) => {
    for (const [n, v] of fields(b)) {
      if (typeof v === 'number') continue
      if (n === 5) {
        const t = tensor(v)
        if (t.data) found.set(t.name, t.data)
      } else if (n === 1) node(v)
    }
  }
  const node = (b: Uint8Array) => {
    let output = ''
    for (const [n, v] of fields(b)) if (n === 2 && typeof v !== 'number') output = text(v)
    for (const [n, v] of fields(b)) {
      if (n !== 5 || typeof v === 'number') continue
      for (const [k, a] of fields(v)) {
        if (typeof a === 'number') continue
        if (k === 5) {
          const t = tensor(a)
          if (t.data) found.set(output, t.data)
        } else if (k === 6) graph(a)
      }
    }
  }
  for (const [n, v] of fields(file)) if (n === 7 && typeof v !== 'number') graph(v)
  return found
}

function* fields(b: Uint8Array): Generator<[number, number | Uint8Array]> {
  let p = 0
  const varint = () => {
    let v = 0
    for (let m = 1; p < b.length; m *= 128) {
      const x = b[p++]
      v += (x & 127) * m
      if (x < 128) break
    }
    return v
  }
  while (p < b.length) {
    const key = varint()
    const kind = key & 7
    if (kind === 0) yield [key >>> 3, varint()]
    else if (kind === 2) {
      const n = varint()
      yield [key >>> 3, b.subarray(p, (p += n))]
    } else p += kind === 1 ? 8 : 4
  }
}
