// Starts the listener's program (TinyASR, GPL-3.0) on one thread or on several. Several need a page that is
// "cross-origin isolated" (two headers from the server). The way the threads share a step follows TinyASR's own page.

export interface Program {
  exports: WebAssembly.Exports
  memory: WebAssembly.Memory
  threads: number
  close(): void
}

export interface HelperJob {
  module: WebAssembly.Module
  memory: WebAssembly.Memory
  ctl: Int32Array // step, parts, next part, helpers done, task, its data
  stackTop: number
  tls: number
  spin: number
}

const now = () => performance.now() / 1000
const SPIN = 2000 // looks before sleeping: the next step usually comes at once
const STACK = 1 << 20

export function oneThread(module: WebAssembly.Module): Program {
  const exports = new WebAssembly.Instance(module, { env: { now } }).exports
  return { exports, memory: exports.memory as WebAssembly.Memory, threads: 1, close: () => {} }
}

/** `module` must be the build for threads (tinyasr-mt*.wasm). */
export async function manyThreads(module: WebAssembly.Module, threads: number, helper: () => Worker): Promise<Program> {
  const memory = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true })
  const ctl = new Int32Array(new SharedArrayBuffer(64))
  const helpers: Worker[] = []
  const parallel_for = (n: number, task: number, ctx: number) => {
    ctl[1] = n
    ctl[4] = task
    ctl[5] = ctx
    Atomics.store(ctl, 2, 0)
    Atomics.store(ctl, 3, 0)
    Atomics.add(ctl, 0, 1)
    Atomics.notify(ctl, 0)
    for (let i = Atomics.add(ctl, 2, 1); i < n; i = Atomics.add(ctl, 2, 1)) x.tinyasr_web_task(task, ctx, i)
    // Every helper reports each step, so none still uses this step's data afterwards.
    for (let k = 0, done = 0; (done = Atomics.load(ctl, 3)) < helpers.length; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1)
  }
  const exports = new WebAssembly.Instance(module, { env: { memory, now, parallel_for } }).exports
  const x = exports as unknown as { tinyasr_alloc(n: number): number; tinyasr_web_task(t: number, c: number, i: number): void; __tls_size: WebAssembly.Global }
  const close = () => helpers.forEach((w) => w.terminate())
  try {
    await Promise.all(
      Array.from({ length: threads - 1 }, () => {
        const w = helper()
        helpers.push(w)
        return new Promise<void>((resolve, reject) => {
          const late = setTimeout(() => reject(new Error('a helper did not start')), 10000)
          w.onerror = () => reject(new Error('a helper did not start'))
          w.onmessage = () => {
            clearTimeout(late)
            resolve()
          }
          const job: HelperJob = { module, memory, ctl, stackTop: x.tinyasr_alloc(STACK) + STACK, tls: x.tinyasr_alloc(x.__tls_size.value as number), spin: SPIN }
          w.postMessage(job)
        })
      }),
    )
  } catch (e) {
    close()
    throw e
  }
  return { exports, memory, threads, close }
}
