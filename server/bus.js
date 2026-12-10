// Broadcast channel to WebSocket clients. Every event is a WS frame object ({ t: 'task', task }, ...).
import { EventEmitter } from 'node:events';

export function createBus() {
  const ee = new EventEmitter();
  ee.setMaxListeners(0);
  let seq = 0;
  return {
    get cursor() { return seq; },
    send(frame) { return ee.emit('frame', { ...frame, seq: ++seq }); },
    subscribe(fn) {
      ee.on('frame', fn);
      return () => ee.off('frame', fn);
    },
  };
}
