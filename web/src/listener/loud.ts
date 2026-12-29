/** How loud a piece of sound is: 0 for silence, 1 for the loudest. */
export function loudness(pcm: Float32Array): number {
  let sum = 0
  for (const v of pcm) sum += v * v
  return pcm.length ? Math.sqrt(sum / pcm.length) : 0
}
