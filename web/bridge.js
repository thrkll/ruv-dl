// fetch wrapper, requests run in a sandboxed iframe (fetcher.html)
// frameFetch() works like fetch(), pass it to ruvdl.js as fetchFn

const READY = 'ruv-dl-fetcher-ready';
const PORT = 'ruv-dl-port';

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

// Same errors as fetch(): AbortError for aborts, TypeError for everything else
// (offline, CORS refusal), which app.js shows as "could not reach RÚV"
function toError({ name, message }) {
  return name === 'AbortError' ? abortError() : new TypeError(message || 'Failed to fetch');
}

// Only what can cross a MessagePort: method, headers, a string body
function plainInit(init = {}) {
  const { method, headers, body, cache } = init;
  if (body != null && typeof body !== 'string') throw new TypeError('bridge: only string bodies are supported');
  return {
    ...(method && { method }),
    ...(headers && { headers: Object.fromEntries(new Headers(headers)) }),
    ...(body != null && { body }),
    ...(cache && { cache }),
  };
}

// A fetch() that asks the other end of `port` (fetcher.html) to do the fetching.
// Answers are real Response objects whose body is read chunk by chunk on demand.
export function portFetch(port) {
  const jobs = new Map();  // id -> { head: {resolve, reject}, pull: {resolve, reject}, controller }
  let nextId = 1;

  port.onmessage = ({ data }) => {
    const job = jobs.get(data?.id);
    if (!job) return;
    if (data.type === 'head') {
      job.head.resolve(data);
    } else if (data.type === 'chunk') {
      job.controller.enqueue(new Uint8Array(data.chunk));
      job.settlePull();
    } else if (data.type === 'end') {
      job.done();
      job.controller.close();
      job.settlePull();
    } else if (data.type === 'error') {
      job.done();
      const err = toError(data);
      job.head.reject(err);
      job.controller?.error(err);
      job.settlePull();
    }
  };
  port.start?.();

  return function fetchFn(url, init = {}) {
    const { signal } = init;
    if (signal?.aborted) return Promise.reject(abortError());
    const id = nextId++;
    const job = { controller: null, pullDone: null };
    job.settlePull = () => { job.pullDone?.(); job.pullDone = null; };
    job.done = () => {
      jobs.delete(id);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (!jobs.has(id)) return;
      job.done();
      port.postMessage({ type: 'abort', id });
      const err = abortError();
      job.head.reject(err);
      job.controller?.error(err);
      job.settlePull();
    };

    const head = new Promise((resolve, reject) => { job.head = { resolve, reject }; });
    let request;
    try {
      request = { type: 'fetch', id, url: String(url), init: plainInit(init) };
    } catch (err) {
      return Promise.reject(err);
    }
    jobs.set(id, job);
    signal?.addEventListener('abort', onAbort);
    port.postMessage(request);

    return head.then(({ status, statusText, headers, empty }) => {
      if (empty) {
        job.done();
        return new Response(null, { status, statusText, headers });
      }
      const body = new ReadableStream({
        start(controller) { job.controller = controller; },
        // One chunk per pull: the frame reads only as fast as the page takes it
        pull() {
          if (!jobs.has(id)) return;
          return new Promise(resolve => {
            job.pullDone = resolve;
            port.postMessage({ type: 'pull', id });
          });
        },
        cancel() {
          if (!jobs.has(id)) return;
          job.done();
          port.postMessage({ type: 'abort', id });
          job.settlePull();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status, statusText, headers });
    });
  };
}

// Adds the hidden frame to the page and returns a fetch() that goes through it.
// Requests made before the frame is ready wait for it. If it never gets ready
// (it should within a blink), the browser's own fetch() is used instead.
export function frameFetch(frameUrl, { timeout = 10_000, fallback = (...a) => fetch(...a) } = {}) {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.title = 'ruv-dl fetcher';
  frame.style.display = 'none';
  frame.src = frameUrl;

  const ready = new Promise(resolve => {
    const timer = setTimeout(() => {
      console.warn('ruv-dl: fetcher frame did not start, using fetch() directly');
      resolve(fallback);
    }, timeout);
    window.addEventListener('message', function onMessage(event) {
      if (event.source !== frame.contentWindow || event.data !== READY) return;
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
      const channel = new MessageChannel();
      // The frame has no origin to aim at, hence '*'; only the port is sent
      frame.contentWindow.postMessage(PORT, '*', [channel.port2]);
      resolve(portFetch(channel.port1));
    });
  });
  // Listening first, then loading, so the frame's first message is not missed
  document.body.append(frame);

  return async (url, init) => (await ready)(url, init);
}
