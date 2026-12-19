import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { importantMemory } from './aru-chat-memory.mjs';

const CONFIRMATION_TTL_MS = 60_000;
const LEDGER_MAX_ENTRIES = 512;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;

const EXPLICIT_SAVE_PREFIX = /^(?:请(?:你)?|麻烦(?:你)?|帮我)?\s*(?:记住|记下|记一下|存一下)(?:这件事|一点)?(?:[：:,，]\s*|\s*)(.+)$/u;
const CORRECTION_PATTERNS = [
  /^(?:请|麻烦|帮我)?把(?:刚才记的|之前记的|我记的|那条)?(.+?)改成(.+)$/u,
  /^(?:请|麻烦|帮我)?把(?:刚才记的|之前记的|我记的|那条)?(.+?)改(?:为|成)(.+)$/u,
  /^(?:请|麻烦|帮我)?把(?:刚才记的|之前记的|我记的|那条)?(.+?)更正(?:成|为)(.+)$/u,
];
const CONFIRM_RE = /^(?:确认|确定|好(?:的|呀|啊)?|对(?:的)?|是(?:的)?|没错|就这样|改吧|就这么改)[。！!，,\s]*$/u;
const CANCEL_RE = /^(?:取消|算了|不用了|不要改了|不改了|别改了|不是)[。！!，,\s]*$/u;
const CREDENTIAL_GUARD = /密码|口令|验证码|令牌|密钥|手机号|电话号码|银行卡|信用卡|身份证|助记词|\b(?:password|passcode|api[_ -]?key|token|secret|otp)\b/iu;
const NEGATED_OR_HYPOTHETICAL = /(?:别记|不要记|不用记|别保存|不要保存|假如|如果|假设|万一|开玩笑|举个例子)/u;

function cleanClause(text) {
  return String(text ?? '').trim().replace(/[。.!！,，；;:：]+$/u, '').trim();
}

export function detectMemoryCorrectionIntent(text) {
  const clean = cleanClause(text);
  if (!clean) return null;
  for (const pattern of CORRECTION_PATTERNS) {
    const match = pattern.exec(clean);
    if (!match) continue;
    const rawTarget = cleanClause(match[1]);
    const rawReplacement = cleanClause(match[2]);
    if (!rawTarget || !rawReplacement || CREDENTIAL_GUARD.test(rawTarget) || CREDENTIAL_GUARD.test(rawReplacement)) {
      return { ambiguous: true, reason: 'unsafe_or_incomplete', rawTarget, rawReplacement };
    }
    return { target: rawTarget, replacement: rawReplacement, ambiguous: false };
  }
  return null;
}

export function detectMemorySaveIntent(text) {
  const clean = cleanClause(text);
  if (!clean) return null;
  const match = EXPLICIT_SAVE_PREFIX.exec(clean);
  if (!match) return null;
  const fact = cleanClause(match[1]);
  if (!fact || NEGATED_OR_HYPOTHETICAL.test(clean) || CREDENTIAL_GUARD.test(clean)) {
    return { rejected: true, reason: 'guard_rejected' };
  }
  const candidate = importantMemory(clean, '好的，我记住了。');
  if (!candidate) {
    return { rejected: true, reason: 'ambiguous_or_unsuitable', fact };
  }
  return { rejected: false, fact, candidate };
}

export function extractUniqueReplacement(fullContent, targetQuery, replacement) {
  const content = String(fullContent ?? '');
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  // Direct exact target match inside full bucket content.
  if (content.includes(targetQuery)) {
    const count = content.split(targetQuery).length - 1;
    if (count === 1) {
      return { ok: true, oldSnippet: targetQuery, newSnippet: replacement };
    }
    return { ok: false, reason: 'multiple_occurrences' };
  }

  // Try matching a line containing the topic/descriptor (e.g. "测试茶饮是桂花乌龙" or "蓝色").
  const matchingLines = lines.filter((line) => line.includes(targetQuery));
  if (matchingLines.length === 1) {
    const line = matchingLines[0];
    // Anchor after targetQuery (e.g. "测试书签是蓝色的" -> replace only "蓝色的" with "绿色的").
    const idx = line.indexOf(targetQuery);
    const tail = line.slice(idx + targetQuery.length);
    const sepMatch = /^(.*?(?:是|为|：|:)\s*)(.+)$/.exec(tail);
    if (sepMatch && sepMatch[2] && !sepMatch[2].includes(replacement)) {
      const updatedLine = line.slice(0, idx + targetQuery.length) + sepMatch[1] + replacement;
      if (content.split(line).length - 1 === 1) {
        return { ok: true, oldSnippet: line, newSnippet: updatedLine };
      }
    }
    return { ok: false, reason: 'ambiguous_target_line' };
  }
  if (matchingLines.length > 1) {
    return { ok: false, reason: 'multiple_occurrences' };
  }
  return { ok: false, reason: 'snippet_not_found' };
}

export function createActionLedger({ filePath = '', nowMs = () => Date.now() } = {}) {
  let entries = new Map();
  let loaded = false;
  let writeChain = Promise.resolve();

  async function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    if (!filePath) return;
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const cutoff = nowMs() - LEDGER_TTL_MS;
      entries = new Map(
        Object.entries(parsed).filter(([, v]) => v && Number.isFinite(v.at) && v.at >= cutoff).slice(-LEDGER_MAX_ENTRIES),
      );
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function persist() {
    if (!filePath) return;
    const cutoff = nowMs() - LEDGER_TTL_MS;
    for (const [key, item] of entries) {
      if (entries.size > LEDGER_MAX_ENTRIES || item.at < cutoff) entries.delete(key);
      else break;
    }
    const payload = JSON.stringify(Object.fromEntries(entries));
    writeChain = writeChain.catch(() => {}).then(async () => {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath + '.next', payload, { mode: 0o600 });
      await rename(filePath + '.next', filePath);
    });
    return writeChain;
  }

  return {
    async get(key) {
      await ensureLoaded();
      return entries.get(key) ?? null;
    },
    async markPending(key, meta = {}) {
      await ensureLoaded();
      const record = { status: 'pending', at: nowMs(), ...meta };
      entries.set(key, record);
      await persist();
      return record;
    },
    async markCompleted(key, result, meta = {}) {
      await ensureLoaded();
      const record = { status: 'completed', at: nowMs(), result, ...meta };
      entries.set(key, record);
      await persist();
      return record;
    },
    async markFailed(key, errorMessage, meta = {}) {
      await ensureLoaded();
      const record = { status: 'failed', at: nowMs(), error: errorMessage, ...meta };
      entries.set(key, record);
      await persist();
      return record;
    },
  };
}

export function createStackChanMemoryManager({
  xinchaoBase = '',
  serviceToken = '',
  memoryWriteEnabled = true,
  ledger = null,
  fetchImpl = fetch,
  nowMs = () => Date.now(),
} = {}) {
  const pendingConfirmations = new Map();
  const actionLedger = ledger ?? createActionLedger({ nowMs });

  async function callXinchaoJson(path, { method = 'GET', body = undefined, timeoutMs = 12_000 } = {}) {
    if (!xinchaoBase || !serviceToken) {
      throw new Error('xinchao memory service not configured');
    }
    const base = xinchaoBase.replace(/\/+$/, '');
    const headers = {
      Authorization: 'Bearer ' + serviceToken,
      Accept: 'application/json, text/event-stream',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Xinchao HTTP ${response.status}`);
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async function callMcpTool(name, args) {
    const reply = await callXinchaoJson('/mcp', {
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name, arguments: args },
      },
      timeoutMs: 20_000,
    });
    if (reply?.error || reply?.result?.isError) {
      const msg = reply?.error?.message || reply?.result?.content?.[0]?.text || 'mcp_tool_error';
      throw new Error(msg);
    }
    const text = (reply?.result?.content ?? [])
      .filter((p) => p?.type === 'text')
      .map((p) => p.text)
      .join('\n')
      .trim();
    return text;
  }

  function getActiveConfirmation(sessionId) {
    const entry = pendingConfirmations.get(sessionId);
    if (!entry) return null;
    if (nowMs() - entry.createdAt > CONFIRMATION_TTL_MS) {
      pendingConfirmations.delete(sessionId);
      return null;
    }
    return entry;
  }

  function clearSessionConfirmation(sessionId) {
    pendingConfirmations.delete(sessionId);
  }

  async function handleTurn({ sessionId, turnId, text }) {
    const clean = String(text ?? '').trim();
    const pending = getActiveConfirmation(sessionId);

    // 1. Check pending confirmation / cancellation in the same session.
    if (pending) {
      if (CANCEL_RE.test(clean)) {
        pendingConfirmations.delete(sessionId);
        return { kind: 'chat', text: '好的，已经取消这次记忆修改。' };
      }
      if (CONFIRM_RE.test(clean)) {
        if (!memoryWriteEnabled) {
          pendingConfirmations.delete(sessionId);
          return { kind: 'unavailable', text: '当前未开启记忆写入开关，无法更新记忆。' };
        }
        const ledgerKey = `trace:${sessionId}:${turnId}`;
        const existing = await actionLedger.get(ledgerKey);
        if (existing?.status === 'completed') return existing.result;
        if (existing?.status === 'pending') {
          const check = await callXinchaoJson(`/v1/hook-bucket/${encodeURIComponent(pending.bucketId)}`).catch(() => null);
          if (check?.content?.includes(pending.newSnippet) && !check?.content?.includes(pending.oldSnippet)) {
            const verified = { kind: 'memory_updated', text: `好，已经把记忆改成“${pending.newSnippet}”。` };
            await actionLedger.markCompleted(ledgerKey, verified);
            pendingConfirmations.delete(sessionId);
            return verified;
          }
          return { kind: 'unavailable', text: '上次记忆修改结果暂未确认，请先核实后再试。' };
        }

        await actionLedger.markPending(ledgerKey, { bucketId: pending.bucketId });
        try {
          const receipt = await callMcpTool('trace', {
            bucket_id: pending.bucketId,
            old_snippet: pending.oldSnippet,
            new_snippet: pending.newSnippet,
            expected_digest: pending.digest,
            version_summary: `语音更正：${pending.oldSnippet} -> ${pending.newSnippet}`,
          });
          pendingConfirmations.delete(sessionId);
          if (/\[CONFLICT\]/.test(receipt)) {
            const conflictResult = { kind: 'clarify', text: '这条记忆刚被另一端改过，需要请你重新确认修改。' };
            await actionLedger.markFailed(ledgerKey, 'conflict');
            return conflictResult;
          }
          if (!/^已条件更新记忆桶/.test(receipt)) {
            await actionLedger.markFailed(ledgerKey, receipt || 'trace_rejected');
            return { kind: 'unavailable', text: '这次修改没有写入成功，原来的记忆保持不变。' };
          }
          const verifiedBucket = await callXinchaoJson(`/v1/hook-bucket/${encodeURIComponent(pending.bucketId)}`).catch(() => null);
          if (verifiedBucket && !String(verifiedBucket.content ?? '').includes(pending.newSnippet)) {
            await actionLedger.markFailed(ledgerKey, 'post_verify_missing');
            return { kind: 'unavailable', text: '记忆更新后核验未通过，请稍后再试。' };
          }
          const okResult = { kind: 'memory_updated', text: `好，已经把记忆改成“${pending.newSnippet}”。` };
          await actionLedger.markCompleted(ledgerKey, okResult);
          return okResult;
        } catch (error) {
          await actionLedger.markFailed(ledgerKey, error.message);
          return { kind: 'unavailable', text: '记忆更新服务暂时不可用，原记录没有改动。' };
        }
      }
      // Any unrelated utterance expires the unconfirmed diff.
      pendingConfirmations.delete(sessionId);
    }

    // 2. Explicit correction request (handled separately from importantMemory).
    const correction = detectMemoryCorrectionIntent(clean);
    if (correction) {
      if (!memoryWriteEnabled) {
        return { kind: 'unavailable', text: '当前未开启记忆写入开关，暂时不能修改记忆。' };
      }
      if (correction.ambiguous) {
        return { kind: 'clarify', text: '没太听清要把哪条记忆改成什么，请说具体一点。' };
      }
      try {
        const recall = await callXinchaoJson('/v1/hook-recall', {
          method: 'POST',
          body: { query: correction.target },
        });
        const matches = Array.isArray(recall?.matches) ? recall.matches : [];
        if (matches.length === 0) {
          return { kind: 'clarify', text: `没有找到和“${correction.target}”对应的记忆，能再说具体一点吗？` };
        }
        if (matches.length > 1) {
          return { kind: 'clarify', text: `找到多条和“${correction.target}”相关的记忆，请告诉我更准确的那一条。` };
        }
        const bucketId = matches[0].id;
        const full = await callXinchaoJson(`/v1/hook-bucket/${encodeURIComponent(bucketId)}`);
        if (!full?.editable) {
          return { kind: 'unavailable', text: '这条记忆处于固定或保护状态，语音端不提供直接修改。' };
        }
        const diff = extractUniqueReplacement(full.content, correction.target, correction.replacement);
        if (!diff.ok) {
          return { kind: 'clarify', text: '这条记忆里存在多处相近内容或不够明确，请说明完整要改的句子。' };
        }
        pendingConfirmations.set(sessionId, {
          createdAt: nowMs(),
          bucketId,
          digest: full.digest,
          oldSnippet: diff.oldSnippet,
          newSnippet: diff.newSnippet,
        });
        return {
          kind: 'clarify',
          text: `要把记忆里的“${diff.oldSnippet}”改成“${diff.newSnippet}”吗？确认的话请说“确认”。`,
        };
      } catch {
        return { kind: 'unavailable', text: '暂时查不到需要修改的原记忆，请稍后再试。' };
      }
    }

    // 3. Explicit save request ("记住，...").
    const saveIntent = detectMemorySaveIntent(clean);
    if (saveIntent) {
      if (saveIntent.rejected) {
        if (saveIntent.reason === 'guard_rejected') {
          return { kind: 'chat', text: '好，敏感或假设类信息我不会记入长期记忆。' };
        }
        return { kind: 'clarify', text: '你希望我记住的具体内容我还不太确定，可以完整再说一遍吗？' };
      }
      if (!memoryWriteEnabled) {
        return { kind: 'unavailable', text: '当前未开启记忆写入开关，这条内容暂未保存。' };
      }
      const ledgerKey = `hold:${sessionId}:${turnId}`;
      const existing = await actionLedger.get(ledgerKey);
      if (existing?.status === 'completed') return existing.result;
      if (existing?.status === 'pending') {
        const recalled = await callXinchaoJson('/v1/hook-recall', {
          method: 'POST',
          body: { query: saveIntent.fact },
        }).catch(() => null);
        if (recalled?.matches?.some((m) => String(m.text ?? '').includes(saveIntent.fact))) {
          const verified = { kind: 'memory_saved', text: `好，我记住了：${saveIntent.fact}。` };
          await actionLedger.markCompleted(ledgerKey, verified);
          return verified;
        }
        return { kind: 'unavailable', text: '上次保存结果暂未确认，没有重复写入。' };
      }

      await actionLedger.markPending(ledgerKey, { fact: saveIntent.fact });
      try {
        const receipt = await callMcpTool('hold', {
          content: saveIntent.candidate.content,
          tags: saveIntent.candidate.tags,
          meaning: saveIntent.candidate.meaning,
          importance: saveIntent.candidate.importance,
          source: 'stackchan',
          auto: false,
        });
        if (!/(?:新建|合并)→/.test(receipt)) {
          await actionLedger.markFailed(ledgerKey, receipt || 'hold_declined');
          return { kind: 'unavailable', text: '记忆没有落盘成功，我还没有记下来。' };
        }
        const okResult = { kind: 'memory_saved', text: `好，我记住了：${saveIntent.fact}。` };
        await actionLedger.markCompleted(ledgerKey, okResult);
        return okResult;
      } catch (error) {
        await actionLedger.markFailed(ledgerKey, error.message);
        return { kind: 'unavailable', text: '记忆服务暂时不可用，这次没有保存成功。' };
      }
    }

    return null;
  }

  return {
    handleTurn,
    clearSessionConfirmation,
    getActiveConfirmation,
  };
}
