import http from 'node:http';
import {errorDetail} from './goal-errors.mjs';
import path from 'node:path';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile, mkdir, readdir, stat} from 'node:fs/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {atomicWrite} from './goal-platform.mjs';
import {createGoalLive, parseUnitStates} from './goal-console-live.mjs';
import {permitsBinding, readWriteBindings} from './goal-relay-allowlist.mjs';
import {isWriteMode, parseInstanceConfig, parseModelConfig, parseRelayConfig, publicConfig, stateDirectory, validateName} from './goal-instance-config.mjs';

const exec = promisify(execFile);
const WEB = fileURLToPath(new URL('../goal-console/', import.meta.url));
const ID = /^(?:legacy|[a-f0-9]{32})$/;
const SESSION = 'sweet_goal_console';
// The server-side session has no expiry. Use the largest broadly supported
// persistent-cookie lifetime and refresh it on every authenticated request;
// browsers that apply a shorter cap still receive a fresh cookie when opened.
const SESSION_MAX_AGE = 2147483647;
const HASH = value => createHash('sha256').update(value).digest();
const fail = (status, message) => { throw Object.assign(Error(message), {status}); };
const active = value => ['active', 'activating', 'reloading', 'deactivating'].includes(value);
const resource = { '/': ['index.html', 'text/html; charset=utf-8'], '/console.js': ['console.js', 'text/javascript; charset=utf-8'],
  '/console.css': ['console.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'], '/favicon.ico': ['favicon.ico', 'image/x-icon'] };
const readJSON = async (file, fallback) => {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};
const unitName = id => id === 'legacy' ? 'sweet-goal-agent.service' : `sweet-goal-agent@${id}.service`;

export const systemUnits = {
  async statusMany(ids) {
    if (!ids.length) return new Map();
    const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'show', ...ids.map(unitName),
      '-p', 'Id', '-p', 'ActiveState', '-p', 'SubState', '-p', 'UnitFileState', '-p', 'MainPID', '-p', 'NRestarts'],
    {timeout: 6000});
    const states = parseUnitStates(stdout);
    return new Map(ids.map(id => {
      const status = states.get(unitName(id));
      if (!status) fail(503, '无法读取进程状态');
      return [id, status];
    }));
  },
  async status(id) {
    const {stdout} = await exec('/usr/bin/systemctl', ['--user', 'show', unitName(id),
      '-p', 'ActiveState', '-p', 'SubState', '-p', 'UnitFileState', '-p', 'MainPID', '-p', 'NRestarts'],
    {timeout: 6000});
    const p = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    if (!p.ActiveState) fail(503, '无法读取进程状态');
    return {state: p.ActiveState, detail: p.SubState, enabled: ['enabled', 'enabled-runtime'].includes(p.UnitFileState),
      pid: Number(p.MainPID) || null, restarts: Number(p.NRestarts) || 0};
  },
  async control(id, action) {
    const command = action === 'start' ? 'enable' : 'disable';
    try {await exec('/usr/bin/systemctl', ['--user', command, '--now', unitName(id)], {timeout: 45000});}
    catch {fail(503, '系统未完成操作，请刷新进程状态');}
  },
};

export async function testRelayConnection(relay, fetcher = fetch) {
  const endpoint = relay.baseUrl + '/api/v1/device/' + encodeURIComponent(relay.deviceId) + '/status';
  try {
    const response = await fetcher(endpoint, {headers: {'X-AI-Key': relay.aiKey, Accept: 'application/json'},
      redirect: 'error', signal: AbortSignal.timeout(15000)});
    if (!response.ok) fail(422, '中转站返回 HTTP ' + response.status + '，请核对服务地址、设备 ID 和 AI Key');
    const data = (await response.json());
    if (data?.status !== 'ok' || !data.data || typeof data.data !== 'object' ||
        Array.isArray(data.data) || (data.data.device_id != null && data.data.device_id !== relay.deviceId)) fail(422, '中转站返回了无效的设备状态');
    return {online: data.data.offline === true ? false : data.data.offline === false ? true : null};
  } catch (error) {
    if (error.status === 422) throw error;
    fail(422, '无法连接中转站，请核对服务地址和网络后重试');
  }
}

async function providerRequest(url, model, method, body, fetcher = fetch) {
  try {
    const response = await fetcher(url, {method, headers: {Authorization: 'Bearer ' + model.apiKey,
      'Content-Type': 'application/json', Accept: 'application/json'}, redirect: 'error',
    signal: AbortSignal.timeout(method === 'GET' ? 18000 : 35000), ...(body ? {body: JSON.stringify(body)} : {})});
    if (!response.ok) fail(422, '模型服务返回 HTTP ' + response.status + '，请核对地址、Key 或模型名');
    return await response.json();
  } catch (error) {
    if (error.status === 422) throw error;
    fail(422, '无法连接模型服务，或服务未返回有效 JSON');
  }
}
export async function testModelConnection(model, fetcher) {
  const data = await providerRequest(model.baseUrl + '/chat/completions', model, 'POST', {
    model: model.model, messages: [{role: 'user', content: 'Reply OK only.'}], max_tokens: 2048, stream: false,
  }, fetcher);
  const choice = data?.choices?.[0];
  if (choice?.finish_reason === 'length' || typeof choice?.message?.content !== 'string' || !choice.message.content.trim()) {
    fail(422, '模型没有返回完整正文，原配置未更改');
  }
}
export async function listAvailableModels(model, fetcher) {
  const data = await providerRequest(model.baseUrl + '/models', model, 'GET', null, fetcher);
  const ids = (Array.isArray(data?.data) ? data.data : []).map(item => item?.id)
    .filter(id => typeof id === 'string' && id.trim() && id.length <= 128 && !/(image|audio|realtime|transcri|speech|tts)/i.test(id));
  if (!ids.length) fail(422, '服务未返回可用的对话模型，请核对服务地址和 Key。');
  return [...new Set(ids)].sort().slice(0, 500);
}

const PUBLIC_PREFIX = '/agent-console';
export function createGoalConsole({root, accessKey, units = systemUnits, probeRelay = testRelayConnection,
  probeModel = testModelConnection, modelsFor = listAvailableModels, publicHost}) {
  if (typeof accessKey !== 'string' || !/^[a-f0-9]{64}$/.test(accessKey)) throw Error('Invalid console access key');
  const keyHash = HASH(accessKey);
  const sessions = new Map();
  const sessionFile = path.join(root, 'console-sessions.json');
  let sessionStore = Promise.resolve();
  const loadSessions = async () => {
    const rows = await readJSON(sessionFile, []);
    if (!Array.isArray(rows)) fail(503, '登录状态存储格式无效');
    for (const row of rows.slice(-20)) {
      if (typeof row === 'string' && /^[a-f0-9]{64}$/.test(row)) sessions.set(row, true);
      else if (row && /^[a-f0-9]{64}$/.test(row.tokenHash)) sessions.set(row.tokenHash, true);
    }
  };
  const persistSessions = () => {
    const rows = [...sessions.keys()].slice(-20).map(tokenHash => ({tokenHash}));
    return sessionStore = sessionStore.catch(() => {}).then(() => atomicWrite(sessionFile, JSON.stringify(rows) + '\n'));
  };
  const sessionsReady = loadSessions();
  const registry = path.join(root, 'instances');
  const loadBindings = async () => {
    try {return await readWriteBindings(path.join(root, 'relay-write-bindings.json'));}
    catch {fail(503, '写入白名单暂时无法读取，不能启用写入权限');}
  };
  const permits = bindings => relay => permitsBinding(bindings, relay);
  const effectiveConfig = (config, bindings) => config.relay
    ? {...config, relay: {...config.relay, mode: permitsBinding(bindings, config.relay) ? 'write' : 'read'}} : config;
  const files = id => {
    if (!ID.test(id)) fail(404, 'Agent 不存在');
    const dir = id === 'legacy' ? root : path.join(registry, id);
    return {dir, entry: path.join(dir, id === 'legacy' ? 'console-agent.json' : 'instance.json'),
      config: path.join(dir, 'goal.json'), state: path.join(dir, 'state')};
  };
  const get = async id => {
    const info = files(id);
    const config = await readJSON(info.config, null);
    const meta = await readJSON(info.entry, id === 'legacy' ? {name: '默认决策 Agent'} : null);
    if (!config || !meta) fail(404, 'Agent 不存在');
    return {info, config, meta};
  };
  const ids = async () => {
    await mkdir(registry, {recursive: true, mode: 0o700});
    const names = (await readdir(registry, {withFileTypes: true})).filter(i => i.isDirectory() && /^[a-f0-9]{32}$/.test(i.name));
    const items = [];
    if ((await readJSON(files('legacy').config, null))) items.push('legacy');
    for (const item of names) if (await readJSON(files(item.name).entry, null)) items.push(item.name);
    return items;
  };
  const summaryCache = new Map();
  const cachedState = async (id, file) => {
    let index;
    try {
      const info = await stat(file);
      index = file + ':' + info.ino + ':' + info.size + ':' + info.mtimeMs;
    } catch (error) { if (error.code === 'ENOENT') { summaryCache.delete(id); return {}; } throw error; }
    const current = summaryCache.get(id);
    if (current?.index === index) return current.state;
    const {nextPeriodicAt, extraWake, runs} = await readJSON(file, {});
    const last = runs?.at(-1);
    const state = {nextPeriodicAt, extraWake, runs: last ? [Object.fromEntries(
      ['id', 'status', 'reason', 'startedAt', 'scheduledAt', 'finishedAt', 'stage'].map(key => [key, last[key]]))] : []};
    summaryCache.set(id, {index, state});
    return state;
  };
  const describe = async (id, detail = false, cachedSystem, bindings) => {
    const {info, config, meta} = await get(id);
    const settings = publicConfig(effectiveConfig(config, bindings ?? await loadBindings()));
    const system = cachedSystem ?? await units.status(id);
    const stateFile = path.join(stateDirectory(info.state, config.stateRevision), 'goal.json');
    const state = detail ? await readJSON(stateFile, {}) : await cachedState(id, stateFile);
    const runs = (state.runs ?? []).slice(-20).reverse();
    const brief = run => ({
      id: run.id, status: run.status === 'running' && !active(system.state) ? 'interrupted' : run.status,
      reason: run.reason, startedAt: run.startedAt, scheduledAt: run.scheduledAt, finishedAt: run.finishedAt, stage: run.stage,
    });
    return {id, name: meta.name, system, intervalMinutes: config.intervalMinutes,
      modelName: config.model.model, relayMode: settings.relay.mode,
      nextPeriodicAt: active(system.state) ? state.nextPeriodicAt ?? null : null,
      extraWake: active(system.state) ? state.extraWake ?? null : null,
      lastRun: runs.length ? brief(runs[0]) : null,
      ...(detail ? {config: settings, runs: runs.map(run => ({...brief(run), text: run.text ?? '',
        ...(run.error ? {error: errorDetail({code: run.error.kind, message: run.error.message}, run.error.stage,
          [config.model?.apiKey, config.relay?.aiKey, config.nightscout?.apiToken])} : {}),
        actions: (run.simulationActions ?? []).map(action => ({tool: action.tool, status: action.receipt?.status,
          operationId: action.receipt?.operationId}))}))} : {})};
  };
  // One writer serializes access, especially checking and enabling the only
  // writer allowed for a virtual device, including units enabled for reboot.
  let working = Promise.resolve();
  const exclusive = task => {
    const next = working.then(task);
    working = next.catch(() => {});
    return next;
  };
  const journalBlocked = async (info, relay, requireIndexed) => {
    const directory = path.join(info.state, 'action-journal');
    let names;
    try { names = await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    for (const name of names.filter(name => /^[a-f0-9]{64}$/.test(name))) {
      if (requireIndexed && names.includes(name + '.key')) continue;
      const record = await readJSON(path.join(directory, name), {});
      if (record.deviceId !== relay.deviceId || (record.identity && record.identity !== JSON.stringify([relay.baseUrl, relay.deviceId]))) continue;
      if (record.state !== 'receipt' || !['failed', 'succeeded'].includes(record.receipt?.status) ||
          record.receipt?.errorCode === 'execution_status_unknown') return true;
    }
    return false;
  };
  const reserveSimulator = async (id, config) => {
    if (!isWriteMode(config.relay)) return;
    const bindings = await loadBindings();
    if (await journalBlocked(files(id), config.relay, true)) fail(409, '此 Agent 的旧操作日志里有未核对回执，不能安全恢复写入');
    for (const other of await ids()) if (id !== other) {
      const {config: existing, meta, info} = await get(other);
      if (existing.relay && permitsBinding(bindings, existing.relay) && existing.relay.baseUrl === config.relay.baseUrl &&
          existing.relay.deviceId === config.relay.deviceId) {
        const status = await units.status(other);
        if (active(status.state) || status.enabled) fail(409, '此虚拟设备已有写入进程：' + meta.name);
      }
      if (await journalBlocked(info, config.relay, false)) fail(409, '已有待核对的操作，不能移交写入：' + meta.name);
    }
  };
  const persistConfig = async (id, config) => {
    const info = files(id);
    // A changed input gets a fresh decision session, not a fresh action journal.
    await mkdir(info.state, {recursive: true, mode: 0o700});
    config.stateRevision = randomBytes(16).toString('hex');
    await atomicWrite(info.config, JSON.stringify(config, null, 2) + '\n');
  };
  const listAgents = async () => {
    const current = await ids();
    const systems = await units.statusMany?.(current);
    const bindings = await loadBindings();
    return {agents: await Promise.all(current.map(id => describe(id, false, systems?.get(id), bindings)))};
  };
  const live = createGoalLive(listAgents);
  const failedLogins = new Map();
  return http.createServer({
    requestTimeout: 15000, headersTimeout: 8000, maxHeaderSize: 8192,
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    const send = (status, data) => {
      res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    const payload = async () => {
      if (req.headers['content-type'] !== 'application/json') fail(400, '需要 JSON 请求');
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 64 * 1024) fail(413, '配置过大'); }
      try { return JSON.parse(raw); } catch { fail(400, '请求格式无效'); }
    };
    try {
      const host = req.headers.host;
      const isPublic = Boolean(publicHost && host === publicHost);
      if ((!isPublic && !/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host ?? '')) ||
          (isPublic && req.headers['x-forwarded-proto'] !== 'https')) fail(403, '此工作台仅限受信任的 HTTPS 或本机转发入口');
      const origin = (isPublic ? 'https://' : 'http://') + host;
      const cookieName = isPublic ? '__Secure-' + SESSION : SESSION;
      const cookieAttrs = 'HttpOnly; SameSite=Strict; Path=' + (isPublic ? PUBLIC_PREFIX + '/; Secure' : '/');
      const method = req.method;
      const requestPath = new URL(req.url, origin).pathname;
      if (isPublic && !requestPath.startsWith(PUBLIC_PREFIX + '/')) fail(404, '路径不存在');
      const route = isPublic ? requestPath.slice(PUBLIC_PREFIX.length) : requestPath;
      if (method === 'GET' && Object.hasOwn(resource, route)) {
        const [file, type] = resource[route];
        const body = await readFile(path.join(WEB, file));
        res.writeHead(200, {'Content-Type': type});
        return res.end(body);
      }
      if (method !== 'GET' && (req.headers.origin !== origin || req.headers['x-sweet-console'] !== '1')) {
        fail(403, '请求来源无法验证');
      }
      const now = Date.now();
      await sessionsReady;
      const cookie = (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.split('=')[1];
      const sessionHash = cookie && HASH(cookie).toString('hex');
      if (method === 'POST' && route === '/api/login') {
        for (const [ip, record] of failedLogins) if (record.until <= now) failedLogins.delete(ip);
        const ip = isPublic ? String(req.headers['cf-connecting-ip'] ?? 'public').slice(0, 64) : 'local';
        const failed = failedLogins.get(ip) ?? {count: 0, until: now + 600000};
        if (failed.count >= 10) fail(429, '尝试次数过多，请稍后重试');
        const body = await payload();
        if (!timingSafeEqual(HASH(typeof body?.key === 'string' ? body.key.trim() : ''), keyHash)) {
          if (failedLogins.size >= 1024) failedLogins.delete(failedLogins.keys().next().value);
          failedLogins.set(ip, {...failed, count: failed.count + 1});
          fail(401, '访问密钥不正确');
        }
        failedLogins.delete(ip);
        if (sessions.size >= 20) sessions.delete(sessions.keys().next().value);
        const token = randomBytes(32).toString('hex');
        sessions.set(HASH(token).toString('hex'), true);
        await persistSessions();
        res.setHeader('Set-Cookie', `${cookieName}=${token}; ${cookieAttrs}; Max-Age=${SESSION_MAX_AGE}`);
        return send(200, {ok: true});
      }
      if (!sessions.has(sessionHash)) fail(401, '请登录工作台');
      res.setHeader('Set-Cookie', `${cookieName}=${cookie}; ${cookieAttrs}; Max-Age=${SESSION_MAX_AGE}`);
      if (method === 'POST' && route === '/api/logout') {
        sessions.delete(sessionHash);
        await persistSessions();
        res.setHeader('Set-Cookie', `${cookieName}=; ${cookieAttrs}; Max-Age=0`);
        return send(200, {ok: true});
      }
      if (method === 'GET' && route === '/api/agents/live') {
        if (!live.subscribe(res, () => sessions.has(sessionHash))) fail(503, '实时连接已满');
        return;
      }
      if (method === 'GET' && route === '/api/agents') return send(200, await listAgents());
      if (method === 'GET' && route === '/api/write-bindings') return send(200, {bindings: await loadBindings()});
      if (method === 'POST' && route === '/api/relay/test') {
        const relay = parseRelayConfig(await payload(), undefined, true, permits(await loadBindings()));
        if (!relay) fail(400, '请填写中转站配置');
        return send(200, {connection: await probeRelay(relay), mode: relay.mode});
      }
      if (method === 'POST' && ['/api/model/test', '/api/model/list'].includes(route)) {
        const list = route.endsWith('/list');
        const model = parseModelConfig(await payload(), undefined, {list});
        if (list) return send(200, {models: await modelsFor(model)});
        await probeModel(model);
        return send(200, {ok: true});
      }
      if (method === 'POST' && route === '/api/agents') {
        const body = await payload();
        const result = await exclusive(async () => {
          const name = validateName(body?.name);
          const id = randomBytes(16).toString('hex');
          const info = files(id);
          if ((await ids()).length >= 32) fail(409, '已达到 32 个 Agent 的管理上限');
          const config = parseInstanceConfig(body.config, undefined, {permits: permits(await loadBindings())});
          await probeModel(config.model);
          if (config.relay) await probeRelay(config.relay);
          await persistConfig(id, config);
          await atomicWrite(info.entry, JSON.stringify({name}));
          return describe(id, true);
        });
        return send(201, result);
      }
      const match = route.match(/^\/api\/agents\/([a-z0-9]+)(?:\/(name|config|relay|relay-test|model|model-test|model-list|start|stop))?$/);
      if (!match) fail(404, '路径不存在');
      const [, id, action] = match;
      if (method === 'GET' && !action) return send(200, await describe(id, true));
      if (method === 'PUT' && (action === 'name' || action === 'config')) {
        const body = await payload();
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          if (action === 'name') await atomicWrite(agent.info.entry, JSON.stringify({...agent.meta, name: validateName(body?.name)}));
          else {
            const system = await units.status(id);
            if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，再编辑配置');
            const bindings = await loadBindings();
            const original = effectiveConfig(agent.config, bindings);
            const config = parseInstanceConfig({...body, model: original.model, relay: original.relay ?
              {...original.relay, mode: original.relay.mode ?? 'write'} : {mode: 'none'}}, original,
              {allowEmptyModelKey: true, permits: permits(bindings)});
            await persistConfig(id, config);
          }
          return describe(id, true);
        }));
      }
      if (method === 'POST' && ['relay-test', 'model-test', 'model-list'].includes(action)) {
        const agent = await get(id);
        const body = await payload();
        if (action === 'relay-test') {
          const relay = parseRelayConfig(body, agent.config.relay, true, permits(await loadBindings()));
          if (!relay) fail(400, '请填写中转站配置');
          return send(200, {connection: await probeRelay(relay), mode: relay.mode});
        }
        const model = parseModelConfig(body, agent.config.model, {list: action === 'model-list'});
        if (action === 'model-list') return send(200, {models: await modelsFor(model)});
        await probeModel(model);
        return send(200, {ok: true});
      }
      if (action === 'model' && ['PUT', 'DELETE'].includes(method)) {
        const body = method === 'PUT' ? await payload() : null;
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          const system = await units.status(id);
          if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，再保存或清除模型配置');
          const model = body ? parseModelConfig(body, agent.config.model) : {...agent.config.model, apiKey: ''};
          if (body) await probeModel(model);
          if (JSON.stringify(model) !== JSON.stringify(agent.config.model)) await persistConfig(id, {...agent.config, model});
          return describe(id, true);
        }));
      }
      if (action === 'relay' && ['PUT', 'DELETE'].includes(method)) {
        const body = method === 'PUT' ? await payload() : null;
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          const system = await units.status(id);
          if (active(system.state) || system.enabled) fail(409, '请先暂停 Agent，等待本轮结束后再修改后台中转站');
          const relay = parseRelayConfig(body, agent.config.relay, true, permits(await loadBindings()));
          if (method === 'PUT' && !relay) fail(400, '请填写中转站配置');
          const connection = relay ? await probeRelay(relay) : null;
          // A connection failure leaves the saved endpoint and key untouched.
          await persistConfig(id, {...agent.config, relay});
          return {...await describe(id, true), connection};
        }));
      }
      if (method === 'POST' && ['start', 'stop'].includes(action)) {
        return send(200, await exclusive(async () => {
          const agent = await get(id);
          if (action === 'start') {
            if (!agent.config.model?.apiKey) fail(409, '请先保存模型配置');
            await reserveSimulator(id, effectiveConfig(agent.config, await loadBindings()));
          }
          await units.control(id, action);
          return describe(id, true);
        }));
      }
      fail(405, '请求方法不支持');
    } catch (error) {
      if (!res.headersSent && !res.destroyed) send(Number.isInteger(error.status) ? error.status : 500,
        {error: Number.isInteger(error.status) ? error.message : '工作台暂时无法读取或保存'});
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.umask(0o077);
  const [directory, port = '18449'] = process.argv.slice(2);
  const root = path.resolve(directory);
  const keyFile = path.join(root, 'console-key');
  if ((await stat(keyFile)).mode & 0o077) throw Error('Console key file must be private');
  const accessKey = (await readFile(keyFile, 'utf8')).trim();
  createGoalConsole({root, accessKey, publicHost: process.env.SWEET_CONSOLE_PUBLIC_HOST}).listen(Number(port), '127.0.0.1', () => console.log('Agent console ready'));
}
