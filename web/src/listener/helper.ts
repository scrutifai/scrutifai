// One helper thread of the listener (threads.ts): the same program on the same memory, with a stack of its own. It
// does its share of every big step.
import type { HelperJob } from './threads.ts'

self.onmessage = (ev: MessageEvent<HelperJob>) => {
  const w = ev.data
  const env = {
    memory: w.memory,
    now: () => performance.now() / 1000,
    parallel_for: () => {
      throw new Error('a step inside a step')
    },
  }
  const x = new WebAssembly.Instance(w.module, { env }).exports as Record<string, WebAssembly.Global & ((...a: number[]) => void)>
  x.__stack_pointer.value = w.stackTop
  x.__wasm_init_tls(w.tls)
  self.postMessage('up')
  let seen = 0
  for (;;) {
    for (let k = 0; Atomics.load(w.ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(w.ctl, 0, seen)
    seen = Atomics.load(w.ctl, 0)
    const [, n, , , task, ctx] = w.ctl
    for (let i = Atomics.add(w.ctl, 2, 1); i < n; i = Atomics.add(w.ctl, 2, 1)) x.tinyasr_web_task(task, ctx, i)
    Atomics.add(w.ctl, 3, 1)
    Atomics.notify(w.ctl, 3)
  }
}
