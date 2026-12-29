// The files of the voice that this app's own server keeps (the listener, the speech detector, the reading voice).

/** Where they are. A server without them uses the browser's own recognition and voices. */
export const VOICE_FILES = '/voice-files/'

export async function getFile(url: string): Promise<ArrayBuffer> {
  const r = await fetch(url)
  // The app's own page comes back for an address that does not exist.
  if (!r.ok || /text\/html/.test(r.headers.get('content-type') ?? '')) throw new Error(`${url} is missing`)
  return r.arrayBuffer()
}

export async function unpack(b: ArrayBuffer): Promise<Uint8Array> {
  const h = new Uint8Array(b)
  if (h[0] !== 0x1f || h[1] !== 0x8b) return h // the browser unpacked it already
  return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
}

/** The speech detector's file, or null: the ear then goes by loudness. */
export function detectorFile(base: string): Promise<Uint8Array | null> {
  return getFile(`${base}silero_vad.onnx.gz`).then(unpack).catch(() => null)
}
