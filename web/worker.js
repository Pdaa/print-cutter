// Runs the engine off the page's main thread, so the view stays smooth while it works.
import { start } from './start.js?v=1.3.0';
let engine = null, queue = Promise.resolve();
const ready = start().then(e => { engine = e; postMessage({ ready: true }); }).catch(e => postMessage({ failed: String(e && e.message || e) }));
onmessage = ({ data }) => {
  if (data.cancel) { engine?.cancel(); return; }
  queue = queue.then(async () => {
    await ready;
    try {
      const value = await engine.handle(data.msg, text => postMessage({ id: data.id, progress: text }));
      const give = value.file ? [value.file.data.buffer] : [];
      postMessage({ id: data.id, value }, give);
    } catch (e) { postMessage({ id: data.id, error: String(e && e.message || e) }); }
  });
};
