/** Authenticated SSE. Read the system once for all connected browsers. */
export function createGoalLive(snapshot, {interval = 900} = {}) {
  const clients = new Set();
  let timer, sampling = false, lastHeartbeat = 0;

  function disconnect(client) {
    clients.delete(client);
    if (!clients.size) { clearInterval(timer); timer = undefined; }
  }
  function write(client, data) {
    if (client.response.destroyed || !client.response.write(data)) {
      disconnect(client);
      client.response.destroy();
      return false;
    }
    return true;
  }
  async function sample() {
    if (sampling) return;
    for (const client of clients) if (!client.isAuthorized()) {
      write(client, 'event: signed-out\ndata: {}\n\n');
      client.response.end();
      disconnect(client);
    }
    if (!clients.size) return;
    sampling = true;
    try {
      const current = JSON.stringify(await snapshot());
      const now = Date.now();
      const heartbeat = now - lastHeartbeat >= 10000;
      for (const client of clients) {
        if (!client.isAuthorized()) continue;
        const changed = client.previous !== current;
        if (changed) {
          if (write(client, 'event: agents\ndata: ' + current + '\n\n')) client.previous = current;
        } else if (heartbeat) write(client, ': heartbeat\n\n');
      }
      if (heartbeat) lastHeartbeat = now;
    } catch {
      for (const client of clients) if (client.previous !== null && client.isAuthorized()) {
        if (write(client, 'event: delayed\ndata: {}\n\n')) client.previous = null;
      }
    } finally { sampling = false; }
  }
  return {
    subscribe(response, isAuthorized) {
      if (clients.size >= 32) return false;
      response.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no'});
      response.flushHeaders();
      const client = {response, isAuthorized};
      clients.add(client);
      response.once('close', () => disconnect(client));
      write(client, 'retry: 1000\n\n');
      if (clients.size && !timer) {
        timer = setInterval(() => void sample(), interval);
        timer.unref();
      }
      void sample();
      return true;
    },
  };
}

/** Keep the deployed interface usable when no templated goals exist yet. */
export function parseUnitStates(text) {
  return new Map(text.trim().split(/\n\s*\n/).flatMap(block => {
    const properties = Object.fromEntries(block.split('\n').flatMap(line => {
      const at = line.indexOf('=');
      return at < 0 ? [] : [[line.slice(0, at), line.slice(at + 1)]];
    }));
    if (!properties.Id || !properties.ActiveState) return [];
    return [[properties.Id, {state: properties.ActiveState, detail: properties.SubState,
      enabled: ['enabled', 'enabled-runtime'].includes(properties.UnitFileState),
      pid: Number(properties.MainPID) || null, restarts: Number(properties.NRestarts) || 0}]];
  }));
}
