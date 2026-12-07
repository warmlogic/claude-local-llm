// HTTP to the loopback model endpoint for verify_claims: one JSON exchange per request, the shared
// request slots, and model selection.
// Nothing upstream is ever forwarded as text: an error becomes a fixed diagnostic built from the
// HTTP status and an allowlisted error code, because an upstream message (or a body, or a JSON
// parse error quoting one) can echo the prompt, and the prompt holds file text.
// Redirects are an error, not followed: fetch would re-send the body to wherever they point.

import { VerifyError } from './errors.mjs';

export const PARALLEL_SLOTS = 4; // LM Studio's default parallel slots for one loaded model

export class RequestTimeout extends VerifyError {}

export class EndpointError extends VerifyError {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const ERROR_CODES = new Set([
  'context_length_exceeded',
  'invalid_request_error',
  'model_not_found',
  'no_models_loaded',
  'rate_limit_exceeded',
  'server_error',
]);
const CODE_HINTS = {
  context_length_exceeded: "the files are too large for the model's context; send smaller files",
  model_not_found: 'check the model plugin option, or leave it empty',
  no_models_loaded: 'No models loaded in LM Studio; load one, then retry',
};

// Engines name the same condition differently. llama.cpp reports a context overflow with a numeric
// code and its name in type ({"code":400,"type":"exceed_context_size_error"}); it maps to the
// OpenAI-style code, so one diagnostic and one hint cover both.
const CODE_ALIASES = { exceed_context_size_error: 'context_length_exceeded' };
// OpenAI-style errors put a category in one field and the specific condition in the other
// ({"type":"invalid_request_error","code":"context_length_exceeded"}), and engines differ in which
// field holds which. A specific allowlisted code in either field wins over a category, so a category
// never hides the condition that carries the remedy.
const CATEGORY_CODES = new Set(['invalid_request_error', 'server_error']);
const structuredCode = (err) => {
  const names = [err?.code, err?.type]
    .filter((c) => typeof c === 'string')
    .map((c) => (Object.hasOwn(CODE_ALIASES, c) ? CODE_ALIASES[c] : c))
    .filter((name) => ERROR_CODES.has(name));
  return names.find((name) => !CATEGORY_CODES.has(name)) ?? names[0] ?? null;
};
// LM Studio wraps an engine error as a string with this exact prefix and the engine's JSON after it,
// e.g. a context overflow from its llama.cpp engine:
//   {"error":"Engine protocol predict request returned 400: {\"error\":{\"code\":400,\"message\":
//   \"request (48804 tokens) exceeds the available context size (32768 tokens), try increasing it\",
//   \"type\":\"exceed_context_size_error\",\"n_prompt_tokens\":48804,\"n_ctx\":32768}}"}
// (other engines put "code":"context_length_exceeded" there), and reports nothing loaded as a string
// starting "No models loaded.".
const LMSTUDIO_ENGINE_ERROR = /^Engine protocol predict request returned \d{3}: (\{[^]*\})$/;

// The allowlisted code an error body carries, if any, from structured fields only: the top-level
// error's code or type, or the same fields of LM Studio's wrapped engine error, matched by its
// anchored prefix. Free message text is never matched, since it can echo the prompt, and so the files.
export function upstreamCode(json) {
  const err = json?.error;
  const code = structuredCode(err);
  if (code || typeof err !== 'string') return code;
  if (err.startsWith('No models loaded.')) return 'no_models_loaded';
  const wrapped = LMSTUDIO_ENGINE_ERROR.exec(err);
  if (!wrapped) return null;
  try {
    return structuredCode(JSON.parse(wrapped[1])?.error);
  } catch {
    return null;
  }
}

// An identifier-shaped code outside the allowlist goes to stderr (the MCP log) to help extend the
// list; it never reaches the reply.
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
function logUnlistedCodes(status, json) {
  const err = json?.error;
  const codes = [err?.code, err?.type].filter((c) => typeof c === 'string' && IDENTIFIER.test(c));
  if (codes.length) console.error(`local-verify: upstream HTTP ${status} with unlisted error code ${codes.join('/')}`);
}

const diagnostic = (status, code) =>
  `endpoint error (HTTP ${status}${code ? `, ${code}` : ''})${CODE_HINTS[code] ? `: ${CODE_HINTS[code]}` : ''}`;

export async function fetchJson(url, init, timeoutMs, signal) {
  const timer = AbortSignal.timeout(timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.any([timer, signal]) });
    if (res.status >= 300 && res.status < 400) {
      throw new EndpointError(`endpoint error (HTTP ${res.status}): redirects are not followed`, res.status);
    }
    text = await res.text();
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    if (timer.aborted) throw new RequestTimeout('a request to the endpoint timed out');
    if (e instanceof EndpointError) throw e;
    const c = e.cause;
    const code = [c?.code, c?.name].find((v) => typeof v === 'string' && IDENTIFIER.test(v)) ?? 'network error';
    // Before a response, a connection failure ("fetch failed", the outage string the skill keys on);
    // after one, the body could not be read.
    throw new VerifyError(res ? `reading the response failed (HTTP ${res.status}, ${code})` : `fetch failed (${code})`, { cause: e });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const code = upstreamCode(json);
    if (!code) logUnlistedCodes(res.status, json);
    throw new EndpointError(diagnostic(res.status, code), res.status);
  }
  if (json === undefined) throw new EndpointError(`the endpoint returned a non-JSON response (HTTP ${res.status})`, res.status);
  return json;
}

// --- request slots, shared by every call this server handles ------------------------------------
let freeSlots = PARALLEL_SLOTS;
const waiting = [];
const release = () => {
  const next = waiting.shift();
  if (next) next();
  else freeSlots++;
};

// Runs fn in a slot. A caller still queued when its signal aborts leaves the queue at once, so a
// call's budget holds even while other calls hold every slot.
export async function withSlot(signal, fn) {
  signal.throwIfAborted();
  if (freeSlots > 0) {
    freeSlots--;
  } else {
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        const i = waiting.indexOf(granted);
        if (i >= 0) waiting.splice(i, 1);
        reject(signal.reason);
      };
      const granted = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      waiting.push(granted);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

export const slotState = () => ({ freeSlots, waiting: waiting.length }); // for tests

// --- model selection --------------------------------------------------------------------------
const isEmbedding = (m) => m?.type === 'embeddings' || /embed/i.test(String(m?.id ?? ''));

// The pinned model; else the chat model LM Studio's /api/v0/models reports loaded; else, on a
// server without that API, the only non-embedding model /v1/models lists. Never names a model
// whose load state is unknown, since naming an unloaded model makes LM Studio load it.
export async function pickModel(cfg, signal) {
  if (cfg.model) return cfg.model;
  const get = (path) =>
    fetchJson(`${cfg.base}${path}`, {}, cfg.requestTimeoutMs, signal).catch((e) => {
      if (e instanceof RequestTimeout) throw new VerifyError(`the model list request to ${path} timed out after ${cfg.requestTimeoutMs} ms`);
      throw e;
    });
  const pinHint = 'set the model plugin option';
  let v0;
  try {
    v0 = await get('/api/v0/models');
  } catch (e) {
    if (e.status !== 404) throw e;
    const v1 = await get('/v1/models').catch((e1) => {
      if (e1.status === 404) throw new VerifyError('no model list at the endpoint root (404): is this an LM Studio or OpenAI-compatible server?');
      throw e1;
    });
    if (!Array.isArray(v1?.data)) throw new VerifyError('unexpected response from /v1/models');
    const listed = v1.data.filter((m) => typeof m?.id === 'string');
    const chat = listed.filter((m) => !isEmbedding(m));
    if (chat.length === 1) return chat[0].id;
    if (!chat.length) {
      throw new VerifyError(`No models loaded: no chat model listed${listed.length ? ' (only embeddings models)' : ''}`);
    }
    throw new VerifyError(`cannot tell which of ${chat.length} listed models is loaded; ${pinHint}`);
  }
  if (!Array.isArray(v0?.data)) throw new VerifyError('unexpected response from /api/v0/models');
  const models = v0.data.filter((m) => typeof m?.id === 'string');
  const chat = models.filter((m) => !isEmbedding(m));
  const loaded = chat.filter((m) => m.state === 'loaded');
  if (loaded.length === 1) return loaded[0].id;
  if (loaded.length > 1) throw new VerifyError(`cannot tell which of ${loaded.length} loaded chat models to use; ${pinHint}`);
  if (chat.some((m) => m.state === undefined)) {
    throw new VerifyError(`cannot tell which model is loaded (no load state reported); ${pinHint}`);
  }
  const embeddingsOnly = models.some((m) => isEmbedding(m) && m.state === 'loaded');
  throw new VerifyError(`No models loaded in LM Studio: no chat model loaded${embeddingsOnly ? ' (only embeddings models are)' : ''}; load one, then retry`);
}
