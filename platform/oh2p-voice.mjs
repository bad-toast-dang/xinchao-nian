import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const MAX_HISTORY_TURNS = 4;
const DEFAULT_IDLE_RESET_MS = 2 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_SYSTEM_PROMPT = '你是个人语音助手，用简洁、自然、口语化的中文回复，不输出 Markdown、链接或内部标签。';
const ACT_TAG_RE = /\[\[\s*act\s*:\s*(\{[\s\S]*?\})\s*\]\]/giu;
const STAGE_DIR_RE = /[（(][^（）()]{1,16}(?:点头|摇头|歪头|抬头|低头|转头|眨眼|微笑|轻笑|偷笑|撇嘴|挑眉|叹气|晃了晃|晃动|屏幕|脸颊|眼睛|害羞)[^（）()]{0,16}[）)]/gu;
const VALID_EMOTIONS = new Set([
  'neutral', 'happy', 'laughing', 'funny', 'sad', 'angry', 'crying', 'loving',
  'embarrassed', 'surprised', 'shocked', 'thinking', 'winking', 'cool',
  'relaxed', 'delicious', 'kissy', 'confident', 'sleepy', 'silly', 'confused',
]);
const VALID_POSES = new Set([
  'center', 'nod', 'shake', 'look_left', 'look_right', 'look_up', 'look_down', 'tilt_left', 'tilt_right',
]);

function clampInt(value, min, max, fallback = null) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function parseAndStripActionTag(rawText) {
  let emotion = null;
  const actions = [];
  const stripped = String(rawText ?? '').replace(ACT_TAG_RE, (_match, jsonStr) => {
    try {
      const obj = JSON.parse(jsonStr);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
      if (typeof obj.emotion === 'string' && VALID_EMOTIONS.has(obj.emotion.trim().toLowerCase())) {
        emotion = obj.emotion.trim().toLowerCase();
      }
      if (typeof obj.pose === 'string' && VALID_POSES.has(obj.pose.trim().toLowerCase())) {
        actions.push({ type: 'pose', pose: obj.pose.trim().toLowerCase() });
      }
      if (obj.neck && typeof obj.neck === 'object' && !Array.isArray(obj.neck)) {
        const yaw = clampInt(obj.neck.yaw, -90, 90, null);
        const pitch = clampInt(obj.neck.pitch, 5, 85, null);
        const durationMs = clampInt(obj.neck.duration_ms, 120, 5000, 450);
        if (yaw !== null || pitch !== null) {
          actions.push({
            type: 'neck',
            yaw: yaw ?? 0,
            pitch: pitch ?? 15,
            duration_ms: durationMs,
          });
        }
      }
      if (typeof obj.torque === 'boolean') {
        actions.push({ type: 'torque', on: obj.torque });
      }
      const volume = clampInt(obj.volume, 0, 100, null);
      if (volume !== null) {
        actions.push({ type: 'volume', volume });
      }
      const brightness = clampInt(obj.brightness, 0, 100, null);
      if (brightness !== null) {
        actions.push({ type: 'brightness', brightness });
      }
    } catch {
      // Malformed action JSON is dropped silently so TTS never reads it aloud.
    }
    return '';
  });

  const cleanText = stripped
    .replace(STAGE_DIR_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return { text: cleanText, emotion, actions };
}

const LIST_SCENES_RE = /^(?:请)?(?:列出|看看|查看|有哪些|有什么|查询)(?:一下)?(?:米家)?(?:的)?场景[。！!？?]*$/u;
const LIST_DEVICES_RE = /^(?:请)?(?:列出|看看|查看|有哪些|有什么|查询)(?:一下)?(?:米家)?(?:的)?设备(?:状态)?[。！!？?]*$/u;
const UNSUPPORTED_DIM_RE = /(?:亮度|色温|调暗|调亮|调到\s*\d+%|色相|颜色|rgb)/iu;
const POWER_ON_RE = /^(?:请|帮我)?(?:打开|开启|开一下|启动)\s*(.+?)[。！!？?]*$/u;
const POWER_OFF_RE = /^(?:请|帮我)?(?:关闭|关掉|关上|关一下|熄灭)\s*(.+?)[。！!？?]*$/u;
const RUN_SCENE_RE = /^(?:请|帮我)?(?:执行|运行|触发|开启|启动)(?:米家)?场景\s*[：:「“"]?(.+?)[」”"]?[。！!？?]*$/u;

function normalizeTarget(name) {
  return String(name ?? '').trim().toLowerCase().replace(/^["'“”「」]|["'“”「」]$/g, '').trim();
}

function itemLabel(item) {
  return String(item?.name ?? item?.title ?? item?.id ?? '').trim();
}

function matchByName(items, target) {
  const clean = normalizeTarget(target);
  if (!clean) return [];
  const exact = items.filter((item) => normalizeTarget(itemLabel(item)) === clean);
  if (exact.length) return exact;
  return items.filter((item) => normalizeTarget(itemLabel(item)).includes(clean));
}

export async function mijiaCommand(text, mijiaClient, { power = true, executeAction = null } = {}) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;

  const wantsSceneList = LIST_SCENES_RE.test(clean);
  const wantsDeviceList = LIST_DEVICES_RE.test(clean);
  const wantsRunScene = RUN_SCENE_RE.exec(clean);
  const wantsPowerOn = !wantsRunScene && POWER_ON_RE.exec(clean);
  const wantsPowerOff = !wantsRunScene && POWER_OFF_RE.exec(clean);

  const isMijiaIntent = wantsSceneList || wantsDeviceList || Boolean(wantsRunScene) ||
    ((wantsPowerOn || wantsPowerOff) && Boolean(mijiaClient));
  if (!isMijiaIntent) return null;

  if (!mijiaClient) {
    return { kind: 'unavailable', text: '当前未配置米家服务，暂时无法操作智能家居。' };
  }

  try {
    if (wantsSceneList) {
      const scenes = await mijiaClient.listScenes();
      if (!scenes.length) return { kind: 'scene', text: '当前没有查到可用的米家场景。' };
      const names = scenes.map(itemLabel).filter(Boolean).slice(0, 12);
      return { kind: 'scene', text: `当前米家场景有：${names.join('、')}。` };
    }

    if (wantsDeviceList || power === false) {
      const devices = await mijiaClient.listDevices();
      if (!devices.length) return { kind: 'device', text: '当前没有查到可用的米家设备。' };
      const summary = devices.slice(0, 12).map((d) => {
        const label = itemLabel(d);
        if (typeof d?.power === 'boolean') return `${label}${d.power ? '（开）' : '（关）'}`;
        return label;
      }).filter(Boolean);
      return { kind: 'device', text: `当前米家设备有：${summary.join('、')}。` };
    }

    if (UNSUPPORTED_DIM_RE.test(clean)) {
      return {
        kind: 'unavailable',
        text: '当前语音入口只支持开关设备和执行手动场景，暂不支持调亮度或色温。',
      };
    }

    if (wantsRunScene) {
      const sceneQuery = wantsRunScene[1].trim();
      const scenes = await mijiaClient.listScenes();
      const matches = matchByName(scenes, sceneQuery);
      if (matches.length === 0) {
        return { kind: 'clarify', text: `没有找到叫“${sceneQuery}”的米家场景，请确认名称后再试。` };
      }
      if (matches.length > 1) {
        const names = matches.map(itemLabel).filter(Boolean).slice(0, 5).join('、');
        return { kind: 'clarify', text: `找到多个相近的场景：${names}，请问你要执行哪一个？` };
      }
      const target = matches[0];
      const runFn = executeAction
        ? () => executeAction('scene', target, () => mijiaClient.runScene({ sceneId: target.id ?? target.scene_id, name: itemLabel(target) }))
        : () => mijiaClient.runScene({ sceneId: target.id ?? target.scene_id, name: itemLabel(target) });
      await runFn();
      return { kind: 'scene', text: `已接收场景指令，正在执行“${itemLabel(target)}”。` };
    }

    if (wantsPowerOn || wantsPowerOff) {
      const desiredPower = Boolean(wantsPowerOn);
      const deviceQuery = (wantsPowerOn?.[1] ?? wantsPowerOff?.[1] ?? '').trim();
      const devices = await mijiaClient.listDevices();
      const matches = matchByName(devices, deviceQuery);
      if (matches.length === 0) {
        return { kind: 'clarify', text: `没有找到“${deviceQuery}”，请问具体是哪一台米家设备？` };
      }
      if (matches.length > 1) {
        const names = matches.map(itemLabel).filter(Boolean).slice(0, 5).join('、');
        return { kind: 'clarify', text: `找到多个设备：${names}，请问你要${desiredPower ? '打开' : '关闭'}哪一个？` };
      }
      const target = matches[0];
      const ctrlFn = executeAction
        ? () => executeAction('device', target, () => mijiaClient.controlDevice({ deviceId: target.id ?? target.device_id, name: itemLabel(target), power: desiredPower }))
        : () => mijiaClient.controlDevice({ deviceId: target.id ?? target.device_id, name: itemLabel(target), power: desiredPower });
      await ctrlFn();
      return { kind: 'device', text: `已${desiredPower ? '打开' : '关闭'}${itemLabel(target)}。` };
    }
  } catch {
    return { kind: 'unavailable', text: '米家服务暂时不可用，未确认执行结果。' };
  }

  return null;
}

export async function loadPromptText({ promptFile = '', promptText = '' } = {}) {
  if (typeof promptText === 'string' && promptText.trim()) return promptText.trim();
  if (typeof promptFile === 'string' && promptFile.trim()) {
    const text = await readFile(promptFile.trim(), 'utf8');
    if (text.trim()) return text.trim();
  }
  return DEFAULT_SYSTEM_PROMPT;
}

export function createOh2pSessionFactory({
  gatewayUrl = '',
  provider = 'gemini',
  model = 'gemini-2.5-flash',
  promptFile = '',
  promptText = '',
  apiKey = '',
  routePrefix = '/speaker/',
  stackchanToken = '',
  mijiaClient = null,
  sendChat = null,
  fetchImpl = fetch,
  nowMs = () => Date.now(),
  idleResetMs = DEFAULT_IDLE_RESET_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  maxSessions = 64,
} = {}) {
  const sessions = new Map();
  let cachedPrompt = null;

  async function systemPrompt() {
    if (!cachedPrompt) cachedPrompt = await loadPromptText({ promptFile, promptText });
    return cachedPrompt;
  }

  function evictExpired(currentTime) {
    for (const [id, entry] of sessions) {
      if (currentTime - entry.lastActiveAt >= idleResetMs) {
        sessions.delete(id);
      }
    }
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function getOrCreateSession(sessionId) {
    const now = nowMs();
    evictExpired(now);
    const key = String(sessionId || 'default');
    const existing = sessions.get(key);
    if (existing && now - existing.lastActiveAt < idleResetMs) {
      existing.lastActiveAt = now;
      return existing;
    }
    const created = {
      id: key,
      gatewaySessionId: /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)
        ? key.toLowerCase()
        : randomUUID(),
      history: [],
      lastActiveAt: now,
      queue: Promise.resolve(),
    };
    sessions.set(key, created);
    return created;
  }

  async function defaultSendChat({ messages, session, turnId, signal }) {
    if (!gatewayUrl) {
      throw new Error('OH2P_VOICE_GATEWAY_URL is not configured');
    }
    const prefix = routePrefix.startsWith('/') ? routePrefix : `/${routePrefix}`;
    const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
    const base = gatewayUrl.replace(/\/+$/, '');
    const targetUrl = `${base}${normalizedPrefix}${provider}/v1/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      'X-Xinchao-Speaker-Session': session.gatewaySessionId,
    };
    if (normalizedPrefix === '/stackchan/') {
      if (stackchanToken) headers['X-StackChan-Token'] = stackchanToken;
      if (turnId) headers['X-StackChan-Turn-Id'] = turnId;
    }
    if (provider === 'deepseek' && apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, stream: false, messages }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      throw new Error(`Chat gateway HTTP ${response.status}`);
    }
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('Empty chat completion');
    }
    return content.trim();
  }

  function createSession(sessionId) {
    async function runTurn(userText, { turnId = '', power = true, executeMijia = null, structured = false } = {}) {
      const cleanText = String(userText ?? '').trim();
      if (!cleanText) {
        const empty = { kind: 'clarify', text: '我刚才没听清，可以再说一遍吗？' };
        return structured ? empty : empty.text;
      }

      const session = getOrCreateSession(sessionId);
      const execute = async () => {
        session.lastActiveAt = nowMs();

        const mijiaResult = await mijiaCommand(cleanText, mijiaClient, { power, executeAction: executeMijia });
        if (mijiaResult) {
          session.lastActiveAt = nowMs();
          return structured ? mijiaResult : mijiaResult.text;
        }

        const sys = await systemPrompt();
        const messages = [
          { role: 'system', content: sys },
          ...session.history,
          { role: 'user', content: cleanText },
        ];
        const signal = AbortSignal.timeout(requestTimeoutMs);
        const sender = sendChat ?? defaultSendChat;
        const replyText = await sender({
          messages,
          session,
          turnId: turnId || randomUUID(),
          provider,
          model,
          signal,
        });
        const parsed = parseAndStripActionTag(replyText);
        const cleanReply = parsed.text || (parsed.actions.length || parsed.emotion ? '好呀。' : '');
        if (!cleanReply) {
          throw new Error('Empty assistant reply');
        }
        session.history.push(
          { role: 'user', content: cleanText },
          { role: 'assistant', content: cleanReply },
        );
        while (session.history.length > MAX_HISTORY_TURNS * 2) {
          session.history.shift();
          session.history.shift();
        }
        session.lastActiveAt = nowMs();
        const result = {
          kind: 'chat',
          text: cleanReply,
          ...(parsed.emotion ? { emotion: parsed.emotion } : {}),
          ...(parsed.actions.length ? { actions: parsed.actions } : {}),
        };
        return structured ? result : result.text;
      };

      // Per-session mutual exclusion so rapid turns stay ordered.
      const chained = session.queue.then(execute, execute);
      session.queue = chained.catch(() => {});
      return chained;
    }

    return {
      reply: (text, options) => runTurn(text, { ...options, structured: false }),
      replyWithMeta: (text, options) => runTurn(text, { ...options, structured: true }),
      reset: () => { sessions.delete(String(sessionId || 'default')); },
      snapshotHistory: () => [...(sessions.get(String(sessionId || 'default'))?.history ?? [])],
    };
  }

  return {
    createSession,
    getSession: (sessionId) => sessions.get(String(sessionId || 'default')) ?? null,
    resetAll: () => sessions.clear(),
  };
}
