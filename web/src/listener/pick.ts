// Where this build listens in voice mode. A build made with VITE_LISTENER=server (our hosted app) sends the sound to its
// own listening service and holds none of the code of the listener that runs on the device; every other build listens on
// the device.
export const SERVER_LISTENS = import.meta.env?.VITE_LISTENER === 'server'

export const loadListener = () => (import.meta.env.VITE_LISTENER === 'server' ? import('../serverListener/listener.ts') : import('./listener.ts'))
