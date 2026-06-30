// ==UserScript==
// @name         Oh My DeepSeek
// @namespace    https://github.com/1cyberlangke1/oh-my-deepseek
// @description  DeepSeek 综合工具箱
// @version      0.3.1
// @author       1cyberlangke1
// @license      MIT
// @match        https://chat.deepseek.com
// @match        https://chat.deepseek.com/*
// @run-at       document-start
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @supportURL   https://github.com/1cyberlangke1/oh-my-deepseek/issues
// ==/UserScript==

(function () {
  "use strict";

  const K_PROMPT         = 'omd_prompt';
  const K_ENABLED        = 'omd_enabled';
  const K_HIDE           = 'omd_hide';
  const K_HIDE_AVATAR    = 'omd_hide_avatar';
  const K_USERNAME       = 'omd_username';
  const K_USERNAME_ENABLED = 'omd_username_enabled';
  const K_TIME_ENABLED   = 'omd_time_enabled';
  const K_TOKEN_USAGE    = 'omd_token_usage';
  const K_TOKEN_ENABLED  = 'omd_token_enabled';
  const K_TOKEN_LIMIT    = 'omd_token_limit';
  const K_DISABLED_TOOLS = 'omd_disabled_tools';
  const K_MEMORIES = 'omd_memories';

  const API_PATTERNS = ['/api/v0/chat/completion', '/api/v0/chat', '/chat/completions', '/v1/chat/completions'];
  const HISTORY_PATH = '/api/v0/chat/history_messages';
  const SYS_TOKEN    = '<｜System｜>';
  const USER_TOKEN   = '<｜User｜>';
  const TIME_TOKEN   = '<｜Time｜>';
  const TOOL_TOKEN   = '<｜Tool｜>';
  const MEMORY_TOKEN = '<｜Memory｜>';

  let promptText     = GM_getValue(K_PROMPT, '');
  let isEnabled      = GM_getValue(K_ENABLED, true);
  let hideEnabled    = GM_getValue(K_HIDE, true);
  let hideAvatar     = GM_getValue(K_HIDE_AVATAR, false);
  let customUsername = GM_getValue(K_USERNAME, '');
  let usernameEnabled = GM_getValue(K_USERNAME_ENABLED, false);
  let timeEnabled    = GM_getValue(K_TIME_ENABLED, false);
  let tokenVbarEl   = null;
  let tokenEnabled   = GM_getValue(K_TOKEN_ENABLED, true);
  let tokenLimit     = GM_getValue(K_TOKEN_LIMIT, 1000000);
  let _disabledTools = new Set(GM_getValue(K_DISABLED_TOOLS, []));
  let _memories = GM_getValue(K_MEMORIES, []);
  let _nextMemoryId = _memories.reduce((m, mm) => Math.max(m, mm.id || 0), 0) + 1;

  // ── Toast ──

  let _toastTimer = null;

  function showToast(msg) {
    try {
      const now = Date.now();
      if (_toastTimer && now - _toastTimer < 2000) return;
      _toastTimer = now;
      const c = document.querySelector('.ds-notification-container.ds-theme.ds-notification-container--top-right');
      if (!c) return;
      const n = document.createElement('div');
      n.className = 'ds-notification';
      n.textContent = msg;
      c.appendChild(n);
      setTimeout(() => { if (n.parentNode) n.remove(); }, 3000);
    } catch (_) {}
  }

  // ── Injection ──

  function hasInjected(text) {
    if (!promptText || !text) return false;
    if (text.includes(SYS_TOKEN) || text.includes(USER_TOKEN) || text.includes(MEMORY_TOKEN)) return true;
    const head = promptText.substring(0, 30);
    return head.length >= 10 && text.includes(head);
  }

  function inject(text) {
    if (timeEnabled) {
      const n = new Date();
      const p = x => x.toString().padStart(2, '0');
      const ts = `${n.getFullYear()}/${p(n.getMonth()+1)}/${p(n.getDate())} ${p(n.getHours())}:${p(n.getMinutes())}:${p(n.getSeconds())}`;
      return `${SYS_TOKEN}${promptText}${TIME_TOKEN} ${ts} ${USER_TOKEN}${text}`;
    }
    return `${SYS_TOKEN}${promptText}${USER_TOKEN}${text}`;
  }

  function modifyBody(body, url) {
    if (!body || !isEnabled) return body;
    try {
      let data = typeof body === 'string' ? JSON.parse(body) : body;
      let mod = false;
      let timeMod = false;
      let sysMod = false;
      const isRoot = !data?.parent_message_id;
      const isEdit = !!(data?.message_id ?? data?.edit_message_id) || /edit/i.test(url || '');
      const shouldInject = (isRoot || isEdit) && promptText;
      const shouldInjectAugments = (isRoot || isEdit);

      // ── Time Injection ──
      if (timeEnabled) {
        const now = new Date();
        const pad = n => n.toString().padStart(2, '0');
        const ts = `${now.getFullYear()}/${pad(now.getMonth()+1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        if (Array.isArray(data?.messages)) {
          const hasTime = data.messages.some(m => m.content && typeof m.content === 'string' && m.content.includes(TIME_TOKEN));
          if (!hasTime) {
            data.messages.unshift({ role: 'system', content: `${TIME_TOKEN} ${ts}` });
            timeMod = true;
            mod = true;
          }
        } else if (!shouldInject && data?.prompt && typeof data.prompt === 'string' && !data.prompt.includes(TIME_TOKEN)) {
          data.prompt = `${TIME_TOKEN} ${ts} ${USER_TOKEN}${data.prompt}`;
          timeMod = true;
          mod = true;
        }
      }

      // ── System Prompt Injection ──

      if (data?.prompt && typeof data.prompt === 'string' && shouldInject && !hasInjected(data.prompt)) {
        if (timeEnabled) timeMod = true;
        data.prompt = inject(data.prompt);
        sysMod = true;
        mod = true;
      } else if (Array.isArray(data?.messages) && shouldInject) {
        const sysIdx = data.messages.findIndex(m => m.role === 'system');
        const already = sysIdx >= 0 && hasInjected(data.messages[sysIdx].content);
        if (!already) {
          if (sysIdx >= 0) {
            data.messages[sysIdx].content = `${promptText}\n\n${data.messages[sysIdx].content}`;
          } else {
            data.messages.unshift({ role: 'system', content: promptText });
          }
          sysMod = true;
          mod = true;
        }
      }

      // ── Tool Schema Injection ──

      const toolCat = _ensureToolCatalog();
      if (toolCat.descriptors.length > 0 && shouldInjectAugments) {
        const schemas = renderToolSchemas(toolCat);
        const reminder = renderToolFormatReminder(toolCat);
        const toolBlock = `\n${TOOL_TOKEN}\n${schemas}${reminder}`;
        if (data?.prompt && typeof data.prompt === 'string') {
          if (data.prompt.includes(USER_TOKEN)) {
            data.prompt = data.prompt.replace(USER_TOKEN, `\n\n${toolBlock}\n\n${USER_TOKEN}`);
          } else {
            data.prompt += '\n\n' + toolBlock;
          }
          mod = true;
        } else if (Array.isArray(data?.messages)) {
          const sysIdx = data.messages.findIndex(m => m.role === 'system');
          if (sysIdx >= 0) {
            data.messages[sysIdx].content += '\n\n' + toolBlock;
          } else {
            data.messages.unshift({ role: 'system', content: toolBlock });
          }
          mod = true;
        }
        activeToolSession = null;
        if (toolBlockEl) { toolBlockEl.remove(); toolBlockEl = null; }
      }

      // ── Memory Injection ──

      if (_memories.length > 0 && shouldInjectAugments) {
        const selected = _selectMemories(
          data?.prompt || (Array.isArray(data?.messages) ? data.messages.map(m => m.content).join('\n') : ''),
          3000,
        );
        if (selected.length > 0) {
          const block = '\n' + MEMORY_TOKEN + '\n\u76F8\u5173\u8BB0\u5FC6\uFF1A\n' + _formatMemoriesBlock(selected);
          if (data?.prompt && typeof data.prompt === 'string') {
            if (data.prompt.includes(USER_TOKEN)) {
              data.prompt = data.prompt.replace(USER_TOKEN, `\n\n${block}\n\n${USER_TOKEN}`);
            } else {
              data.prompt += '\n\n' + block;
            }
            mod = true;
          } else if (Array.isArray(data?.messages)) {
            const sysIdx = data.messages.findIndex(m => m.role === 'system');
            if (sysIdx >= 0) { data.messages[sysIdx].content += '\n\n' + block; mod = true; }
          }
          if (mod) _touchMemories(selected.map(m => m.id));
        }
      }

      if (mod) {
        const msgs = [];
        if (sysMod) msgs.push('系统提示词已注入');
        if (timeMod) msgs.push('时间注入成功');
        showToast(msgs.join(' + '));
      }
      return mod ? (typeof body === 'string' ? JSON.stringify(data) : data) : body;
    } catch (_) { return body; }
  }

  // ── XHR Intercept ──

  const xhrSet = new WeakSet();
  function interceptXHR() {
    const XHR = unsafeWindow.XMLHttpRequest;
    if (xhrSet.has(XHR.prototype)) return;
    const _open = XHR.prototype.open;
    const _send = XHR.prototype.send;
    XHR.prototype.open = function(m, u) { this._url = u; return _open.call(this, m, u); };
    XHR.prototype.send = function(b) {
      if (this._url && API_PATTERNS.some(p => this._url.includes(p))) {
        arguments[0] = modifyBody(b, this._url);
        const xhr = this;
        const toolCat = _ensureToolCatalog();
        const toolDesc = toolCat.descriptors;
        const loadParser = createStreamingToolCallParser(toolDesc);
        const filter = createStreamFilter(toolDesc);
        let filteredResponse = '';
        const fakeController = { enqueue(data) { filteredResponse += new TextDecoder().decode(data); } };
        let lastLen = 0;

        const origRespTextDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')
          || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(XMLHttpRequest.prototype), 'responseText');

        let fullAssistantText = '';
        const fullTextParser = createBufferedSSEParser((parsed) => {
          const total = extractTokenUsageFromParsed(parsed);
          if (total) recordTokenUsage({ v: { response: { accumulated_token_usage: total } } });
          const text = extractStreamText(parsed);
          if (text) {
            fullAssistantText += text;
            if (toolDesc.length > 0) {
              const ev = loadParser.append(text);
              ev.completed.forEach(executeAndShowToolCall);
            }
          }
        });

        this.addEventListener('readystatechange', function() {
          if (xhr.readyState === 3 || xhr.readyState === 4) {
            const raw = origRespTextDesc?.get?.call(xhr) || '';
            const newData = raw.slice(lastLen);
            lastLen = raw.length;
            if (newData) {
              fullTextParser.append(newData);
              filter.processChunk(newData, fakeController);
            }
          }
          if (xhr.readyState === 4) {
            fullTextParser.flush();
            filter.flush(fakeController);
            loadParser.flush();
            filteredResponse = stripToolCalls(filteredResponse, { descriptors: toolDesc });
            try {
              const origBody = typeof b === 'string' ? b : (b?.toString ? b.toString() : '');
              if (origBody) {
                const parsed = JSON.parse(origBody);
                const sessText = xhr.responseText || '';
                _lastResponseMessageId = extractResponseMessageId(sessText);
                scheduleContinuation(parsed.prompt || '', parsed.chat_session_id || '', _lastResponseMessageId, parsed.model_type || null);
              }
            } catch (_) {}
            flushContinuation();
            try {
              const text = xhr.responseText;
              const total = text.startsWith('{') ? recordTokenUsage(JSON.parse(text)) : (() => { const t = extractTokenFromSSE(text); if (t) recordTokenUsage({ v: { response: { accumulated_token_usage: t } } }); })();
            } catch (_) {}
          }
        });

        Object.defineProperty(xhr, 'responseText', {
          get() { return filteredResponse; },
          configurable: true,
        });
        Object.defineProperty(xhr, 'response', {
          get() {
            if (xhr.responseType === '' || xhr.responseType === 'text') return filteredResponse;
            return undefined;
          },
          configurable: true,
        });
      } else if (this._url && this._url.includes(HISTORY_PATH)) {
        const xhr = this;
        const origRespTextDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')
          || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(XMLHttpRequest.prototype), 'responseText');
        const origRespDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response')
          || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(XMLHttpRequest.prototype), 'response');
        let cachedFiltered = null;

        Object.defineProperty(xhr, 'responseText', {
          get() {
            const raw = origRespTextDesc?.get?.call(xhr) || '';
            if (xhr.readyState < 4) return raw;
            if (cachedFiltered !== null) return cachedFiltered;
            try {
              const json = JSON.parse(raw);
              const cat = _ensureToolCatalog();
              if (cat.descriptors.length > 0) {
                stripToolCallsFromHistory(json, { toolDescriptors: cat.descriptors, onToolCallsRestored: getOnToolCallsRestored() });
              }
              cachedFiltered = JSON.stringify(json);
            } catch { cachedFiltered = raw; }
            return cachedFiltered;
          },
          configurable: true,
        });
        Object.defineProperty(xhr, 'response', {
          get() {
            if (xhr.responseType === '' || xhr.responseType === 'text') {
              const raw = origRespTextDesc?.get?.call(xhr) || '';
              if (xhr.readyState < 4) return raw;
              if (cachedFiltered !== null) return cachedFiltered;
              try {
                const json = JSON.parse(raw);
                const cat = _ensureToolCatalog();
                if (cat.descriptors.length > 0) {
                  stripToolCallsFromHistory(json, { toolDescriptors: cat.descriptors, onToolCallsRestored: getOnToolCallsRestored() });
                }
                cachedFiltered = JSON.stringify(json);
              } catch { cachedFiltered = raw; }
              return cachedFiltered;
            }
            return origRespDesc?.get?.call(xhr);
          },
          configurable: true,
        });
      }
      return _send.apply(this, arguments);
    };
    xhrSet.add(XHR.prototype);
  }

  // ── Fetch Intercept ──

  const fetchSet = new WeakSet();
  function interceptFetch() {
    const orig = unsafeWindow.fetch;
    if (fetchSet.has(orig)) return;
    unsafeWindow.fetch = async function(input, init) {
      const isReq = input && typeof input.clone === 'function' && typeof input.url === 'string';
      const urlStr = isReq ? input.url : String(input || '');
      if (init?.headers?.['X-OMD-Bypass-Hook'] === '1') return orig.call(this, input, init);
      const shouldHandle = API_PATTERNS.some(p => urlStr.includes(p));

      let callInput = input, callInit = init;
      if (init?.body != null) {
        const mi = { ...init };
        const b = mi.body;
        if (typeof b === 'string') { mi.body = modifyBody(b, urlStr); callInit = mi; }
        else if (b?.text) { const t = await b.text(), mt = modifyBody(t, urlStr); if (mt !== t) mi.body = new Blob([mt], { type: b.type || 'application/json' }); callInit = mi; }
      }
      if (isReq && init?.body == null) {
        try {
          const cloned = input.clone(), t = await cloned.text(), mt = modifyBody(t, urlStr);
          if (mt !== t) callInput = new Request(input, { ...init, body: mt });
        } catch (_) {}
      }

      const response = await orig.call(this, callInput, callInit);

      if (urlStr.includes(HISTORY_PATH) && response?.ok) {
        const ct = response.headers.get('content-type') || '';
        if (ct.includes('json')) {
          try {
            const json = await response.clone().json();
            const cat = _ensureToolCatalog();
            if (cat.descriptors.length > 0) {
              stripToolCallsFromHistory(json, { toolDescriptors: cat.descriptors, onToolCallsRestored: getOnToolCallsRestored() });
              return new Response(JSON.stringify(json), {
                headers: response.headers,
                status: response.status,
                statusText: response.statusText,
              });
            }
          } catch (_) {}
        }
      }

      if (shouldHandle && response?.ok && response.body) {
        const toolDesc = _ensureToolCatalog().descriptors;
        const filter = createStreamFilter(toolDesc);
        const loadParser = createStreamingToolCallParser(toolDesc);
        const parser = createBufferedSSEParser((parsed) => {
          const total = extractTokenUsageFromParsed(parsed);
          if (total) recordTokenUsage({ v: { response: { accumulated_token_usage: total } } });
          const text = extractStreamText(parsed);
          if (text) {
            cleanTextAccum += text;
            if (toolDesc.length > 0) {
              const ev = loadParser.append(text);
              ev.completed.forEach(executeAndShowToolCall);
            }
          }
        });

          const originalPrompt = (() => {
            try {
              const bodyStr = typeof init?.body === 'string' ? init.body : (callInit?.body || '');
              if (typeof bodyStr === 'string') {
                const parsed = JSON.parse(bodyStr);
                return { prompt: parsed.prompt || '', chatSessionId: parsed.chat_session_id || '', modelType: parsed.model_type || null };
              }
            } catch {}
            return null;
          })();
          let responseTextAccum = '';
          let cleanTextAccum = '';
          const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const filteredStream = new ReadableStream({
          async start(controller) {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  parser.flush();
                  filter.flush(controller);
                  loadParser.flush();
                  persistToolBlockSession(activeToolSession, cleanTextAccum);
                  if (originalPrompt) {
                    _lastResponseMessageId = extractResponseMessageId(responseTextAccum);
                    scheduleContinuation(originalPrompt.prompt, originalPrompt.chatSessionId, _lastResponseMessageId, originalPrompt.modelType);
                  }
                  flushContinuation();
                  break;
                }
                const chunk = decoder.decode(value, { stream: true });
                responseTextAccum += chunk;
                parser.append(chunk);
                filter.processChunk(chunk, controller);
              }
            } finally {
              controller.close();
            }
          },
          cancel() { reader.cancel().catch(() => {}); },
        });
        return new Response(filteredStream, {
          headers: response.headers,
          status: response.status,
          statusText: response.statusText,
        });
      }

      if (shouldHandle && response?.ok) {
        const cloned = response.clone();
        cloned.text().then(text => {
          if (text.startsWith('{')) { recordTokenUsage(JSON.parse(text)); return; }
          const total = extractTokenFromSSE(text);
          if (total) recordTokenUsage({ v: { response: { accumulated_token_usage: total } } });
        }).catch(() => {});
      }
      return response;
    };
    fetchSet.add(orig);
  }

  // ── Value Property Interceptor (textarea) ──

  function interceptTextareaValue() {
    try {
      const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      if (desc && desc.set) {
        Object.defineProperty(HTMLTextAreaElement.prototype, 'value', {
          set(v) {
            if (hideEnabled && promptText && isEnabled && typeof v === 'string' && (v.includes('\uFF5CSystem\uFF5C') || v.includes('\uFF5CTime\uFF5C'))) {
              v = v.replace(/<\uFF5CSystem\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '')
                   .replace(/<\uFF5CTime\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '');
            }
            return desc.set.call(this, v);
          },
          get: desc.get
        });
      }
    } catch (_) {}
  }

  // ── Tool Call Infrastructure ──

  const TOOL_STYLE_ID = 'omd-tool-block-css';
  const TOOL_RESTORE_STORAGE_KEY = 'omd_tool_execution_blocks';

  // ---------- from xml-tags.ts ----------
  const PARTIAL_TAG_WHITESPACE_LIMIT = 8;

  function findFirstXmlToolTag(text, toolNames, options) {
    if (!text || toolNames.size === 0) return null;
    let searchFrom = Math.max(0, options.fromIndex ?? 0);
    while (searchFrom < text.length) {
      const index = text.indexOf('<', searchFrom);
      if (index === -1) return null;
      const tagEnd = text.indexOf('>', index + 1);
      if (tagEnd === -1) return null;
      const parsed = parseCompleteXmlToolTag(text, index, tagEnd, toolNames);
      if (parsed && parsed.closing === options.closing) return parsed;
      const candidate = text.slice(index, tagEnd + 1);
      searchFrom = candidate.includes('<', 1) ? index + 1 : tagEnd + 1;
    }
    return null;
  }

  function getPartialXmlToolTagTailLength(text, toolNames, options) {
    if (!text || toolNames.size === 0) return 0;
    const names = Array.from(toolNames);
    const maxNameLength = Math.max(0, ...names.map((name) => name.length));
    const limit = Math.min(text.length, 2 + maxNameLength + PARTIAL_TAG_WHITESPACE_LIMIT * 2);
    for (let length = limit; length > 0; length -= 1) {
      if (isPartialXmlToolTag(text.slice(-length), names, options.closing)) return length;
    }
    return 0;
  }

  function parseCompleteXmlToolTag(text, index, tagEnd, toolNames) {
    let cursor = index + 1;
    cursor = skipWhitespace(text, cursor, tagEnd);
    let closing = false;
    if (text[cursor] === '/') {
      closing = true;
      cursor += 1;
      cursor = skipWhitespace(text, cursor, tagEnd);
    }
    if (!isToolNameStart(text[cursor])) return null;
    const nameStart = cursor;
    cursor += 1;
    while (cursor < tagEnd && isToolNameChar(text[cursor])) {
      cursor += 1;
    }
    const name = text.slice(nameStart, cursor);
    if (!toolNames.has(name)) return null;
    cursor = skipWhitespace(text, cursor, tagEnd);
    if (cursor !== tagEnd) return null;
    return {
      index,
      endIndex: tagEnd + 1,
      name,
      raw: text.slice(index, tagEnd + 1),
      closing,
    };
  }

  function isPartialXmlToolTag(value, toolNames, closing) {
    if (!value.startsWith('<')) return false;
    let cursor = 1;
    const beforeSlash = skipLimitedWhitespace(value, cursor);
    if (beforeSlash === value.length) return true;
    cursor = beforeSlash;
    if (value[cursor] === '/') {
      if (!closing) return false;
      cursor += 1;
      const beforeName = skipLimitedWhitespace(value, cursor);
      if (beforeName === value.length) return true;
      cursor = beforeName;
    } else if (closing) {
      return false;
    }
    if (!isToolNameStart(value[cursor])) return false;
    const nameStart = cursor;
    cursor += 1;
    while (cursor < value.length && isToolNameChar(value[cursor])) {
      cursor += 1;
    }
    const typedName = value.slice(nameStart, cursor);
    if (!toolNames.some((name) => name.startsWith(typedName))) return false;
    const afterName = skipLimitedWhitespace(value, cursor);
    return afterName === value.length;
  }

  function skipWhitespace(text, cursor, end) {
    while (cursor < end && isWhitespace(text[cursor])) {
      cursor += 1;
    }
    return cursor;
  }

  function skipLimitedWhitespace(text, cursor) {
    let count = 0;
    while (cursor < text.length && count < PARTIAL_TAG_WHITESPACE_LIMIT && isWhitespace(text[cursor])) {
      cursor += 1;
      count += 1;
    }
    return cursor;
  }

  function isWhitespace(value) {
    return value === ' ' || value === '\n' || value === '\r' || value === '\t' || value === '\f';
  }

  function isToolNameStart(value) {
    return Boolean(value && /[A-Za-z_]/.test(value));
  }

  function isToolNameChar(value) {
    return Boolean(value && /[A-Za-z0-9_.:-]/.test(value));
  }

  // ---------- from invocation.ts ----------
  const catalogCache = new WeakMap();
  const xmlRegexSourceCache = new WeakMap();

  function createToolInvocationCatalog(descriptors) {
    const cached = catalogCache.get(descriptors);
    if (cached) return cached;
    const descriptorByInvocationName = new Map();
    const descriptorByName = new Map();
    const invocationNamesByDescriptorId = new Map();
    const toolNameCounts = new Map();
    for (const descriptor of descriptors) {
      const name = descriptor.name.trim();
      if (!isValidToolTagName(name)) continue;
      toolNameCounts.set(name, (toolNameCounts.get(name) ?? 0) + 1);
    }
    for (const descriptor of descriptors) {
      const invocationName = descriptor.invocationName.trim();
      const acceptedNames = [];
      if (isValidToolTagName(invocationName)) {
        addInvocationName(descriptorByInvocationName, acceptedNames, invocationName, descriptor);
      }
      const name = descriptor.name.trim();
      if (name && !descriptorByName.has(name)) {
        descriptorByName.set(name, descriptor);
      }
      if (name && name !== invocationName && isValidToolTagName(name) && toolNameCounts.get(name) === 1) {
        addInvocationName(descriptorByInvocationName, acceptedNames, name, descriptor);
      }
      invocationNamesByDescriptorId.set(descriptor.id, acceptedNames);
    }
    const catalog = {
      descriptors,
      invocationNames: [...descriptorByInvocationName.keys()],
      descriptorByInvocationName,
      descriptorByName,
      invocationNamesByDescriptorId,
    };
    catalog.namesSet = new Set(catalog.invocationNames);
    catalog.toolNames = [...catalog.invocationNames];
    catalogCache.set(descriptors, catalog);
    return catalog;
  }

  function createXmlToolCallRegex(catalog) {
    if (catalog.invocationNames.length === 0) return /$a/g;
    let source = xmlRegexSourceCache.get(catalog);
    if (!source) {
      const names = catalog.invocationNames.map(escapeRegExp).join('|');
      source = `<\\s*(${names})\\s*>\\s*([\\s\\S]*?)\\s*<\\/\\s*\\1\\s*>`;
      xmlRegexSourceCache.set(catalog, source);
    }
    return new RegExp(source, 'g');
  }

  function createToolCallFromInvocation(invocationName, payload, raw, catalog, options) {
    const descriptor = catalog.descriptorByInvocationName.get(invocationName) || catalog.descriptorByName.get(invocationName);
    const call = {
      name: descriptor?.name ?? invocationName,
      invocationName: descriptor?.invocationName ?? invocationName,
      payload,
      raw,
      descriptorId: descriptor?.id,
      provider: descriptor?.provider,
      parseError: options?.parseError,
    };
    if (options?.id) call.id = options.id;
    return call;
  }

  function getToolInvocationNames(descriptor, catalog) {
    const names = catalog.invocationNamesByDescriptorId.get(descriptor.id);
    if (names?.length) return names;
    return descriptor.invocationName ? [descriptor.invocationName] : [];
  }

  function getPreferredToolInvocationName(descriptor, catalog) {
    const names = getToolInvocationNames(descriptor, catalog);
    const directName = descriptor.name.trim();
    if (directName && names.includes(directName)) return directName;
    return names[0] ?? descriptor.invocationName;
  }

  function getToolInvocationLabel(name, catalog) {
    const descriptor = catalog.descriptorByInvocationName.get(name) || catalog.descriptorByName.get(name);
    return descriptor?.title || name;
  }

  function getToolOpenTag(invocationName) {
    return `<${invocationName}>`;
  }

  function getToolCloseTag(invocationName) {
    return `</${invocationName}>`;
  }

  function hasXmlToolMarker(text, catalog) {
    const names = new Set(catalog.invocationNames);
    return Boolean(
      findFirstXmlToolTag(text, names, { closing: false }) ||
      findFirstXmlToolTag(text, names, { closing: true }),
    );
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function addInvocationName(descriptorByInvocationName, acceptedNames, invocationName, descriptor) {
    acceptedNames.push(invocationName);
    if (descriptorByInvocationName.has(invocationName)) return;
    descriptorByInvocationName.set(invocationName, descriptor);
  }

  function isValidToolTagName(value) {
    return /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(value);
  }

  // ---------- from tool-parser.ts ----------
  const LEGACY_TOOL_CALLS_OPEN_TAG = '<｜DSML｜tool_calls>';
  const LEGACY_TOOL_CALLS_CLOSE_TAG = '</｜DSML｜tool_calls>';

  const LEGACY_TOOL_CALLS_BLOCK_REGEX = new RegExp(
    `${escapeRegExp(LEGACY_TOOL_CALLS_OPEN_TAG)}\\s*[\\s\\S]*?\\s*${escapeRegExp(LEGACY_TOOL_CALLS_CLOSE_TAG)}`,
    'g',
  );
  const LEGACY_INVOKE_REGEX = /<｜DSML｜invoke name="([^"]+)">\s*([\s\S]*?)\s*<\/｜DSML｜invoke>/g;
  const LEGACY_PARAMETER_REGEX = /<｜DSML｜parameter name="([^"]+)" string="(true|false)">([\s\S]*?)<\/｜DSML｜parameter>/g;

  function extractToolCalls(text, input) {
    const catalog = createToolInvocationCatalog(input?.descriptors);
    return [
      ...extractXmlToolCalls(text, catalog),
      ...extractLegacyToolCalls(text, catalog),
    ];
  }

  function extractXmlToolCalls(text, catalog) {
    const calls = [];
    const regex = createXmlToolCallRegex(catalog);
    let match;
    while ((match = regex.exec(text)) !== null) {
      const invocationName = match[1];
      const body = match[2].trim();
      const raw = match[0];
      try {
        const parsed = body.length === 0 ? {} : JSON.parse(body);
        if (!isToolPayload(parsed)) {
          calls.push(createToolCallFromInvocation(invocationName, {}, raw, catalog, {
            parseError: createToolParseError('tool_call_payload_invalid', invocationName, 'Tool call body must be a JSON object.'),
          }));
          continue;
        }
        calls.push(createToolCallFromInvocation(invocationName, parsed, raw, catalog));
      } catch (err) {
        calls.push(createToolCallFromInvocation(invocationName, {}, raw, catalog, {
          parseError: createToolParseError('tool_call_json_invalid', invocationName, err instanceof Error ? err.message : String(err)),
        }));
      }
    }
    return calls;
  }

  function extractLegacyToolCalls(text, catalog) {
    const calls = [];
    const blockRegex = new RegExp(LEGACY_TOOL_CALLS_BLOCK_REGEX.source, 'g');
    let blockMatch;
    while ((blockMatch = blockRegex.exec(text)) !== null) {
      const blockContent = blockMatch[0];
      const invokeRegex = new RegExp(LEGACY_INVOKE_REGEX.source, 'g');
      let invokeMatch;
      while ((invokeMatch = invokeRegex.exec(blockContent)) !== null) {
        const invocationName = invokeMatch[1];
        const invokeContent = invokeMatch[2];
        const payload = {};
        const paramRegex = new RegExp(LEGACY_PARAMETER_REGEX.source, 'g');
        let paramMatch;
        while ((paramMatch = paramRegex.exec(invokeContent)) !== null) {
          const paramName = paramMatch[1];
          const isString = paramMatch[2] === 'true';
          const value = paramMatch[3];
          if (isString) { payload[paramName] = value; continue; }
          try { payload[paramName] = JSON.parse(value); } catch { payload[paramName] = value; }
        }
        calls.push(createToolCallFromInvocation(invocationName, payload, invokeMatch[0], catalog));
      }
    }
    return calls;
  }

  function stripToolCalls(text, input) {
    const catalog = createToolInvocationCatalog(input?.descriptors);
    const regex = createXmlToolCallRegex(catalog);
    const legacyRegex = new RegExp(LEGACY_TOOL_CALLS_BLOCK_REGEX.source, 'g');
    return text.replace(regex, '').replace(legacyRegex, '').trim();
  }

  function isToolPayload(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  function createToolParseError(code, invocationName, message) {
    return { code, message, retryable: false, details: { invocationName } };
  }

  // ---------- from streaming-tool-call-parser.ts ----------
  const STREAM_TOOL_RAW_MAX_LENGTH = 2048;
  const TRUNCATION_SUFFIX = '\n...[truncated]';

  function createStreamingToolCallParser(descriptors) {
    return new XmlStreamingToolCallParser(createToolInvocationCatalog(descriptors));
  }

  class XmlStreamingToolCallParser {
    constructor(catalog) {
      this.catalog = catalog;
      this.invocationNames = new Set(catalog.invocationNames);
      this.state = 'NORMAL';
      this.pendingNormal = '';
      this.pendingSuppressed = '';
      this.current = null;
    }

    append(chunk) {
      const event = { started: [], completed: [] };
      if (!chunk || this.invocationNames.size === 0) return event;
      let remaining = chunk;
      while (remaining.length > 0) {
        remaining = this.state === 'SUPPRESSING' ? this.consumeSuppressedText(remaining, event) : this.consumeNormalText(remaining, event);
      }
      return event;
    }

    flush() {
      this.state = 'NORMAL';
      this.pendingNormal = '';
      this.pendingSuppressed = '';
      this.current = null;
      return { started: [], completed: [] };
    }

    consumeNormalText(input, event) {
      const text = this.pendingNormal + input;
      this.pendingNormal = '';
      const found = findFirstXmlToolTag(text, this.invocationNames, { closing: false });
      if (!found) {
        const tailLength = getPartialXmlToolTagTailLength(text, this.invocationNames, { closing: false });
        this.pendingNormal = tailLength > 0 ? text.slice(-tailLength) : '';
        return '';
      }
      const id = crypto.randomUUID();
      this.state = 'SUPPRESSING';
      this.pendingSuppressed = '';
      this.current = { id, invocationName: found.name, openTag: found.raw, closeTag: getToolCloseTag(found.name), bodyParts: [], bodyLength: 0 };
      event.started.push(createToolCallFromInvocation(found.name, {}, found.raw, this.catalog, { id }));
      return text.slice(found.endIndex);
    }

    consumeSuppressedText(input, event) {
      const current = this.current;
      if (!current) { this.state = 'NORMAL'; return input; }
      const text = this.pendingSuppressed + input;
      this.pendingSuppressed = '';
      const closeTag = findFirstXmlToolTag(text, new Set([current.invocationName]), { closing: true });
      if (!closeTag) {
        const tailLength = getPartialXmlToolTagTailLength(text, new Set([current.invocationName]), { closing: true });
        this.appendBody(text.slice(0, text.length - tailLength));
        this.pendingSuppressed = tailLength > 0 ? text.slice(-tailLength) : '';
        return '';
      }
      this.appendBody(text.slice(0, closeTag.index));
      event.completed.push(this.createCompletedCall(current, closeTag.raw));
      this.state = 'NORMAL';
      this.pendingSuppressed = '';
      this.current = null;
      return text.slice(closeTag.endIndex);
    }

    appendBody(value) {
      if (!value || !this.current) return;
      this.current.bodyParts.push(value);
      this.current.bodyLength += value.length;
    }

    createCompletedCall(current, closeTagRaw) {
      const body = current.bodyParts.join('');
      const raw = createBoundedRaw(current, body);
      try {
        const parsed = body.length === 0 ? {} : JSON.parse(body);
        if (!isToolPayload(parsed)) {
          return createToolCallFromInvocation(current.invocationName, {}, raw, this.catalog, {
            id: current.id, parseError: createToolParseError('tool_call_payload_invalid', current.invocationName, 'Tool call body must be a JSON object.'),
          });
        }
        return createToolCallFromInvocation(current.invocationName, parsed, raw, this.catalog, { id: current.id });
      } catch (error) {
        return createToolCallFromInvocation(current.invocationName, {}, raw, this.catalog, {
          id: current.id, parseError: createToolParseError('tool_call_json_invalid', current.invocationName, error instanceof Error ? error.message : String(error)),
        });
      }
    }
  }

  function createBoundedRaw(current, body) {
    const rawLength = current.openTag.length + body.length + current.closeTag.length;
    if (rawLength <= STREAM_TOOL_RAW_MAX_LENGTH) return `${current.openTag}${body}${current.closeTag}`;
    return [current.openTag, `...[payload ${body.length} chars omitted]`, current.closeTag, TRUNCATION_SUFFIX].join('\n');
  }

  // ---------- from streaming-tool-text.ts ----------
  function createStreamingToolTextAccumulator(descriptors) {
    const catalog = createToolInvocationCatalog(descriptors);
    return new ToolTextAccumulator(catalog.invocationNames);
  }

  class ToolTextAccumulator {
    constructor(invocationNames) {
      this.suppressionTargets = invocationNames.map((tool) => ({ key: `xml:${tool}`, openTag: getToolOpenTag(tool), closeTag: getToolCloseTag(tool) }));
      this.suppressionTargets.push({ key: 'legacy:dsml-tool-calls', openTag: LEGACY_TOOL_CALLS_OPEN_TAG, closeTag: LEGACY_TOOL_CALLS_CLOSE_TAG });
      this.targetByOpenTag = new Map();
      this.xmlTargets = new Map();
      for (const target of this.suppressionTargets) this.targetByOpenTag.set(target.openTag, target);
      for (const target of this.suppressionTargets.filter((t) => t.key.startsWith('xml:'))) {
        const name = target.key.slice('xml:'.length);
        this.xmlTargets.set(name, target);
      }
      this.xmlTargetNames = new Set(this.xmlTargets.keys());
      this.openPrefixes = createPrefixSet(this.suppressionTargets.map((e) => e.openTag));
      this.maxOpenPrefixLength = Math.max(0, ...this.suppressionTargets.map((e) => e.openTag.length - 1));
      this.closePrefixesByTarget = new Map();
      for (const target of this.suppressionTargets) this.closePrefixesByTarget.set(target.key, createPrefixSet([target.closeTag]));
      this.state = 'NORMAL';
      this.currentTarget = null;
      this.pendingNormal = '';
      this.pendingSuppressed = '';
      this.visibleText = '';
    }

    append(chunk) {
      if (!chunk || this.suppressionTargets.length === 0) { this.visibleText += chunk; return this.visibleText; }
      let remaining = chunk;
      while (remaining.length > 0) remaining = this.state === 'SUPPRESSING' ? this.consumeSuppressedText(remaining) : this.consumeNormalText(remaining);
      return this.visibleText;
    }

    flush() {
      if (this.state === 'NORMAL' && this.pendingNormal) this.visibleText += this.pendingNormal;
      this.state = 'NORMAL';
      this.currentTarget = null;
      this.pendingNormal = '';
      this.pendingSuppressed = '';
      return this.visibleText;
    }

    getVisibleText() { return this.visibleText; }

    consumeNormalText(input) {
      const text = this.pendingNormal + input;
      this.pendingNormal = '';
      const found = this.findFirstOpenTag(text);
      if (!found) {
        const legacyTailLength = getPartialTailLength(text, this.openPrefixes, this.maxOpenPrefixLength);
        const xmlTailLength = getPartialXmlToolTagTailLength(text, this.xmlTargetNames, { closing: false });
        const tailLength = Math.max(legacyTailLength, xmlTailLength);
        const emitLength = text.length - tailLength;
        if (emitLength > 0) this.visibleText += text.slice(0, emitLength);
        this.pendingNormal = tailLength > 0 ? text.slice(-tailLength) : '';
        return '';
      }
      if (found.index > 0) this.visibleText += text.slice(0, found.index);
      this.state = 'SUPPRESSING';
      this.currentTarget = { key: found.key, name: found.name, closeTag: found.closeTag };
      this.pendingSuppressed = '';
      return text.slice(found.endIndex);
    }

    consumeSuppressedText(input) {
      const target = this.currentTarget;
      if (!target) { this.state = 'NORMAL'; return input; }
      const closeTag = target.closeTag;
      const text = this.pendingSuppressed + input;
      this.pendingSuppressed = '';
      const closeMatch = target.name ? findFirstXmlToolTag(text, new Set([target.name]), { closing: true }) : null;
      const closeIndex = closeMatch?.index ?? text.indexOf(closeTag);
      if (closeIndex === -1) {
        const legacyPrefixes = this.closePrefixesByTarget.get(target.key) ?? new Set();
        const legacyTailLength = getPartialTailLength(text, legacyPrefixes, closeTag.length - 1);
        const xmlTailLength = target.name ? getPartialXmlToolTagTailLength(text, new Set([target.name]), { closing: true }) : 0;
        const tailLength = Math.max(legacyTailLength, xmlTailLength);
        this.pendingSuppressed = tailLength > 0 ? text.slice(-tailLength) : '';
        return '';
      }
      this.state = 'NORMAL';
      this.currentTarget = null;
      return text.slice(closeMatch?.endIndex ?? closeIndex + closeTag.length);
    }

    findFirstOpenTag(text) {
      const xmlMatch = findFirstXmlToolTag(text, this.xmlTargetNames, { closing: false });
      const legacyMatch = this.findFirstExactOpenTag(text);
      if (!xmlMatch) return legacyMatch;
      const target = this.xmlTargets.get(xmlMatch.name);
      if (!target) return legacyMatch;
      const xmlTarget = { ...target, name: xmlMatch.name, openTag: xmlMatch.raw, index: xmlMatch.index, endIndex: xmlMatch.endIndex };
      if (!legacyMatch || xmlTarget.index <= legacyMatch.index) return xmlTarget;
      return legacyMatch;
    }

    findFirstExactOpenTag(text) {
      let searchFrom = 0;
      while (searchFrom < text.length) {
        const index = text.indexOf('<', searchFrom);
        if (index === -1) return null;
        const tagEnd = text.indexOf('>', index + 1);
        if (tagEnd === -1) return null;
        const candidate = text.slice(index, tagEnd + 1);
        const target = this.targetByOpenTag.get(candidate);
        if (target) return { ...target, index, endIndex: tagEnd + 1 };
        searchFrom = candidate.includes('<', 1) ? index + 1 : tagEnd + 1;
      }
      return null;
    }
  }

  function createPrefixSet(tags) {
    const prefixes = new Set();
    for (const tag of tags) {
      for (let length = 1; length < tag.length; length++) prefixes.add(tag.slice(0, length));
    }
    return prefixes;
  }

  function getPartialTailLength(text, prefixes, maxLength) {
    const limit = Math.min(text.length, maxLength);
    for (let length = limit; length > 0; length--) {
      if (prefixes.has(text.slice(-length))) return length;
    }
    return 0;
  }

  // ---------- from execution-restore.ts ----------
  function normalizeRestoredToolExecution(execution) {
    return { name: execution.name, provider: execution.provider, descriptorId: execution.descriptorId, result: normalizeRestoredToolCardResult(execution.result) };
  }
  function normalizeRestoredToolCardResult(result) {
    return { ...result, output: normalizeRestoredOutput(result.output) };
  }
  function normalizeRestoredOutput(output) {
    if (typeof output !== 'string') return output;
    const trimmed = output.trim();
    if (!trimmed.startsWith('{')) return output;
    try { const parsed = JSON.parse(trimmed); return isKnownStructuredToolOutput(parsed) ? parsed : output; } catch { return output; }
  }
  function isKnownStructuredToolOutput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const kind = value.kind;
    return kind === 'artifact' || kind === 'skill_draft' || kind === 'memory_import_preview';
  }

  // ---------- constants from oh-my-deepseek ----------
  const OMD_MANAGED_AGENT_PROMPT_MARKER = '<!-- oh-my-deepseek-managed-agent-runner:v1 -->';
  const INLINE_AGENT_CONTINUATION_PLACEHOLDER = '';
  const TASK_COMPLETE_RE = /<task_complete>\s*([\s\S]*?)\s*<\/task_complete>/;
  const TASK_COMPLETE_BLOCK_RE = /<task_complete>\s*([\s\S]*?)\s*<\/task_complete>/g;
  const VISIBLE_USER_PROMPT_START = '<!-- oh-my-deepseek-visible-user-prompt:start -->';
  const VISIBLE_USER_PROMPT_END = '<!-- oh-my-deepseek-visible-user-prompt:end -->';

  // ---------- from prompt/visibility.ts ----------
  function extractVisibleUserPrompt(text) {
    const start = text.indexOf(VISIBLE_USER_PROMPT_START);
    if (start === -1) return null;
    const contentStart = start + VISIBLE_USER_PROMPT_START.length;
    const end = text.indexOf(VISIBLE_USER_PROMPT_END, contentStart);
    if (end === -1) return null;
    let next = text.slice(contentStart, end);
    if (next.startsWith('\r\n')) next = next.slice(2);
    else if (next.startsWith('\n')) next = next.slice(1);
    if (next.endsWith('\r\n')) next = next.slice(0, -2);
    else if (next.endsWith('\n')) next = next.slice(0, -1);
    return next;
  }

  function containsInternalPromptMarker(text) {
    return text.includes(VISIBLE_USER_PROMPT_START) || (text.includes('Tool call format reminder:') && text.includes('Available tool tag names:')) || (() => { const n = text.trimStart(); if (!n) return false; return ['Tool call format reminder:', 'Available tool tag names:', 'These listed tools are executable by the extension.', 'To call a tool, use ONLY the direct XML tag', 'For MCP tools, prefer the short tag name', 'For local file paths, use forward slashes', 'Do not use <invoke name="...">', 'Do not put executable tool XML'].some(p => n.startsWith(p)); })();
  }

  function sanitizeInternalPromptText(text, fallbackVisiblePrompt) {
    const visiblePrompt = extractVisibleUserPrompt(text);
    if (visiblePrompt !== null) return visiblePrompt;
    const n = text.trimStart();
    if (!n) return text;
    if (['Tool call format reminder:', 'Available tool tag names:', 'These listed tools are executable by the extension.', 'To call a tool, use ONLY the direct XML tag', 'For MCP tools, prefer the short tag name', 'For local file paths, use forward slashes', 'Do not use <invoke name="...">', 'Do not put executable tool XML'].some(p => n.startsWith(p))) return '';
    if (text.includes('Tool call format reminder:') && text.includes('Available tool tag names:')) {
      const headingIdx = text.indexOf('Tool call format reminder:');
      const delIdx = text.lastIndexOf('\n---', headingIdx);
      return (delIdx === -1 ? headingIdx : delIdx) > 0 ? text.slice(0, (delIdx === -1 ? headingIdx : delIdx)).trim() : text;
    }
    return text;
  }

  // ---------- from inline-agent/prompt.ts ----------
  function hasInlineAgentContinuationTags(content) {
    if (!content.includes('<original_task>') || !content.includes('</original_task>')) return false;
    return content.includes('<tool_results>') || content.includes('<tool_results_so_far>');
  }

  function isInlineAgentContinuationPrompt(content) {
    if (!hasInlineAgentContinuationTags(content)) return false;
    return content.includes('\u5DE5\u5177\u7EED\u8DD1\u4EFB\u52A1') || content.includes('\u5DE5\u5177\u7ED3\u679C') || content.includes('Continue like a real agent') || content.includes('tool results') || content.includes('do not call any tools') || content.includes('\u4E0D\u8981\u8C03\u7528\u4EFB\u4F55\u5DE5\u5177');
  }

  function replaceTaskCompleteBlocks(text) {
    return text.replace(TASK_COMPLETE_BLOCK_RE, (_match, body) => {
      try {
        const parsed = JSON.parse(body);
        return typeof parsed.summary === 'string' ? parsed.summary : body.trim();
      } catch { return body.trim(); }
    });
  }

  // ---------- from history-cleanup.ts ----------
  function isInternalManagedAgentContent(content) {
    if (content.includes(OMD_MANAGED_AGENT_PROMPT_MARKER)) return true;
    if (content.includes('Oh My DeepSeek \u6258\u7BA1 Agent Runner') && content.includes('<tool_results>')) return true;
    if (isInlineAgentContinuationPrompt(content)) return true;
    return content.includes('Tool call format reminder:') && content.includes('Available tool tag names:') && content.includes('<original_user_task>') && content.includes('</original_user_task>');
  }

  function isInternalManagedAgentMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (typeof msg.content === 'string' && isInternalManagedAgentContent(msg.content)) return true;
    if (!Array.isArray(msg.fragments)) return false;
    return msg.fragments.some((frag) => typeof frag?.content === 'string' && isInternalManagedAgentContent(frag.content));
  }

  function isRemovableInternalManagedAgentMessage(msg) {
    return isInternalManagedAgentMessage(msg) && !isInlineAgentContinuationMessage(msg);
  }

  function isInlineAgentContinuationMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (typeof msg.content === 'string' && isInlineAgentContinuationPrompt(msg.content)) return true;
    if (!Array.isArray(msg.fragments)) return false;
    return msg.fragments.some((frag) => typeof frag?.content === 'string' && isInlineAgentContinuationPrompt(frag.content));
  }

  function sanitizeInlineAgentContinuationMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (!isInlineAgentContinuationMessage(msg)) {
      const allFrag = [typeof msg.content === 'string' ? msg.content : '', ...(Array.isArray(msg.fragments) ? msg.fragments.map(f => f.content || '') : [])].join('');
      if (!allFrag.includes('<original_task>') || !allFrag.includes('<tool_results>')) return;
      if (typeof msg.content === 'string') { msg.content = INLINE_AGENT_CONTINUATION_PLACEHOLDER; return; }
      if (Array.isArray(msg.fragments)) { for (const frag of msg.fragments) { if (frag && typeof frag.content === 'string') frag.content = ''; } return; }
      return;
    }
    if (typeof msg.content === 'string' && isInlineAgentContinuationPrompt(msg.content)) {
      msg.content = INLINE_AGENT_CONTINUATION_PLACEHOLDER;
    }
    if (!Array.isArray(msg.fragments)) return;
    let replaced = false;
    for (const frag of msg.fragments) {
      if (!frag || typeof frag.content !== 'string' || !isInlineAgentContinuationPrompt(frag.content)) continue;
      frag.content = replaced ? '' : INLINE_AGENT_CONTINUATION_PLACEHOLDER;
      replaced = true;
    }
  }

  function sanitizeStoredControlText(text, options) {
    const sanitized = sanitizeInternalPromptText(text);
    return options.replaceTaskComplete ? replaceTaskCompleteBlocks(sanitized) : sanitized;
  }

  function sanitizeStoredMessageInternalPrompt(msg, options) {
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.content === 'string') msg.content = sanitizeStoredControlText(msg.content, options);
    if (!Array.isArray(msg.fragments)) return;
    const textFrags = msg.fragments.filter((f) => f && typeof f.content === 'string');
    if (textFrags.length === 0) return;
    const joined = textFrags.map((f) => f.content).join('');
    const sanitizedJoined = sanitizeStoredControlText(joined, options);
    if (sanitizedJoined !== joined) { textFrags.forEach((f, i) => { f.content = i === 0 ? sanitizedJoined : ''; }); return; }
    for (const frag of textFrags) frag.content = sanitizeStoredControlText(frag.content, options);
  }

  function collectInlineAgentContinuationMessageIds(messages) {
    const ids = new Set();
    for (const msg of messages) {
      if (!isInlineAgentContinuationMessage(msg)) continue;
      const id = getStoredMessageId(msg);
      if (id !== null) ids.add(id);
    }
    return ids;
  }

  function shouldReplaceStoredTaskCompleteBlocks(msg, inlineAgentContinuationMessageIds) {
    if (!isAssistantStoredMessage(msg)) return false;
    const parentId = getStoredMessageParentId(msg);
    return parentId !== null && inlineAgentContinuationMessageIds.has(parentId);
  }

  function getStoredMessageParentId(msg) {
    return firstStoredMessageId(msg?.parent_id, msg?.parent_message_id, msg?.parentMessageId);
  }

  // ---------- from history-cleanup.ts (stripToolCallsFromHistory + helpers) ----------
  const RESTORE_FULL_PARSE_MAX_LENGTH = 120_000;
  const RESTORE_CONTENT_MAX_LENGTH = 8000;
  const RESTORE_RAW_MAX_LENGTH = 512;
  const RESTORE_PAYLOAD_STRING_MAX_LENGTH = 2048;
  const RESTORE_PAYLOAD_STRING_PREVIEW_LENGTH = 240;
  const RESTORE_PAYLOAD_ARRAY_MAX_ITEMS = 20;
  const RESTORE_PAYLOAD_OBJECT_MAX_KEYS = 40;
  const RESTORE_PAYLOAD_MAX_DEPTH = 6;
  const RESTORE_OMITTED_PAYLOAD_RAW = '...[restore payload omitted]';
  let _onToolCallsRestored = () => {};
  function getOnToolCallsRestored() { return _onToolCallsRestored; }

  function stripToolCallsFromHistory(json, options) {
    if (!json || !json.data) return;
    const data = json.data.biz_data || json.data;
    const messages = data.chat_messages;
    if (!Array.isArray(messages)) return;
    const restoredRecords = [];
    stripMessageToolCalls(messages, restoredRecords, options.toolDescriptors);
    if (restoredRecords.length > 0) options.onToolCallsRestored(restoredRecords);
  }

  function stripToolCallsFromIDBResult(result, options) {
    const restoredRecords = [];
    if (Array.isArray(result)) { for (const item of result) stripSingleIDBRecord(item, restoredRecords, options.toolDescriptors); }
    else { stripSingleIDBRecord(result, restoredRecords, options.toolDescriptors); }
    if (restoredRecords.length > 0) options.onToolCallsRestored(restoredRecords);
  }

  function stripSingleIDBRecord(record, restoredRecords, toolDescriptors) {
    if (!record || !record.data) return;
    const data = record.data;
    const messages = data.chat_messages;
    if (!Array.isArray(messages)) return;
    stripMessageToolCalls(messages, restoredRecords, toolDescriptors);
  }

  function stripMessageToolCalls(messages, restoredRecords, toolDescriptors) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      const text = typeof msg.content === 'string' ? msg.content : (Array.isArray(msg.fragments) ? msg.fragments.map(f => f.content || '').join('') : '');
      if (text.includes('<original_task>') && text.includes('<tool_results>')) {
        if (isUserStoredMessage(msg)) { messages.splice(i, 1); continue; }
        const endTag = '</tool_results>';
        const endIdx = text.indexOf(endTag);
        if (endIdx !== -1) {
          const clean = text.slice(endIdx + endTag.length).trim();
          if (typeof msg.content === 'string') msg.content = clean;
          else if (Array.isArray(msg.fragments)) { msg.fragments.length = 0; msg.fragments.push({ content: clean }); }
        }
      }
    }
    const visibleMessages = messages.filter((msg) => !isRemovableInternalManagedAgentMessage(msg));
    if (visibleMessages.length !== messages.length) {
      messages.splice(0, messages.length, ...visibleMessages);
    }
    let assistantMessageIndex = 0;
    const inlineAgentContinuationMessageIds = collectInlineAgentContinuationMessageIds(visibleMessages);
    visibleMessages.forEach((msg, index) => {
      const replaceTaskComplete = shouldReplaceStoredTaskCompleteBlocks(msg, inlineAgentContinuationMessageIds);
      const shouldRestoreToolCalls = !replaceTaskComplete;
      sanitizeInlineAgentContinuationMessage(msg);
      sanitizeStoredMessageInternalPrompt(msg, { replaceTaskComplete });
      const hasStoredToolCall = storedMessageHasToolCallMarker(msg, toolDescriptors);
      const isAssistant = isAssistantStoredMessage(msg) || hasStoredToolCall;
      const currentAssistantMessageIndex = isAssistant ? assistantMessageIndex++ : null;
      const metadata = createMessageRestoreMetadata(msg, index, currentAssistantMessageIndex);
      const messageKey = getMessageRestoreKey(msg, index);
      const contentProcessed = typeof msg.content === 'string' && hasToolCallMarker(msg.content, toolDescriptors);
      if (contentProcessed) {
        if (shouldRestoreToolCalls) {
          const record = collectToolCallRestoreRecord(msg.content, `${messageKey}:content`, toolDescriptors, metadata);
          if (record) restoredRecords.push(record);
        }
        msg.content = stripToolCallsForHistoryText(msg.content, toolDescriptors);
      }
      if (msg.fragments && Array.isArray(msg.fragments)) {
        if (contentProcessed) return;
        
        msg.fragments.forEach((frag, fragIndex) => {
          if (typeof frag.content === 'string' && hasToolCallMarker(frag.content, toolDescriptors)) {
            if (shouldRestoreToolCalls) {
              const record = collectToolCallRestoreRecord(frag.content, `${messageKey}:fragment:${fragIndex}`, toolDescriptors, metadata);
              if (record) restoredRecords.push(record);
            }
            frag.content = stripToolCallsForHistoryText(frag.content, toolDescriptors);
          }
        });
      }
    });
  }

  function hasToolCallMarker(text, toolDescriptors) {
    if (!text.includes('<')) return false;
    if (text.includes('｜DSML｜')) return true;
    const catalog = createToolInvocationCatalog(toolDescriptors);
    return hasXmlToolMarkerInText(text, catalog);
  }

  function hashString(value) {
    let hash = 0;
    for (let i = 0; i < value.length; i++) hash = (hash * 31 + value.charCodeAt(i)) | 0;
    return Math.abs(hash).toString(36);
  }

  function getMessageRestoreKey(msg, index) {
    return String(msg?.id ?? msg?.message_id ?? msg?.uuid ?? msg?.parent_message_id ?? index);
  }

  function createMessageRestoreMetadata(msg, messageIndex, assistantMessageIndex) {
    return {
      messageId: msg?.id ?? msg?.message_id ?? msg?.messageId ?? msg?.uuid ?? null,
      parentMessageId: msg?.parent_id ?? msg?.parent_message_id ?? msg?.parentMessageId ?? null,
      messageIndex,
      assistantMessageIndex,
      role: firstString(msg?.message_role, msg?.role, msg?.type),
    };
  }

  function storedMessageHasToolCallMarker(msg, toolDescriptors) {
    if (typeof msg?.content === 'string' && hasToolCallMarker(msg.content, toolDescriptors)) return true;
    if (!Array.isArray(msg?.fragments)) return false;
    return msg.fragments.some((frag) => typeof frag?.content === 'string' && hasToolCallMarker(frag.content, toolDescriptors));
  }

  function collectToolCallRestoreRecord(text, key, toolDescriptors, metadata) {
    if (!hasToolCallMarker(text, toolDescriptors)) return null;
    let calls; let content;
    if (text.length > RESTORE_FULL_PARSE_MAX_LENGTH) {
      const catalog = createToolInvocationCatalog(toolDescriptors);
      const blocks = findLightweightToolBlocks(text, catalog);
      calls = createLightweightToolCalls(blocks, catalog);
      content = stripToolBlocksFromText(text, blocks);
    } else {
      calls = extractToolCalls(text, { descriptors: toolDescriptors });
      content = stripToolCalls(text, { descriptors: toolDescriptors });
    }
    if (calls.length === 0) return null;
    const restoreCalls = calls.map(sanitizeToolCallForRestoreRecord);
    const id = hashString([key, hashString(content), restoreCalls.map(createToolCallRestoreSignature).join('\n')].join('\n'));
    return { id, calls: restoreCalls, content: clampText(content, RESTORE_CONTENT_MAX_LENGTH), source: 'history', metadata };
  }

  function createLightweightToolCalls(blocks, catalog) {
    const calls = [];
    for (const block of blocks) {
      for (const invocationName of block.invocationNames) {
        calls.push(createToolCallFromInvocation(invocationName, {}, createOmittedToolCallRaw(invocationName), catalog));
      }
    }
    return calls;
  }

  function stripToolCallsForHistoryText(text, toolDescriptors) {
    if (text.length <= RESTORE_FULL_PARSE_MAX_LENGTH) return stripToolCalls(text, { descriptors: toolDescriptors });
    const catalog = createToolInvocationCatalog(toolDescriptors);
    const blocks = findLightweightToolBlocks(text, catalog);
    return stripToolBlocksFromText(text, blocks);
  }

  function stripToolBlocksFromText(text, blocks) {
    if (blocks.length === 0) return text.trim();
    const parts = [];
    let cursor = 0;
    for (const block of blocks) { parts.push(text.slice(cursor, block.start)); cursor = block.end; }
    parts.push(text.slice(cursor));
    return parts.join('').trim();
  }

  function findLightweightToolBlocks(text, catalog) {
    const blocks = findXmlToolBlocks(text, catalog).sort((a, b) => a.start - b.start || b.end - a.end);
    const nonOverlapping = [];
    let cursor = 0;
    for (const block of blocks) { if (block.start < cursor) continue; nonOverlapping.push(block); cursor = block.end; }
    return nonOverlapping;
  }

  function findXmlToolBlocks(text, catalog) {
    const blocks = [];
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const openIndex = text.indexOf('<', searchFrom);
      if (openIndex === -1) break;
      const tagEnd = text.indexOf('>', openIndex + 1);
      if (tagEnd === -1) break;
      const invocationName = text.slice(openIndex + 1, tagEnd);
      if (!catalog.descriptorByInvocationName.has(invocationName)) { searchFrom = invocationName.includes('<') ? openIndex + 1 : tagEnd + 1; continue; }
      const closeTag = getToolCloseTag(invocationName);
      const closeIndex = text.indexOf(closeTag, tagEnd + 1);
      if (closeIndex === -1) { searchFrom = tagEnd + 1; continue; }
      blocks.push({ start: openIndex, end: closeIndex + closeTag.length, invocationNames: [invocationName] });
      searchFrom = closeIndex + closeTag.length;
    }
    return blocks;
  }

  function hasXmlToolMarkerInText(text, catalog) {
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const openIndex = text.indexOf('<', searchFrom);
      if (openIndex === -1) return false;
      const tagEnd = text.indexOf('>', openIndex + 1);
      if (tagEnd === -1) return false;
      const nameStart = text[openIndex + 1] === '/' ? openIndex + 2 : openIndex + 1;
      const invocationName = text.slice(nameStart, tagEnd);
      if (catalog.descriptorByInvocationName.has(invocationName)) return true;
      searchFrom = invocationName.includes('<') ? openIndex + 1 : tagEnd + 1;
    }
    return false;
  }

  function createOmittedToolCallRaw(invocationName) {
    return [getToolOpenTag(invocationName), RESTORE_OMITTED_PAYLOAD_RAW, getToolCloseTag(invocationName)].join('\n');
  }

  function sanitizeToolCallForRestoreRecord(call) {
    return { ...call, raw: clampText(call.raw, RESTORE_RAW_MAX_LENGTH) ?? '', payload: sanitizeRestorePayload(call.payload) };
  }

  function sanitizeRestorePayload(payload) {
    const sanitized = sanitizeRestoreValue(payload, 0);
    return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
  }

  function sanitizeRestoreValue(value, depth) {
    if (typeof value === 'string') return sanitizeRestoreString(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= RESTORE_PAYLOAD_MAX_DEPTH) return { __omdRestoreMaxDepth: true };
    if (Array.isArray(value)) {
      const items = value.slice(0, RESTORE_PAYLOAD_ARRAY_MAX_ITEMS).map((item) => sanitizeRestoreValue(item, depth + 1));
      if (value.length <= RESTORE_PAYLOAD_ARRAY_MAX_ITEMS) return items;
      return [...items, { __omdRestoreOmittedItems: value.length - RESTORE_PAYLOAD_ARRAY_MAX_ITEMS }];
    }
    const entries = Object.entries(value).slice(0, RESTORE_PAYLOAD_OBJECT_MAX_KEYS).map(([entryKey, entryValue]) => [entryKey, sanitizeRestoreValue(entryValue, depth + 1)]);
    if (Object.keys(value).length > RESTORE_PAYLOAD_OBJECT_MAX_KEYS) entries.push(['__omdRestoreOmittedKeys', Object.keys(value).length - RESTORE_PAYLOAD_OBJECT_MAX_KEYS]);
    return Object.fromEntries(entries);
  }

  function sanitizeRestoreString(value) {
    if (value.length <= RESTORE_PAYLOAD_STRING_MAX_LENGTH) return value;
    return { __omdRestoreTruncatedText: true, length: value.length, hash: hashString(value), preview: value.slice(0, RESTORE_PAYLOAD_STRING_PREVIEW_LENGTH) };
  }

  function createToolCallRestoreSignature(call) {
    return `${call.provider?.id ?? ''}:${call.name}:${call.invocationName ?? ''}:${JSON.stringify(call.payload)}`;
  }

  function clampText(value, maxLength) {
    if (!value) return value;
    return value.length > maxLength ? `${value.slice(0, maxLength)}\n...[truncated]` : value;
  }

  function isUserStoredMessage(msg) {
    const role = firstString(msg?.message_role, msg?.role, msg?.type);
    return role === 'user' || role === 'system';
  }

  function isAssistantStoredMessage(msg) {
    return firstString(msg?.message_role, msg?.role, msg?.type)?.toLowerCase() === 'assistant';
  }

  function getStoredMessageId(msg) {
    return firstStoredMessageId(msg?.id, msg?.message_id, msg?.messageId, msg?.uuid);
  }

  function firstStoredMessageId(...values) {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) return value;
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
    return null;
  }

  function firstString(...values) {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) return value;
    }
    return null;
  }

  // ---------- render-tool-restore: scheduleRenderRestoredToolBlocks etc ----------
  let restoredToolRecords = new Map();
  let restoredRenderTimer = null;
  let restoredRenderAttempts = 0;
  const ASSISTANT_RESPONSE_CONTENT_SELECTOR = '._74c0879, .ds-assistant-message-main-content';
  const REASONING_HOST_META_RE = /\b(?:reason|reasoning|think|thinking|thought)\b/i;
  const REASONING_HOST_TEXT_RE = /^(?:已思考|思考中|正在思考|thinking|reasoning|thought)(?:[（(:：]|$)/i;

  function scheduleRenderRestoredToolBlocks() {
    if (restoredRenderTimer) return;
    restoredRenderTimer = setTimeout(() => {
      restoredRenderTimer = null;
      const missing = renderRestoredToolBlocks();
      if (missing > 0 && restoredRenderAttempts < 20) { restoredRenderAttempts++; scheduleRenderRestoredToolBlocks(); return; }
      restoredRenderAttempts = 0;
    }, restoredRenderAttempts === 0 ? 0 : 250);
  }

  function renderRestoredToolBlocks() {
    injectToolBlockStyles();
    const messages = getAssistantMessages();
    if (messages.length === 0) return restoredToolRecords.size;
    let missing = 0;
    const usedMessages = new Set();
    const renderedIds = new Set();
    for (const record of restoredToolRecords.values()) {
      const dedupKey = hashString(JSON.stringify(record.calls || record.executions?.map(e => ({ name: e.name, provider: e.provider, detail: e.result?.detail }))));
      if (renderedIds.has(dedupKey)) continue;
      if (findRestoredToolBlock(record.id)) continue;
      renderedIds.add(dedupKey);
    const target = findRestoredToolTarget(record, messages, usedMessages);
    if (!target) { missing++; continue; }
      const executions = getRestoredExecutions(record);
      if (executions.length === 0) continue;
      const block = createToolBlockShell({ restoreId: record.id, collapsed: true });
      updateToolBlockContent(block, executions);
      appendToolBlockToMessage(target, block);
      usedMessages.add(target);
    }
    cleanRenderedToolCalls();
    return missing;
  }

  function findRestoredToolBlock(id) {
    for (const block of document.querySelectorAll('.omd-tool-block[data-omd-tool-key]')) {
      if (block.getAttribute('data-omd-tool-key') === id) return block;
    }
    return null;
  }

  function getRestoredExecutions(record) {
    if (record.executions?.length) return record.executions.map((exe) => normalizeRestoredToolExecution(exe));
    return (record.calls ?? []).map((call) => ({
      name: call.name, provider: call.provider, descriptorId: call.descriptorId,
      result: summarizeRestoredToolCall(call),
    }));
  }

  function summarizeRestoredToolCall(call) {
    const detail = getRestoredPayloadDetail(call.payload);
    return { ok: true, summary: call.name, detail };
  }

  function getRestoredPayloadDetail(payload) {
    const primary = payload.filename ?? payload.name ?? payload.content ?? payload.id ?? '';
    if (typeof primary === 'string') return primary;
    const preview = getRestoreTruncatedPreview(primary);
    return preview || '';
  }

  function hasRestoreOmittedPayload(value) {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(hasRestoreOmittedPayload);
    const record = value;
    if (record.__omdRestoreTruncatedText === true || typeof record.__omdRestoreOmittedItems === 'number' || typeof record.__omdRestoreOmittedKeys === 'number' || record.__omdRestoreMaxDepth === true) return true;
    return Object.values(record).some(hasRestoreOmittedPayload);
  }

  function getRestoreTruncatedPreview(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
    const preview = value.preview;
    return typeof preview === 'string' ? preview : '';
  }

  function getAssistantMessages() {
    const messages = Array.from(document.querySelectorAll('.ds-message'));
    const assistantMessages = messages.filter((msg) => getAssistantContentHosts(msg).length > 0);
    return assistantMessages.length > 0 ? assistantMessages : messages;
  }

  function getAssistantResponseHost(message) {
    const hosts = getAssistantContentHosts(message);
    if (hosts.length === 0) return message;
    const responseHosts = hosts.filter((host) => !looksLikeReasoningContentHost(host));
    return responseHosts[responseHosts.length - 1] ?? hosts[hosts.length - 1] ?? message;
  }

  function getAssistantContentHosts(message) {
    return Array.from(message.querySelectorAll(ASSISTANT_RESPONSE_CONTENT_SELECTOR)).filter((host) => !host.parentElement?.closest(ASSISTANT_RESPONSE_CONTENT_SELECTOR));
  }

  function looksLikeReasoningContentHost(host) {
    const metadata = [host.className, host.parentElement?.className ?? '', host.getAttribute('aria-label') ?? '', host.getAttribute('data-testid') ?? '', host.getAttribute('data-role') ?? ''].join(' ');
    if (REASONING_HOST_META_RE.test(metadata)) return true;
    const firstText = getFirstMeaningfulChildText(host);
    return REASONING_HOST_TEXT_RE.test(firstText);
  }

  function getFirstMeaningfulChildText(host) {
    for (const child of Array.from(host.childNodes)) {
      const text = (child.textContent ?? '').trim();
      if (text) return text.slice(0, 80);
    }
    return (host.textContent ?? '').trim().slice(0, 80);
  }

  function normalizeText(value) { return (value ?? '').replace(/\s+/g, '').trim(); }

  function getCurrentChatSessionId() {
    const match = location.pathname.match(/\/(?:a\/)?chat\/s\/([^/?#]+)/);
    if (!match?.[1]) return null;
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
  }

  function getToolBlockUrl() { return location.origin + location.pathname + location.search; }

  function getChatSessionIdFromUrl(url) {
    try {
      const parsed = new URL(url, location.origin);
      const match = parsed.pathname.match(/\/(?:a\/)?chat\/s\/([^/?#]+)/);
      if (!match?.[1]) return null;
      return decodeURIComponent(match[1]);
    } catch { return null; }
  }

  function getToolRecordChatSessionId(record) {
    const metadataSessionId = record.metadata?.chatSessionId;
    if (typeof metadataSessionId === 'string' && metadataSessionId) return metadataSessionId;
    if (!record.url) return null;
    return getChatSessionIdFromUrl(record.url);
  }

  function isToolRecordOnCurrentRoute(record, currentUrl) {
    if (currentUrl === undefined) currentUrl = getToolBlockUrl();
    const chatSessionId = getToolRecordChatSessionId(record);
    if (chatSessionId) return getCurrentChatSessionId() === chatSessionId;
    return record.url === currentUrl;
  }

  function getToolRecordAssistantMessageId(record) {
    return firstMetadataId(record.metadata?.assistantMessageId, record.metadata?.messageId);
  }

  function getToolRecordParentMessageId(record) {
    return firstMetadataId(record.metadata?.parentMessageId);
  }

  function firstMetadataId(...values) {
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  }

  function getToolRecordSignature(record) {
    const calls = record.calls;
    if (calls?.length) return calls.map((call) => (call.provider?.id ?? '') + ':' + call.name + ':' + JSON.stringify(call.payload)).join('|');
    const executions = record.executions;
    if (executions?.length) return executions.map((execution) => (execution.provider?.id ?? '') + ':' + execution.name).join('|');
    return null;
  }

  function haveMatchingToolSignatures(a, b) {
    const aSig = getToolRecordSignature(a);
    const bSig = getToolRecordSignature(b);
    if (!aSig || !bSig) return false;
    return aSig === bSig;
  }

  function preferNonEmptyText(primary, fallback) {
    return primary && normalizeText(primary).length > 0 ? primary : fallback;
  }

  function mergeToolRestoreRecords(existing, incoming) {
    return {
      ...existing, ...incoming,
      id: existing.id,
      source: existing.source === 'storage' || incoming.source === 'storage' ? 'storage' : existing.source ?? incoming.source,
      content: preferNonEmptyText(incoming.content, existing.content),
      calls: incoming.calls?.length ? incoming.calls : existing.calls,
      executions: incoming.executions?.length ? incoming.executions : existing.executions,
      metadata: { ...(existing.metadata ?? {}), ...(incoming.metadata ?? {}) },
    };
  }

  function isCompatibleToolRestoreRecord(a, b) {
    const aMessageId = getToolRecordAssistantMessageId(a);
    const bMessageId = getToolRecordAssistantMessageId(b);
    if (aMessageId && bMessageId && aMessageId === bMessageId) return true;
    const aParentId = getToolRecordParentMessageId(a);
    const bParentId = getToolRecordParentMessageId(b);
    if (aParentId && bParentId && aParentId === bParentId && haveMatchingToolSignatures(a, b)) return true;
    const aContent = normalizeText(a.content);
    const bContent = normalizeText(b.content);
    return aContent.length >= 12 && bContent.length >= 12 && (aContent.includes(bContent.slice(0, 80)) || bContent.includes(aContent.slice(0, 80))) && haveMatchingToolSignatures(a, b);
  }

  function findCompatibleRestoredToolRecordId(record) {
    for (const [id, existing] of restoredToolRecords) {
      if (isCompatibleToolRestoreRecord(existing, record)) return id;
    }
    return null;
  }

  function findRestoredToolTarget(record, messages, usedMessages) {
    const content = normalizeText(record.content);
    const snippet = content.slice(0, 80);
    const isSameRoute = isToolRecordOnCurrentRoute(record);
    const messageIdMatched = findRestoredToolTargetByMessageId(record, messages, usedMessages);
    if (messageIdMatched) return messageIdMatched;
    if (snippet.length >= 12) {
      const matched = messages.find((msg) => { if (usedMessages.has(msg)) return false; return normalizeText(msg.textContent ?? '').includes(snippet); });
      if (matched) return matched;
    }
    const indexed = findRestoredToolTargetByAssistantIndex(record, messages, usedMessages);
    if (indexed) return indexed;
    if (!isSameRoute) return null;
    if (record.source === 'storage') return null;
    return messages.find((msg) => !usedMessages.has(msg)) ?? null;
  }

  function findRestoredToolTargetByMessageId(record, messages, usedMessages) {
    const messageId = record.metadata?.messageId ?? null;
    if (!messageId) return null;
    return messages.find((msg) => { if (usedMessages.has(msg)) return false; return elementHasMessageId(msg, messageId); }) ?? null;
  }

  function findRestoredToolTargetByAssistantIndex(record, messages, usedMessages) {
    const assistantMessageIndex = record.metadata?.assistantMessageIndex;
    if (typeof assistantMessageIndex !== 'number' || !Number.isInteger(assistantMessageIndex) || assistantMessageIndex < 0) return null;
    const msg = messages[assistantMessageIndex];
    if (!msg || usedMessages.has(msg)) return null;
    return msg;
  }

  function elementHasMessageId(element, messageId) {
    const candidates = [element, ...Array.from(element.querySelectorAll('[data-message-id], [data-messageid], [data-id], [data-ds-message-id], [id]'))];
    return candidates.some((candidate) => {
      const attrs = [candidate.getAttribute('data-message-id'), candidate.getAttribute('data-messageid'), candidate.getAttribute('data-id'), candidate.getAttribute('data-ds-message-id'), candidate.getAttribute('id')];
      return attrs.some((v) => v === messageId || v?.endsWith('-' + messageId));
    });
  }

  function cleanRenderedToolCalls() {
    const messages = document.querySelectorAll('.ds-message');
    for (const msg of messages) {
      const stacks = msg.querySelectorAll('.omd-tool-block + .omd-tool-block');
      for (const stack of stacks) {
        const prev = stack.previousElementSibling;
        if (prev && prev.classList.contains('omd-tool-block')) {
          prev.querySelector('.omd-tool-block-body')?.append(...Array.from(stack.querySelector('.omd-tool-block-body')?.children ?? []));
          stack.remove();
        }
      }
    }
  }

  function appendToolBlockToMessage(message, block) {
    const host = getAssistantResponseHost(message);
    host.appendChild(block);
  }

  function renderToolSchemas(catalog) {
    const enabled = catalog.descriptors.filter(d => !_isToolDisabled(d));
    if (enabled.length === 0) return '';
    return enabled.map(d => {
      const ex = {};
      if (d.inputSchema?.properties) {
        const req = d.inputSchema.required || Object.keys(d.inputSchema.properties);
        req.forEach(k => {
          const p = d.inputSchema.properties[k]; if (!p) return;
          const t = Array.isArray(p.type) ? p.type[0] : p.type;
          if (t === 'string') ex[k] = p.enum?.[0] || 'value';
          else if (t === 'number' || t === 'integer') ex[k] = 0;
          else if (t === 'boolean') ex[k] = false;
          else if (t === 'array') ex[k] = [];
          else ex[k] = {};
        });
      }
      const n = d.invocationName || d.name;
      const accepted = d.name !== n ? n + ', ' + d.name : n;
      return `### Tool ${n}\nTitle: ${d.title}\nDescription: ${d.description}\nAccepted tag names: ${accepted}\nValid call format for ${n}:\n<${n}>\n${JSON.stringify(ex, null, 2)}\n</${n}>\nInvalid formats: <invoke name="${n}">...</invoke>, <tool_call>...</tool_call>\nParameters JSON Schema: ${JSON.stringify(d.inputSchema)}`;
    }).join('\n\n');
  }

  function renderToolFormatReminder(catalog) {
    const enabled = catalog.descriptors.filter(d => !_isToolDisabled(d));
    if (enabled.length === 0) return '';
    const names = enabled.map(d => d.invocationName || d.name);
    return `\n\nOnly call these tools when needed: ${names.join(', ')}`;
  }

  let _toolDescriptors = [];
  let _toolCatalog = null;
  function _ensureToolCatalog() {
    if (!_toolCatalog) _toolCatalog = createToolInvocationCatalog(_toolDescriptors);
    return _toolCatalog;
  }

  function extractTokenUsageFromParsed(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.o === 'BATCH' && Array.isArray(parsed.v)) {
      for (const item of parsed.v) {
        const t = extractTokenUsageFromParsed(item);
        if (t) return t;
      }
      return null;
    }
    if (parsed.p === 'accumulated_token_usage' && typeof parsed.v === 'number') return parsed.v;
    if (parsed.p === 'response/accumulated_token_usage' && typeof parsed.v === 'number') return parsed.v;
    if (parsed.p === 'response' && parsed.v && typeof parsed.v === 'object') {
      const vu = parsed.v;
      if (typeof vu.accumulated_token_usage === 'number') return vu.accumulated_token_usage;
    }
    if (typeof parsed.v === 'object' && parsed.v?.response?.accumulated_token_usage != null) {
      return parsed.v.response.accumulated_token_usage;
    }
    return null;
  }

  function _isToolDisabled(descriptor) {
    return _disabledTools.has(descriptor.invocationName || descriptor.name);
  }

  function _setToolDisabled(descriptor, disabled) {
    const name = descriptor.invocationName || descriptor.name;
    if (disabled) _disabledTools.add(name); else _disabledTools.delete(name);
    GM_setValue(K_DISABLED_TOOLS, [..._disabledTools]);
  }

  function _getEnabledDescriptors() {
    return _toolDescriptors.filter(d => !_isToolDisabled(d));
  }

  function registerTool(descriptor) {
    _toolDescriptors.push(descriptor);
    _toolCatalog = null;
    _ensureToolCatalog();
  }

  // ── Memory System ──

  const MEMORY_TYPES = ['user', 'feedback', 'topic', 'reference'];
  const MEMORY_TOKEN_BUDGET = 2000;
  const STOP_WORDS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been',
    'it', 'this', 'that', 'to', 'of', 'in', 'for', 'on', 'with', 'at', 'by', 'from',
    'as', 'and', 'or', '但', '是', '的', '了', '在', '和', '也', '就', '都', '而', '及',
    '与', '着', '或', '一个', '没有', '我们', '你们', '他们', '它们', '自己']);

  function _saveMemories() { GM_setValue(K_MEMORIES, _memories); }

  function _addMemory(mem) {
    const m = { ...mem, id: _nextMemoryId++, createdAt: Date.now(), updatedAt: Date.now(), accessCount: 0, lastAccessedAt: Date.now() };
    _memories.push(m);
    if (_memories.length > 100) {
      _memories.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.lastAccessedAt - a.lastAccessedAt);
      _memories = _memories.slice(0, 100);
    }
    _saveMemories();
    return m;
  }

  function _updateMemory(id, patch) {
    const m = _memories.find(mm => mm.id === id);
    if (!m) return null;
    Object.assign(m, patch, { updatedAt: Date.now() });
    _saveMemories();
    return m;
  }

  function _deleteMemory(id) {
    const idx = _memories.findIndex(mm => mm.id === id);
    if (idx < 0) return false;
    _memories.splice(idx, 1);
    _saveMemories();
    return true;
  }

  function _touchMemories(ids) {
    const now = Date.now();
    for (const m of _memories) {
      if (ids.includes(m.id)) { m.accessCount++; m.lastAccessedAt = now; }
    }
    _saveMemories();
  }

  function _segmentText(text) {
    const words = text.toLowerCase().split(/[\s,，。！？；：、\-_/]+/).filter(w => w.length > 1 && !STOP_WORDS.has(w));
    return words;
  }

  function _keywordScore(promptWords, memory) {
    const ps = new Set(promptWords);
    let tagHits = 0;
    for (const tag of memory.tags || []) {
      const tl = tag.toLowerCase();
      if (ps.has(tl)) tagHits++;
    }
    const nameWords = _segmentText(memory.name || '');
    let nameHits = 0;
    for (const w of nameWords) { if (ps.has(w)) nameHits++; }
    const contentWords = _segmentText(memory.content || '');
    let contentHits = 0;
    for (const w of contentWords) { if (ps.has(w)) contentHits++; }
    return tagHits * 20 + nameHits * 15 + contentHits * 5;
  }

  function _decayScore(memory) {
    const days = (Date.now() - memory.lastAccessedAt) / 86400000;
    return Math.min(memory.accessCount || 0, 20) + Math.max(0, 10 - days * 0.1);
  }

  function _selectMemories(prompt, count) {
    if (_memories.length === 0) return [];
    const words = _segmentText(prompt);
    const scored = _memories.map(m => ({
      memory: m,
      score: (m.pinned ? 1000 : 0) + _keywordScore(words, m) + _decayScore(m) + (Date.now() - m.lastAccessedAt < 3600000 ? 5 : 0),
    }));
    scored.sort((a, b) => b.score - a.score);
    const budget = count || MEMORY_TOKEN_BUDGET;
    const selected = []; let remaining = budget;
    for (const { memory } of scored) {
      const cost = memory.name.length + memory.content.length;
      if (remaining - cost < 0 && selected.length > 0) break;
      selected.push(memory); remaining -= cost;
    }
    return selected;
  }

  function _formatMemoryLine(m) {
    return `- [${m.type}] ${m.name || '(unnamed)'}: ${m.content}`;
  }

  function _formatMemoriesBlock(memories) {
    if (memories.length === 0) return '\u6682\u65E0\u76F8\u5173\u8BB0\u5FC6\u3002';
    return memories.map(_formatMemoryLine).join('\n');
  }

  // ── Memory Tool Descriptors & Executors ──

  let _memoryToolsRegistered = false;
  const _MEMORY_PROVIDER = { kind: 'local', id: 'omd-memory', displayName: 'Oh My Memory', transport: 'in_process' };

  function _registerMemoryTools() {
    if (_memoryToolsRegistered) return;
    _memoryToolsRegistered = true;
    registerTool({
      provider: _MEMORY_PROVIDER, name: 'memory_save', invocationName: 'memory_save',
      title: '保存记忆', description: '保存一条长期记忆，包括类型、名称、内容和标签',
      inputSchema: { type: 'object', properties: {
        type: { type: 'string', enum: MEMORY_TYPES, description: '记忆类型' },
        name: { type: 'string', description: '名称' },
        content: { type: 'string', description: '内容' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签' },
      }, required: ['type', 'content'], additionalProperties: false },
      execution: { mode: 'auto', enabled: true, risk: 'low', maxResultBytes: 1024 },
    });
    registerTool({
      provider: _MEMORY_PROVIDER, name: 'memory_update', invocationName: 'memory_update',
      title: '更新记忆', description: '更新已有记忆的内容或标签（通过 id 定位）',
      inputSchema: { type: 'object', properties: {
        id: { type: 'number', description: '记忆 ID' },
        name: { type: 'string', description: '新名称' },
        content: { type: 'string', description: '新内容' },
        tags: { type: 'array', items: { type: 'string' }, description: '新标签' },
        pinned: { type: 'boolean', description: '是否置顶' },
      }, required: ['id'], additionalProperties: false },
      execution: { mode: 'auto', enabled: true, risk: 'low', maxResultBytes: 1024 },
    });
    registerTool({
      provider: _MEMORY_PROVIDER, name: 'memory_delete', invocationName: 'memory_delete',
      title: '删除记忆', description: '删除指定 ID 的记忆',
      inputSchema: { type: 'object', properties: {
        id: { type: 'number', description: '要删除的记忆 ID' },
      }, required: ['id'], additionalProperties: false },
      execution: { mode: 'auto', enabled: true, risk: 'low', maxResultBytes: 512 },
    });
  }

  // ── Tool State & UI ──

  let toolBlockEl = null;
  let toolExecutions = [];
  let activeToolSession = null;

  function injectToolBlockStyles() {
    if (document.getElementById(TOOL_STYLE_ID)) return;
    const s = document.createElement('style'); s.id = TOOL_STYLE_ID;
    s.textContent = `
      .omd-tool-block { margin-top: 8px; }
      .omd-artifact-results { margin-top: 10px; display: flex; flex-direction: column; gap: 8px; }
      .omd-artifact-results:empty { display: none; }
      .omd-tool-block-header { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; color: var(--omd-muted); font-size: 14px; line-height: 20px; }
      .omd-tool-block-header:hover { color: var(--omd-text); }
      .omd-tool-block-icon { width: 16px; height: 16px; color: var(--omd-accent); flex-shrink: 0; }
      .omd-tool-block-title { font-weight: 500; color: inherit; }
      .omd-tool-block-chevron { width: 12px; height: 12px; color: inherit; transition: transform 0.2s ease; margin-left: 2px; }
      .omd-tool-block[data-collapsed="true"] .omd-tool-block-chevron { transform: rotate(-90deg); }
      .omd-tool-block-body { overflow: hidden; transition: max-height 0.25s ease, opacity 0.2s ease; max-height: 500px; opacity: 1; padding-left: 20px; margin-top: 6px; }
      .omd-tool-block[data-collapsed="true"] .omd-tool-block-body { max-height: 0; opacity: 0; margin-top: 0; }
      .omd-tool-block-item { display: flex; align-items: flex-start; gap: 8px; padding: 3px 0; font-size: 13px; color: var(--omd-text); line-height: 1.5; }
      .omd-tool-block-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--omd-accent); flex-shrink: 0; margin-top: 7px; }
      .omd-tool-block-item-text { flex: 1; min-width: 0; }
      .omd-tool-block-item-name { font-family: 'SF Mono', Monaco, Menlo, Consolas, monospace; font-size: 12px; color: var(--omd-accent); }
      .omd-tool-block-item-status.ok { color: #22c55e; }
      .omd-tool-block-item-status.err { color: #ef4444; }
      .omd-tool-block-item-detail { margin-top: 4px; padding: 6px 8px; max-height: min(52vh, 420px); border-radius: 6px; background: var(--omd-input-bg); color: var(--omd-muted); font-family: 'SF Mono', Monaco, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow: auto; overflow-wrap: anywhere; overscroll-behavior: contain; }`;
    document.head.appendChild(s);
  }

  function createToolBlockShell(options) {
    const block = document.createElement('div');
    if (options?.id) block.id = options.id;
    if (options?.restoreId) block.setAttribute('data-omd-tool-key', options.restoreId);
    block.className = 'omd-tool-block';
    block.setAttribute('data-collapsed', options?.collapsed ? 'true' : 'false');
    block.innerHTML = '<div class="omd-tool-block-header"><svg class="omd-tool-block-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg><span class="omd-tool-block-title"></span><svg class="omd-tool-block-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></div><div class="omd-tool-block-body"></div>';
    block.querySelector('.omd-tool-block-header').addEventListener('click', () => {
      const collapsed = block.getAttribute('data-collapsed') === 'true';
      block.setAttribute('data-collapsed', collapsed ? 'false' : 'true');
    });
    return block;
  }

  function updateToolBlockContent(block, executions) {
    const count = executions.length;
    block.querySelector('.omd-tool-block-title').textContent = '\u5DF2\u6267\u884C\u5DE5\u5177\uFF08' + count + '\u6B21\uFF09';
    const body = block.querySelector('.omd-tool-block-body'); body.innerHTML = '';
    for (const exec of executions) {
      const item = document.createElement('div'); item.className = 'omd-tool-block-item';
      const ok = exec.result?.ok !== false;
      item.innerHTML = '<div class="omd-tool-block-dot"></div><div class="omd-tool-block-item-text"><div><span class="omd-tool-block-item-name"></span><span class="omd-tool-block-item-status ' + (ok ? 'ok' : 'err') + '"></span></div></div>';
      item.querySelector('.omd-tool-block-item-name').textContent = exec.name;
      item.querySelector('.omd-tool-block-item-status').textContent = exec.result?.summary || '\u5B8C\u6210';
      const detail = exec.result?.detail;
      if (detail) {
        const de = document.createElement('div'); de.className = 'omd-tool-block-item-detail';
        de.textContent = detail;
        item.querySelector('.omd-tool-block-item-text').appendChild(de);
      }
      body.appendChild(item);
    }
  }

  function renderToolBlock(session) {
    if (!session || session.executions.length === 0) return;
    injectToolBlockStyles();
    const blockId = session.id;
    let block = document.querySelector('[data-omd-tool-key="' + blockId + '"]');
    if (!block) {
      block = createToolBlockShell({ restoreId: blockId });
      const tryPlace = (retries) => {
        const msgs = getAssistantMessages();
        const target = msgs[msgs.length - 1];
        if (target) { appendToolBlockToMessage(target, block); updateToolBlockContent(block, session.executions); return true; }
        if (retries > 0) { setTimeout(() => tryPlace(retries - 1), 250); return false; }
        return false;
      };
      tryPlace(10);
    }
    if (block.isConnected) updateToolBlockContent(block, session.executions);
    setTimeout(() => { if (block) block.setAttribute('data-collapsed', 'true'); }, 2000);
  }

  function showPendingToolExecution(call) {
    if (!activeToolSession) activeToolSession = { id: crypto.randomUUID(), executions: [] };
    activeToolSession.executions.push({ callId: call.id, name: call.name, pending: true, result: { ok: true, summary: '\u8FD0\u884C\u4E2D' } });
    renderToolBlock(activeToolSession);
  }

  function removePendingExecution(call) {
    if (!activeToolSession) return;
    const idx = activeToolSession.executions.findIndex(e => e.callId === call.id && e.pending);
    if (idx >= 0) activeToolSession.executions.splice(idx, 1);
  }

  function rememberRestoredToolRecords(records) {
    if (!records || records.length === 0) return;
    let changed = false;
    for (const record of records) {
      if (!record.id) continue;
      const compatibleId = findCompatibleRestoredToolRecordId(record);
      if (compatibleId) {
        const existing = restoredToolRecords.get(compatibleId);
        restoredToolRecords.set(compatibleId, mergeToolRestoreRecords(existing, record));
        changed = true;
        continue;
      }
      if (restoredToolRecords.has(record.id)) continue;
      restoredToolRecords.set(record.id, record);
      changed = true;
    }
    if (changed) scheduleRenderRestoredToolBlocks();
  }

  _onToolCallsRestored = (records) => {
    rememberRestoredToolRecords(records);
    scheduleRenderRestoredToolBlocks();
  };

  function _isToolNameDisabled(name) {
    return _disabledTools.has(name);
  }

  function executeMemoryToolCall(call) {
    if (call.parseError) return { ok: false, name: call.name, summary: '\u683C\u5F0F\u9519\u8BEF', detail: call.parseError.message, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, error: call.parseError };
    const p = call.payload || {};
    try {
      if (call.name === 'memory_save') {
        const m = _addMemory({ type: MEMORY_TYPES.includes(p.type) ? p.type : 'reference', name: p.name || '', content: p.content || '', tags: Array.isArray(p.tags) ? p.tags : [], pinned: false });
        return { ok: true, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u5DF2\u4FDD\u5B58 #' + m.id, detail: m.name ? m.name + ': ' + m.content : m.content };
      }
      if (call.name === 'memory_update') {
        const m = _updateMemory(p.id, { name: p.name, content: p.content, tags: p.tags, pinned: p.pinned });
        if (!m) return { ok: false, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u672A\u627E\u5230', detail: 'ID ' + p.id + ' \u4E0D\u5B58\u5728', error: { code: 'memory_not_found', message: 'ID ' + p.id + ' \u4E0D\u5B58\u5728', retryable: false } };
        return { ok: true, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u5DF2\u66F4\u65B0 #' + p.id, detail: m.name ? m.name + ': ' + m.content : m.content };
      }
      if (call.name === 'memory_delete') {
        if (!_deleteMemory(p.id)) return { ok: false, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u672A\u627E\u5230', detail: 'ID ' + p.id + ' \u4E0D\u5B58\u5728', error: { code: 'memory_not_found', message: 'ID ' + p.id + ' \u4E0D\u5B58\u5728', retryable: false } };
        return { ok: true, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u5DF2\u5220\u9664 #' + p.id };
      }
    } catch (e) {
      return { ok: false, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u6267\u884C\u5931\u8D25', detail: e.message, error: { code: 'memory_execution_failed', message: e.message, retryable: false } };
    }
    return { ok: false, name: call.name, callId: call.id, descriptorId: call.descriptorId, provider: call.provider, summary: '\u4E0D\u652F\u6301\u7684\u5DE5\u5177', error: { code: 'memory_tool_unsupported', message: 'Unsupported memory tool: ' + call.name, retryable: false } };
  }

  async function executeAndShowToolCall(call) {
    removePendingExecution(call);
    const disabled = _isToolNameDisabled(call.name);
    let result;
    if (call.parseError) {
      result = { ok: false, summary: '\u683C\u5F0F\u9519\u8BEF', detail: call.parseError.message };
    } else if (disabled) {
      result = { ok: false, summary: '\u5DF2\u7981\u7528', detail: '\u5DE5\u5177\u5DF2\u88AB\u7981\u7528' };
    } else if (call.name.startsWith('memory_')) {
      result = executeMemoryToolCall(call);
    } else {
      result = { ok: true, summary: '\u5DF2\u6267\u884C', detail: JSON.stringify(call.payload, null, 2) };
    }
    if (!disabled && !call.parseError) showToast((result.summary || call.name) + ' \u2713');
    if (!activeToolSession) activeToolSession = { id: crypto.randomUUID(), url: getToolBlockUrl(), chatSessionId: getCurrentChatSessionId(), createdAt: Date.now(), updatedAt: Date.now(), content: '', executions: [] };
    activeToolSession.executions.push({ callId: call.id, name: call.name, pending: false, result, disabled });
    activeToolSession.updatedAt = Date.now();
    renderToolBlock(activeToolSession);
    persistToolBlockSession(activeToolSession);
  }

  // ── PoW (WASM embedded) ──

  const DEEPSEEK_POW_WASM_BASE64 = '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ADYCAEGEocAAQfigwAA2AgBBgKHAAEH4oMAANgIAQYyhwABBgKHAADYCAEGIocAAQYChwAA2AgBBlKHAAEGIocAANgIAQZChwABBiKHAADYCAEGcocAAQZChwAA2AgBBpKHAAEGYocAANgIAQZihwABBkKHAADYCAEGsocAAQaChwAA2AgBBoKHAAEGYocAANgIAQbShwABBqKHAADYCAEGoocAAQaChwAA2AgBBvKHAAEGwocAANgIAQbChwABBqKHAADYCAEHEocAAQbihwAA2AgBBuKHAAEGwocAANgIAQcyhwABBwKHAADYCAEHAocAAQbihwAA2AgBB1KHAAEHIocAANgIAQcihwABBwKHAADYCAEHcocAAQdChwAA2AgBB0KHAAEHIocAANgIAQeShwABB2KHAADYCAEHYocAAQdChwAA2AgBB7KHAAEHgocAANgIAQeChwABB2KHAADYCAEH0ocAAQeihwAA2AgBB6KHAAEHgocAANgIAQfyhwABB8KHAADYCAEHwocAAQeihwAA2AgBBhKLAAEH4ocAANgIAQfihwABB8KHAADYCAEGMosAAQYCiwAA2AgBBgKLAAEH4ocAANgIAQZSiwABBiKLAADYCAEGIosAAQYCiwAA2AgBBrKLAACABNgIAQZCiwABBiKLAADYCAEGkosAAIANBKGsiADYCACABIABBAXI2AgQgACABakEoNgIEQbiiwABBgICAATYCAAwHCyACIARJIAEgAk1yDQAgACgCDEUNAwtBvKLAAEG8osAAKAIAIgAgASAAIAFJGzYCACABIANqIQRBgKDAACEAAkACQANAIAQgACgCACIGRwRAIAAoAggiAA0BDAILCyAAKAIMRQ0BC0GAoMAAIQADQAJAIAIgACgCACIETwRAIAIgBCAAKAIEaiIGSQ0BCyAAKAIIIQAMAQsLQayiwAAgATYCAEGkosAAIANBKGsiADYCACABIABBAXI2AgQgACABakEoNgIEQbiiwABBgICAATYCACACIAZBIGtBeHFBCGsiACAAIAJBEGpJGyIEQRs2AgRBgKDAACkCACEJIARBEGpBiKDAACkCADcCACAEIAk3AghBhKDAACADNgIAQYCgwAAgATYCAEGIoMAAIARBCGo2AgBBjKDAAEEANgIAIARBHGohAANAIABBBzYCACAAQQRqIgAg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QZyiwABBnKLAACgCACADcjYCAA8LAkACQCABIAQoAgAiAygCBEF4cUYEQCADIQIMAQsgAUEZIAJBAXZrQQAgAkEfRxt0IQUDQCADIAVBHXZBBHFqQRBqIgQoAgAiAkUNAiAFQQF0IQUgAiEDIAIoAgRBeHEgAUcNAAsLIAIoAggiASAANgIMIAIgADYCCCAAQQA2AhggACACNgIMIAAgATYCCA8LIAQgADYCACAAIAM2AhggACAANgIMIAAgADYCCAuBAgEFfyMAQYABayIEJAACfwJAAkAgASgCHCICQRBxRQRAIAJBIHENASAAIAEQDwwDC0H/ACECA0AgBCACIgNqIgUgAEEPcSICQTByIAJB1wBqIAJBCkkbOgAAIANBAWshAiAAQRBJIABBBHYhAEUNAAsMAQtB/wAhAgNAIAQgAiIDaiIFIABBD3EiAkEwciACQTdqIAJBCkkbOgAAIANBAWshAiAAQRBJIABBBHYhAEUNAAsgA0GBAU8EQCADEBgACyABQYCEwABBAiAFQYABIANrEAkMAQsgA0GBAU8EQCADEBgACyABQYCEwABBAiAFQYABIANrEAkLIARBgAFqJAALuQIAIAIEQCABIAJBiAFsaiECA0AgACAAKQMAIAEpAACFNwMAIAAgACkDCCABKQAIhTcDCCAAIAApAxAgASkAEIU3AxAgACAAKQMYIAEpABiFNwMYIAAgACkDICABKQAghTcDICAAIAApAyggASkAKIU3AyggACAAKQMwIAEpADCFNwMwIAAgACkDOCABKQA4hTcDOCAAIAApA0AgASkAQIU3A0AgACAAKQNIIAEpAEiFNwNIIAAgACkDUCABKQBQhTcDUCAAIAApA1ggASkAWIU3A1ggACAAKQNgIAEpAGCFNwNgIAAgACkDaCABKQBohTcDaCAAIAApA3AgASkAcIU3A3AgACAAKQN4IAEpAHiFNwN4IAAgACkDgAEgASkAgAGFNwOAASAAEAQgAUGIAWoiASACRw0ACwsLsAEBAn8jAEEgayIDJAAgASABIAJqIgJLBEBBAEEAECgAC0EIIAAoAgAiAUEBdCIEIAIgAiAESRsiAiACQQhNGyIEQQBIBEBBAEEAECgACyADIAEEfyADIAE2AhwgAyAAKAIENgIUQQEFQQALNgIYIANBCGogBCADQRRqEB0gAygCCEEBRgRAIAMoAgwgAygCEBAoAAsgAygCDCEBIAAgBDYCACAAIAE2AgQgA0EgaiQAC7ABAQR/IwBBIGsiASQAIAAoAgAiAkF/RgRAQQBBABAoAAtBCCACQQF0IgMgAkEBaiIEIAMgBEsbIgMgA0EITRsiA0EASARAQQBBABAoAAsgASACBH8gASACNgIcIAEgACgCBDYCFEEBBUEACzYCGCABQQhqIAMgAUEUahAdIAEoAghBAUYEQCABKAIMIAEoAhAQKAALIAEoAgwhAiAAIAM2AgAgACACNgIEIAFBIGokAAuOAQECfyABQRBPBEAgAEEAIABrQQNxIgNqIQIgAwRAA0AgAEEAOgAAIABBAWoiACACSQ0ACwsgAiABIANrIgFBfHEiA2ohACADQQBKBEADQCACQQA2AgAgAkEEaiICIABJDQALCyABQQNxIQELIAEEQCAAIAFqIQEDQCAAQQA6AAAgAEEBaiIAIAFJDQALCwtsAQN/AkACQCAAKAIAIgIEQCAAKAIEIgBBBGsoAgAiAUF4cSIDQQRBCCABQQNxIgEbIAJqSQ0BIAFBACADIAJBJ2pLGw0CIAAQBQsPC0H5ncAAQS5BqJ7AABAgAAtBuJ7AAEEuQeiewAAQIAALewEBfyMAQRBrIgMkAEH8nsAAQfyewAAoAgAiBEEBajYCAAJAIARBAEgNAAJAQciiwAAtAABFBEBBxKLAAEHEosAAKAIAQQFqNgIAQfiewAAoAgBBAE4NAQwCCyADQQhqIAAgARECAAALQciiwABBADoAACACRQ0AAAsAC2wCAX8BfiMAQTBrIgEkACABIAA2AgAgAUGAATYCBCABQQI2AgwgAUGAhsAANgIIIAFCAjcCFCABQoCAgIAwIgIgAUEEaq2ENwMoIAEgAiABrYQ3AyAgASABQSBqNgIQIAFBCGpB8IPAABAkAAtoAgF/AX4jAEEwayIDJAAgAyABNgIEIAMgADYCACADQQI2AgwgA0G4g8AANgIIIANCAjcCFCADQoCAgIAwIgQgA62ENwMoIAMgBCADQQRqrYQ3AyAgAyADQSBqNgIQIANBCGogAhAkAAtoAgF/AX4jAEEwayIDJAAgAyAANgIAIAMgATYCBCADQQI2AgwgA0HUhsAANgIIIANCAjcCFCADQoCAgIAwIgQgA0EEaq2ENwMoIAMgBCADrYQ3AyAgAyADQSBqNgIQIANBCGogAhAkAAtiAQF/AkACQCABBEAgAEEEaygCACICQXhxIgNBBEEIIAJBA3EiAhsgAWpJDQEgAkEAIAMgAUEnaksbDQIgABAFCw8LQfmdwABBLkGonsAAECAAC0G4nsAAQS5B6J7AABAgAAtbAQJ/AkAgAEEEaygCACICQXhxIgNBBEEIIAJBA3EiAhsgAWpPBEAgAkEAIAMgAUEnaksbDQEgABAFDwtB+Z3AAEEuQaiewAAQIAALQbiewABBLkHonsAAECAAC1gBAX8CfyACKAIEBEACQCACKAIIIgNFBEAMAQsgAigCACADQQEgARAHDAILC0HJosAALQAAGiABEAALIQIgACABNgIIIAAgAkEBIAIbNgIEIAAgAkU2AgALSAACQCABaUEBR0GAgICAeCABayAASXINACAABEBByaLAAC0AABoCfyABQQlPBEAgASAAEAoMAQsgABAACyIBRQ0BCyABDwsAC0EBAX8gAiAAKAIAIAAoAggiA2tLBEAgACADIAIQEyAAKAIIIQMLIAAoAgQgA2ogASACEA0aIAAgAiADajYCCEEAC0EBAX8jAEEgayIDJAAgA0EANgIQIANBATYCBCADQgQ3AgggAyABNgIcIAMgADYCGCADIANBGGo2AgAgAyACECQACzgAAkAgAkGAgMQARg0AIAAgAiABKAIQEQAARQ0AQQEPCyADRQRAQQAPCyAAIAMgBCABKAIMEQEACzwBAX9BASECAkAgACgCACABEBENACABKAIUQciCwABBAiABKAIYKAIMEQEADQAgACgCBCABEBEhAgsgAgstAAJAIANpQQFHQYCAgIB4IANrIAFJckUEQCAAIAEgAyACEAciAA0BCwALIAAL6gECAn8BfiMAQRBrIgIkACACQQE7AQwgAiABNgIIIAIgADYCBCMAQRBrIgEkACACQQRqIgApAgAhBCABIAA2AgwgASAENwIEIwBBEGsiACQAIAFBBGoiASgCACICKAIMIQMCQAJAAkACQCACKAIEDgIAAQILIAMNAUEBIQJBACEDDAILIAMNACACKAIAIgIoAgQhAyACKAIAIQIMAQsgAEGAgICAeDYCACAAIAE2AgwgAEEGIAEoAggiAC0ACCAALQAJEBcACyAAIAM2AgQgACACNgIAIABBByABKAIIIgAtAAggAC0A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AgAgBkEDdGoiACgCACAAKAIEIAIoAiQoAgwRAQBFDQELQQEMAQtBAAsgAkEwaiQACwsAIAAoAgAgARAPCwwAIAAgASkCADcDAAsJACAAQQA2AgALC/weAgBBgIDAAAtBRXJyb3IAAAAIAAAADAAAAAQAAAAJAAAACgAAAAsAAABzaGEzLXdhc20vc3JjL2xpYi5ycyAAEAAUAAAASQAAADMAQcyAwAALqR4BAAAADAAAAGEgRGlzcGxheSBpbXBsZW1lbnRhdGlvbiByZXR1cm5lZCBhbiBlcnJvciB1bmV4cGVjdGVkbHkvVXNlcnMvcnoucGFuLy5ydXN0dXAvdG9vbGNoYWlucy9zdGFibGUtYWFyY2g2NC1hcHBsZS1kYXJ3aW4vbGliL3J1c3RsaWIvc3JjL3J1c3QvbGlicmFyeS9hbGxvYy9zcmMvc3RyaW5nLnJziwAQAG0AAAB7CgAADgAAAGNhcGFjaXR5IG92ZXJmbG93AAAACAEQABEAAABhbGxvYy9zcmMvcmF3X3ZlYy5ycyQBEAAUAAAAGAAAAAUAAAAuLjAxMjM0NTY3ODlhYmNkZWZjYWxsZWQgYE9wdGlvbjo6dW53cmFwKClgIG9uIGEgYE5vbmVgIHZhbHVlaW5kZXggb3V0IG9mIGJvdW5kczogdGhlIGxlbiBpcyAgYnV0IHRoZSBpbmRleCBpcyAAhQEQACAAAAClARAAEgAAADogAAABAAAAAAAAAMgBEAACAAAAY29yZS9zcmMvZm10L251bS5ycwDcARAAEwAAAGYAAAAXAAAAMHgwMDAxMDIwMzA0MDUwNjA3MDgwOTEwMTExMjEzMTQxNTE2MTcxODE5MjAyMTIyMjMyNDI1MjYyNzI4MjkzMDMxMzIzMzM0MzUzNjM3MzgzOTQwNDE0MjQzNDQ0NTQ2NDc0ODQ5NTA1MTUyNTM1NDU1NTY1NzU4NTk2MDYxNjI2MzY0NjU2NjY3Njg2OTcwNzE3MjczNzQ3NTc2Nzc3ODc5ODA4MTgyODM4NDg1ODY4Nzg4ODk5MDkxOTI5Mzk0OTU5Njk3OTg5OXJhbmdlIHN0YXJ0IGluZGV4ICBvdXQgb2YgcmFuZ2UgZm9yIHNsaWNlIG9mIGxlbmd0aCAAAMoCEAASAAAA3AIQACIAAAByYW5nZSBlbmQgaW5kZXggEAMQABAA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';

  const DEEPSEEK_API_URL = 'https://chat.deepseek.com/api/v0/chat/completion';

  let powWasmPromise = null;

  async function loadDeepSeekPowWasm() {
    if (powWasmPromise) return powWasmPromise;
    powWasmPromise = (async () => {
      const binaryStr = atob(DEEPSEEK_POW_WASM_BASE64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      const { instance } = await WebAssembly.instantiate(bytes.buffer, {});
      return instance.exports;
    })();
    return powWasmPromise;
  }

  function validatePowChallenge(challenge) {
    if (challenge.algorithm !== 'DeepSeekHashV1') throw new Error('Unsupported DeepSeek PoW algorithm: ' + challenge.algorithm);
    if (!/^[0-9a-f]{64}$/i.test(challenge.challenge)) throw new Error('Invalid DeepSeek PoW challenge digest.');
    if (!Number.isSafeInteger(challenge.difficulty) || challenge.difficulty <= 0) throw new Error('Invalid DeepSeek PoW difficulty: ' + challenge.difficulty);
    if (!Number.isFinite(challenge.expireAt) || challenge.expireAt <= 0) throw new Error('Invalid DeepSeek PoW expireAt: ' + challenge.expireAt);
  }

  function solvePowWithWasm(wasm, target, prefix, difficulty) {
    const textEncoder = new TextEncoder();
    const retPtr = wasm.__wbindgen_add_to_stack_pointer(-16);
    const challengeBytes = textEncoder.encode(target);
    const prefixBytes = textEncoder.encode(prefix);
    const challengePtr = wasm.__wbindgen_export_0(challengeBytes.length, 1);
    new Uint8Array(wasm.memory.buffer).set(challengeBytes, challengePtr);
    const prefixPtr = wasm.__wbindgen_export_0(prefixBytes.length, 1);
    new Uint8Array(wasm.memory.buffer).set(prefixBytes, prefixPtr);
    try {
      wasm.wasm_solve(retPtr, challengePtr, challengeBytes.length, prefixPtr, prefixBytes.length, difficulty);
      const view = new DataView(wasm.memory.buffer);
      const status = view.getInt32(retPtr, true);
      const answer = view.getFloat64(retPtr + 8, true);
      if (status !== 1 || !Number.isSafeInteger(answer) || answer < 0) throw new Error('No DeepSeek PoW solution found before difficulty ' + difficulty + '.');
      return answer;
    } finally {
      wasm.__wbindgen_add_to_stack_pointer(16);
    }
  }

  async function solvePowChallengeLocally(challenge) {
    validatePowChallenge(challenge);
    const prefix = challenge.salt + '_' + challenge.expireAt + '_';
    const answer = solvePowWithWasm(await loadDeepSeekPowWasm(), challenge.challenge.toLowerCase(), prefix, challenge.difficulty);
    return { algorithm: challenge.algorithm, challenge: challenge.challenge, salt: challenge.salt, answer, signature: challenge.signature };
  }

  function base64EncodeUtf8(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  async function createPowHeaders(clientHeaders) {
    const challengeResponse = await fetch('https://chat.deepseek.com/api/v0/chat/create_pow_challenge', {
      method: 'POST', credentials: 'include',
      headers: { 'content-type': 'application/json', ...clientHeaders },
      body: JSON.stringify({ target_path: '/api/v0/chat/completion' }),
    });
    const json = await challengeResponse.json();
    const data = json?.data;
    const challenge = data?.biz_data?.challenge || data?.challenge;
    if (!challenge) throw new Error('Failed to create DeepSeek PoW challenge');
    const answer = await solvePowChallengeLocally({
      algorithm: String(challenge.algorithm),
      challenge: String(challenge.challenge),
      salt: String(challenge.salt),
      difficulty: Number(challenge.difficulty),
      signature: String(challenge.signature),
      expireAt: Number(challenge.expire_at ?? challenge.expireAt ?? 0),
    });
    return { 'X-DS-PoW-Response': base64EncodeUtf8(JSON.stringify({
      algorithm: answer.algorithm,
      challenge: answer.challenge,
      salt: answer.salt,
      answer: answer.answer,
      signature: answer.signature,
      target_path: '/api/v0/chat/completion',
    })) };
  }

  // ── Inline-agent continuation loop ──

  const INLINE_AGENT_MAX_STEPS = 25;

  function createClientHeaders() {
    const raw = localStorage.getItem('userToken');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      const token = typeof parsed === 'string' ? parsed.trim() : (parsed?.token || parsed?.value || '');
      if (!token) return null;
      return {
        Authorization: 'Bearer ' + token,
        'X-App-Version': '2.0.0',
        'x-client-platform': 'web',
        'x-client-version': '2.0.0',
        'x-client-locale': document.documentElement.lang || navigator.language || 'zh-CN',
        'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
      };
    } catch { return null; }
  }

  function buildContinuationPrompt(originalTask, executions) {
    const hasFailures = executions.some(e => e.result?.ok === false);
    const results = executions.map(e => ({
      tool: e.name, provider: (e.provider || e.result?.provider)?.displayName, ok: e.result?.ok,
      summary: e.result?.summary, detail: (e.result?.detail || '').slice(0, 4000),
      error: e.result?.error, output: e.result?.output === undefined ? undefined : JSON.stringify(e.result?.output).slice(0, 8000),
      truncated: e.result?.truncated === true,
    }));
    const lines = [
      '以下是工具续跑任务刚刚执行的工具结果。请像真正的 Agent 一样，基于原始任务和这些工具结果继续推进。', '如果结果已经足够，请输出最终结论；只有确实需要更多信息、验证或文件修改时才继续调用工具。', '不要要求用户点击继续，也不要输出伪工具调用 JSON；需要继续操作时只输出可执行 XML 工具标签。',
      '', '<original_task>', originalTask.slice(0, 8000), '</original_task>',
      ...(hasFailures ? ['至少一个工具执行失败。不要因为可恢复错误就停止；先阅读 summary/detail/error，并修正参数或改用合适的下一步继续完成任务。'] : []),
      '', '<tool_results>', JSON.stringify(results, null, 2), '</tool_results>',
    ];
    return lines.join('\n');
  }

  function extractTaskCompleteSignal(text) {
    const m = /<task_complete>\s*([\s\S]*?)\s*<\/task_complete>/.exec(text);
    if (!m) return null;
    try { const p = JSON.parse(m[1]); return { summary: typeof p.summary === 'string' ? p.summary : m[1].trim(), artifacts: Array.isArray(p.artifacts) ? p.artifacts.filter(a => typeof a === 'string') : [] }; }
    catch { return { summary: m[1].trim(), artifacts: [] }; }
  }

  function randomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

  function waitBetweenDeepSeekRequests() {
    return new Promise(r => setTimeout(r, randomInt(2500, 6500)));
  }

  function createStepTimeout(signal) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    return { signal: controller.signal, clear: () => { clearTimeout(timeout); signal.removeEventListener('abort', onAbort); } };
  }

  function shouldNudge(visibleText) {
    if (extractTaskCompleteSignal(visibleText)) return false;
    const trimmed = (visibleText || '').trim();
    if (!trimmed) return true;
    const tail = trimmed.length > 600 ? trimmed.slice(-600) : trimmed;
    const pendingRe = /(?:我(?:将|会|先|直接|现在|继续|尝试|开始|需要|还需要|仍需).{0,48}(?:调用|创建|编辑|检查|验证|生成|保存|尝试|搜索|获取|打开|执行|查看|访问|读取|抓取)|(?:接下来|下一步|然后).{0,48}(?:调用|创建|编辑|检查|验证|生成|保存|尝试|搜索|获取|打开|执行|查看|访问|读取|抓取)|(?:i(?:'ll| will| (?:still\s+)?need to)|let me|next,? i).{0,64}(?:call|create|edit|inspect|validate|generate|save|try|search|fetch|open|run|browse|read))/gi;
    const matches = [...tail.matchAll(pendingRe)];
    const last = matches[matches.length - 1];
    if (!last || last.index === undefined) return false;
    return tail.slice(last.index + last[0].length).trim().length <= 80;
  }

  async function runContinuationLoop(originalTask, executions, chatSessionId, parentMessageId, toolDescriptors, modelType) {
    let pmId = parentMessageId;
    let allExecs = [...executions];
    let nudgeCount = 0;
    for (let step = 0; step < INLINE_AGENT_MAX_STEPS; step++) {
      if (step > 0) { await waitBetweenDeepSeekRequests(); }
      const prompt = buildContinuationPrompt(originalTask, allExecs);
      const clientHeaders = createClientHeaders();
      if (!clientHeaders) break;
      const powHeaders = await createPowHeaders(clientHeaders).catch(() => ({}));
      const stepCtl = createStepTimeout(new AbortController().signal);
      let resp;
      try {
        resp = await fetch(DEEPSEEK_API_URL, {
          method: 'POST', credentials: 'include', signal: stepCtl.signal,
          headers: { 'content-type': 'application/json', 'X-OMD-Bypass-Hook': '1', ...clientHeaders, ...powHeaders },
          body: JSON.stringify({
            chat_session_id: chatSessionId, parent_message_id: pmId, model_type: modelType || 'default',
            prompt, ref_file_ids: [], thinking_enabled: false, search_enabled: false, action: null, preempt: false,
          }),
        });
      } finally { stepCtl.clear(); }
      if (!resp.ok || !resp.body) break;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const parser = createStreamingToolCallParser(toolDescriptors);
      const textAccum = createStreamingToolTextAccumulator(toolDescriptors);
      let textBuf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const boundary = buffer.lastIndexOf('\n\n');
        if (boundary === -1) continue;
        const chunk = buffer.slice(0, boundary + 2);
        buffer = buffer.slice(boundary + 2);
        const dl = chunk.split('\n').find(l => l.startsWith('data:'));
        if (!dl) continue;
        const msgId = extractResponseMessageId(chunk);
        if (msgId !== null) pmId = msgId;
        let parsed;
        try { parsed = JSON.parse(dl.slice(5).trim()); } catch { continue; }
        const t = extractStreamText(parsed);
        if (t) {
          textBuf = textAccum.append(t);
          const ev = parser.append(t);
          ev.completed.forEach(executeAndShowToolCall);
        }
      }
      parser.flush();
      textAccum.flush();
      const fullText = textAccum.getVisibleText() || textBuf;
      if (extractTaskCompleteSignal(fullText)) break;
      const calls = extractToolCalls(fullText, { descriptors: toolDescriptors });
      if (calls.length === 0) {
        if (!shouldNudge(fullText)) break;
        nudgeCount++;
        if (nudgeCount > 8) break;
        continue;
      }
      nudgeCount = 0;
      const newExecs = [];
      for (const call of calls) { const r = executeMemoryToolCall(call); if (r.ok !== undefined) newExecs.push({ name: r.name, result: r, provider: r.provider, descriptorId: r.descriptorId }); }
      allExecs = [...allExecs, ...newExecs];
      if (newExecs.length === 0) break;
    }
    return allExecs;
  }

  // ── Continuation auto-trigger ──

  let _lastChatSession = null;
  let _continuationScheduled = false;
  let _lastResponseMessageId = null;

  function extractResponseMessageId(text) {
    const m = text.match(/"response_message_id"\s*:\s*(\d+)/);
    return m ? parseInt(m[1], 10) : null;
  }

  function scheduleContinuation(originalTask, chatSessionId, parentMessageId, modelType) {
    if (_continuationScheduled) return;
    _continuationScheduled = true;
    _lastChatSession = { originalTask, chatSessionId, parentMessageId, modelType };
  }

  function flushContinuation() {
    if (!_continuationScheduled || !_lastChatSession) return;
    if (!activeToolSession || activeToolSession.executions.length === 0) { _continuationScheduled = false; return; }
    const { originalTask, chatSessionId, parentMessageId, modelType } = _lastChatSession;
    const toolDescriptors = _ensureToolCatalog().descriptors;
    const execs = activeToolSession.executions.filter(e => !e.pending);
    if (execs.length === 0) { _continuationScheduled = false; return; }
    runContinuationLoop(originalTask, execs, chatSessionId, parentMessageId, toolDescriptors, modelType).catch(() => {});
    _continuationScheduled = false;
  }

  // ── SSE & XML helpers ──

  function isBatchPatch(parsed) { return parsed?.o === 'BATCH' && Array.isArray(parsed.v); }
  function isFragmentCreationPatch(parsed) { return parsed?.p === 'response/fragments' && parsed.o === 'APPEND' && Array.isArray(parsed.v); }
  function isAnyFragmentCreationPatch(parsed) { return typeof parsed?.p === 'string' && parsed.p.endsWith('/fragments') && parsed.o === 'APPEND' && Array.isArray(parsed.v); }
  function isResponsePatch(parsed) { if (!parsed || typeof parsed !== 'object') return false; if (!parsed.p) return true; return typeof parsed.p === 'string' && (parsed.p === 'response' || parsed.p.startsWith('response/')); }
  function isResponseTextPatchPath(path) { return typeof path === 'string' && (path === 'response' || path.startsWith('response/')) && /\/?(content|text|markdown|delta)$/.test(path.split('/').pop()); }
  function isThinkingPatchPath(path) { if (typeof path !== 'string') return false; const ls = path.split('/').pop(); return ls === 'reasoning_content' || ls === 'thinking_content'; }
  function extractFragmentText(fragment) { if (!fragment || typeof fragment !== 'object') return null; if (typeof fragment.content === 'string') return fragment.content; if (typeof fragment.text === 'string') return fragment.text; return null; }

  function extractStreamText(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    if (isBatchPatch(parsed)) { const t = parsed.v.map(extractStreamText).filter(Boolean); return t.length ? t.join('') : null; }
    if (!parsed.p && typeof parsed.v === 'string') return parsed.v;
    if (isResponseTextPatchPath(parsed.p) && parsed.o === 'APPEND' && typeof parsed.v === 'string') return parsed.v;
    if (isResponseTextPatchPath(parsed.p) && typeof parsed.v === 'string' && !parsed.o) return parsed.v;
    if (isFragmentCreationPatch(parsed)) { const t = parsed.v.map(extractFragmentText).filter(Boolean); return t.length ? t.join('') : null; }
    return null;
  }

  function getDirectPatchText(parsed) {
    if (!parsed?.p && typeof parsed?.v === 'string') return parsed.v;
    if (isResponseTextPatchPath(parsed?.p) && parsed.o === 'APPEND' && typeof parsed.v === 'string') return parsed.v;
    if (isResponseTextPatchPath(parsed?.p) && typeof parsed.v === 'string' && !parsed.o) return parsed.v;
    if (isFragmentCreationPatch(parsed)) { const p = parsed.v.map(extractFragmentText).filter(Boolean); return p.length ? p.join('') : null; }
    return null;
  }

  function setDirectPatchText(parsed, value) {
    if (!parsed?.p && typeof parsed?.v === 'string') { parsed.v = value; return; }
    if (isResponseTextPatchPath(parsed?.p) && parsed.o === 'APPEND' && typeof parsed.v === 'string') { parsed.v = value; return; }
    if (isResponseTextPatchPath(parsed?.p) && typeof parsed.v === 'string' && !parsed.o) { parsed.v = value; return; }
    if (isFragmentCreationPatch(parsed)) {
      let remaining = value;
      for (let i = 0; i < parsed.v.length; i++) {
        const frag = parsed.v[i]; if (!frag) continue;
        if (typeof frag.content === 'string') { if (i === parsed.v.length - 1) { frag.content = remaining; } else { const p = remaining.slice(0, frag.content.length); remaining = remaining.slice(frag.content.length); frag.content = p; } }
        else if (typeof frag.text === 'string') { if (i === parsed.v.length - 1) { frag.text = remaining; } else { const p = remaining.slice(0, frag.text.length); remaining = remaining.slice(frag.text.length); frag.text = p; } }
      }
    }
  }



  function cloneParsedWithTextPrefix(parsed, keepChars) {
    const cloned = JSON.parse(JSON.stringify(parsed));
    let remaining = Math.max(0, keepChars);
    let touchedText = false;
    function apply(node) {
      if (!node || typeof node !== 'object') return;
      if (isBatchPatch(node)) { for (const item of node.v) apply(item); return; }
      const text = getDirectPatchText(node); if (text === null) return;
      touchedText = true;
      const next = remaining > 0 ? text.slice(0, remaining) : '';
      remaining = Math.max(0, remaining - text.length);
      setDirectPatchText(node, next);
    }
    apply(cloned);
    if (!touchedText) return null;
    if (keepChars <= 0 && !isBatchPatch(cloned) && !isFragmentCreationPatch(cloned)) return null;
    return cloned;
  }

  function cloneParsedWithTextSuffix(parsed, skipChars) {
    const cloned = JSON.parse(JSON.stringify(parsed));
    let remainingSkip = Math.max(0, skipChars);
    let touchedText = false, keptText = false;
    function apply(node) {
      if (!node || typeof node !== 'object') return;
      if (isBatchPatch(node)) { for (const item of node.v) apply(item); return; }
      const text = getDirectPatchText(node); if (text === null) return;
      touchedText = true;
      if (remainingSkip >= text.length) { remainingSkip -= text.length; setDirectPatchText(node, ''); return; }
      const next = text.slice(remainingSkip); remainingSkip = 0;
      if (next.length > 0) keptText = true;
      setDirectPatchText(node, next);
    }
    apply(cloned);
    if (!touchedText || !keptText) return null;
    return cloned;
  }

  function createBufferedSSEParser(onParsed) {
    let buffer = '';
    return {
      append(chunk) {
        buffer += chunk;
        const lastBoundary = buffer.lastIndexOf('\n\n');
        if (lastBoundary === -1) return;
        const completePart = buffer.slice(0, lastBoundary + 2);
        buffer = buffer.slice(lastBoundary + 2);
        const events = completePart.split('\n\n');
        for (const block of events) {
          if (!block.trim()) continue;
          const dl = block.split('\n').find(l => l.startsWith('data:'));
          if (!dl) continue;
          let parsed;
          try { parsed = JSON.parse(dl.slice(5).trim()); } catch (_) { continue; }
          onParsed(parsed);
        }
      },
      flush() {
        if (buffer.trim()) {
          const dl = buffer.split('\n').find(l => l.startsWith('data:'));
          if (dl) { try { onParsed(JSON.parse(dl.slice(5).trim())); } catch (_) {} }
        }
        buffer = '';
      },
    };
  }

  // XmlToolStreamFilter — verbatim from oh-my-deepseek fetch-hook.ts
  function createStreamFilter(descriptors) {
    const catalog = createToolInvocationCatalog(descriptors);
    const toolInvocationNameSet = new Set(catalog.invocationNames);
    let state = 'NORMAL';
    let currentTool = null;
    let pendingText = '';
    const pendingBlocks = [];
    let chunkBuffer = '';
    const encoder = new TextEncoder();

    function processChunk(chunk, controller) {
      chunkBuffer += chunk;
      const lastBoundary = chunkBuffer.lastIndexOf('\n\n');
      if (lastBoundary === -1) return;
      const completePart = chunkBuffer.slice(0, lastBoundary);
      chunkBuffer = chunkBuffer.slice(lastBoundary + 2);
      processBlocks(completePart, controller);
    }

    function processBlocks(text, controller) {
      const blocks = text.split('\n\n');
      for (const block of blocks) {
        if (!block.trim()) continue;
        const dataLine = block.split('\n').find(l => l.startsWith('data:'));
        if (!dataLine) { emit(controller, block); continue; }
        const jsonStr = dataLine.slice(5).trim();
        let parsed;
        try { parsed = JSON.parse(jsonStr); } catch (_) { emit(controller, block); continue; }

        const textVal = extractStreamText(parsed);
        if (textVal === null) { emit(controller, block); continue; }
        const isFragmentCreation = isFragmentCreationPatch(parsed);

        if (state === 'SUPPRESSING') {
          const searchText = pendingText + textVal;
          const closeTag = findFirstXmlToolTag(searchText, new Set([currentTool]), { closing: true });
          if (closeTag) {
            state = 'NORMAL'; currentTool = null; pendingText = '';
            const modified = cloneParsedWithTextSuffix(parsed, Math.max(0, closeTag.endIndex - searchText.length + textVal.length));
            if (modified) {
              const t = extractStreamText(modified);
              if (t) processNormalTextBlock(controller, 'data: ' + JSON.stringify(modified), modified, t, isFragmentCreation || isFragmentCreationPatch(modified));
            }
            continue;
          }
          pendingText = textVal.slice(-getPartialXmlToolTagTailLength(textVal, new Set([currentTool]), { closing: true }));
          if (isFragmentCreation || isBatchPatch(parsed)) {
            const modified = cloneParsedWithTextPrefix(parsed, 0);
            if (modified) emit(controller, 'data: ' + JSON.stringify(modified));
          }
          continue;
        }

        processNormalTextBlock(controller, block, parsed, textVal, isFragmentCreation);
      }
    }

    function processNormalTextBlock(controller, block, parsed, text, isFragmentCreation) {
      pendingText += text;
      pendingBlocks.push({ block, parsed, isFragmentCreation });

      const found = findFirstXmlToolTag(pendingText, toolInvocationNameSet, { closing: false });
      if (!found) return;
      const ct = findFirstXmlToolTag(pendingText, new Set([found.name]), { closing: true, fromIndex: found.endIndex });
      emitBlocksBeforeOpen(controller, found.index);
      pendingBlocks.length = 0;
      if (ct) {
        state = 'NORMAL'; pendingText = '';
        const modified = cloneParsedWithTextSuffix(parsed, Math.max(0, ct.endIndex - found.endIndex - text.length + text.length));
        if (modified) {
          const t = extractStreamText(modified);
          if (t) processNormalTextBlock(controller, 'data: ' + JSON.stringify(modified), modified, t, isFragmentCreation || isFragmentCreationPatch(modified));
        }
        return;
      }
      state = 'SUPPRESSING'; currentTool = found.name;
      pendingText = pendingText.slice(found.index).slice(-getPartialXmlToolTagTailLength(pendingText.slice(found.index), new Set([found.name]), { closing: false }));
    }

    function flush(controller) {
      if (chunkBuffer.trim()) processBlocks(chunkBuffer, controller);
      for (const b of pendingBlocks) emit(controller, b.block);
      pendingBlocks.length = 0; pendingText = '';
      chunkBuffer = '';
    }

    function emit(controller, block) { controller.enqueue(encoder.encode(block + '\n\n')); }

    function emitBlocksBeforeOpen(controller, idx) {
      let charsSeen = 0;
      for (const entry of pendingBlocks) {
        const text = extractStreamText(entry.parsed);
        if (text === null) { emit(controller, entry.block); charsSeen += 1; continue; }
        if (charsSeen + text.length <= idx) { emit(controller, entry.block); charsSeen += text.length; continue; }
        const keepChars = idx - charsSeen;
        if (keepChars > 0 || entry.isFragmentCreation || isBatchPatch(entry.parsed)) {
          const modified = cloneParsedWithTextPrefix(entry.parsed, Math.max(0, keepChars));
          if (modified) emit(controller, 'data: ' + JSON.stringify(modified));
        }
        break;
      }
    }

    return { processChunk, flush };
  }

  // ── Token Tracking ──

  function getSessionId() {
    const m = location.pathname.match(/\/chat\/s\/([a-f0-9-]+)/);
    return m ? m[1] : '__default__';
  }

  let currentSession = getSessionId();
  let tokenUsage = GM_getValue(K_TOKEN_USAGE, {});
  if (!tokenUsage[currentSession]) tokenUsage[currentSession] = { prompt: 0, completion: 0, total: 0 };

  function recordTokenUsage(data) {
    const total = data?.v?.response?.accumulated_token_usage
      || (Array.isArray(data?.v) && data.v.find(p => p.p === 'accumulated_token_usage')?.v);
    if (!total || !tokenEnabled) return;
    const s = tokenUsage[currentSession] || (tokenUsage[currentSession] = { total: 0 });
    const prev = s.total;
    s.total = total;
    const keys = Object.keys(tokenUsage);
    if (keys.length > 50) {
      const keep = new Set([currentSession, ...keys.slice(-49)]);
      for (const k of keys) { if (!keep.has(k)) delete tokenUsage[k]; }
    }
    GM_setValue(K_TOKEN_USAGE, tokenUsage);
    updateTokenVbar();
    if (total > prev) showToast(`${s.total.toLocaleString()} tokens`);
  }

  function extractTokenFromSSE(text) {
    let last = null;
    const events = text.split('\n\n');
    for (const ev of events) {
      const dl = ev.split('\n').find(l => l.startsWith('data:'));
      if (!dl) continue;
      try {
        const d = JSON.parse(dl.slice(5));
        const t = d?.v?.response?.accumulated_token_usage
          || (Array.isArray(d?.v) && d.v.find(p => p.p === 'accumulated_token_usage')?.v)
          || (d?.p === 'accumulated_token_usage' && typeof d.v === 'number' && d.v)
          || (d?.p === 'response/accumulated_token_usage' && typeof d.v === 'number' && d.v)
          || (d?.p === 'response' && d?.v?.accumulated_token_usage);
        if (t) last = t;
      } catch (_) {}
    }
    return last;
  }

  function updateTokenVbar() {
    if (!tokenVbarEl) return;
    const s = tokenUsage[currentSession];
    const tg = tokenVbarEl.closest('.omd-token-group');
    if (!tokenEnabled || !s || !s.total) { if (tg) tg.style.display = 'none'; return; }
    if (tg) tg.style.display = '';
    const pct = Math.min(s.total / tokenLimit, 1);
    const fillPct = pct * 100;
    const fill = Math.max(Math.round(fillPct), 1);
    tokenVbarEl.querySelector('.omd-token-vfill').style.height = fill + '%';
    const r = Math.round(Math.min(pct * 2, 1) * 255);
    const g = Math.round(Math.max(1 - pct * 2, 0) * 255);
    tokenVbarEl.querySelector('.omd-token-vfill').style.background = `rgb(${r},${g},${50})`;
    const grp = tg || tokenVbarEl.closest('.omd-token-group');
    if (grp) {
      grp.querySelector('.omd-token-vpct').textContent = (fillPct < 1 ? fillPct.toFixed(1) : fill) + '%';
      grp.querySelector('.omd-token-vtooltip').textContent = `${s.total.toLocaleString()} / ${tokenLimit.toLocaleString()}`;
    }
  }

  function setupSessionTracker() {
    const origPushState = history.pushState;
    history.pushState = function() {
      origPushState.apply(this, arguments);
      window.dispatchEvent(new Event('sessionchange'));
    };
    window.addEventListener('sessionchange', () => {
      const id = getSessionId();
      if (id !== currentSession) {
        currentSession = id;
        if (!tokenUsage[currentSession]) tokenUsage[currentSession] = { prompt: 0, completion: 0, total: 0 };
        GM_setValue(K_TOKEN_USAGE, tokenUsage);
        updateTokenVbar();
      }
      activeToolSession = null;
      if (toolBlockEl) { toolBlockEl.remove(); toolBlockEl = null; }
      document.querySelectorAll('.omd-tool-block').forEach(el => el.remove());
      toolExecutions = [];
      restoredToolRecords = new Map();
      restorePersistedToolBlocks();
    });
  }

  // ── Clipboard Write Interceptor ──

  function interceptClipboard() {
    if (!navigator.clipboard) return;
    const orig = navigator.clipboard.writeText;
    if (orig.__omd) return;
    const wrapped = function(t) {
      if (hideEnabled && promptText && isEnabled && typeof t === 'string' && (t.includes('\uFF5CSystem\uFF5C') || t.includes('\uFF5CTime\uFF5C'))) {
        t = t.replace(/<\uFF5CSystem\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '')
             .replace(/<\uFF5CTime\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '');
      }
      return orig.call(this, t);
    };
    wrapped.__omd = true;
    navigator.clipboard.writeText = wrapped;
  }

  // ── DOM Content Hider ──

  const _cleaned = new WeakMap();

  function isSafeLeaf(el) {
    if (el.tagName === 'TEXTAREA' || el.getAttribute?.('contenteditable') === 'true') return true;
    const dt = Array.from(el.childNodes).filter(n => n.nodeType === 3).reduce((s, n) => s + (n.textContent || '').length, 0);
    return dt > 10 || el.children.length === 0;
  }

  function cleanEl(el) {
    const html = el.innerHTML;
    if (!html.includes('System') && !html.includes('User') && !html.includes('Time') && !html.includes('Tool')) return;
    const cleaned = html
      .replace(/<\uFF5CSystem\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '')
      .replace(/&lt;\uFF5CSystem\uFF5C&gt;[\s\S]*?&lt;\uFF5CUser\uFF5C&gt;/g, '')
      .replace(/<\uFF5CTime\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '')
      .replace(/&lt;\uFF5CTime\uFF5C&gt;[\s\S]*?&lt;\uFF5CUser\uFF5C&gt;/g, '')
      .replace(/<\uFF5CTool\uFF5C>[\s\S]*?<\uFF5CTool\uFF5C>/g, '')
      .replace(/&lt;\uFF5CTool\uFF5C&gt;[\s\S]*?&lt;\uFF5CTool\uFF5C&gt;/g, '')
      .replace(/<\uFF5CMemory\uFF5C>[\s\S]*?<\uFF5CUser\uFF5C>/g, '')
      .replace(/&lt;\uFF5CMemory\uFF5C&gt;[\s\S]*?&lt;\uFF5CUser\uFF5C&gt;/g, '');
    if (cleaned === html) return;
    const key = html.slice(0, 120);
    if (_cleaned.get(el) === key) return;
    el.innerHTML = cleaned;
    _cleaned.set(el, key);
    showToast('过滤了隐藏的提示词');
  }

  function hideInjectedSystemPrompt() {
    if (!hideEnabled || !promptText || !isEnabled) return;
    document.querySelectorAll('div, p, span, textarea, [contenteditable]').forEach(el => {
      if (el.closest('.omd-modal, .omd-overlay, .omd-fab')) return;
      if (!el.textContent.includes(SYS_TOKEN) && !el.textContent.includes(USER_TOKEN) && !el.textContent.includes(TIME_TOKEN) && !el.textContent.includes(TOOL_TOKEN) && !el.textContent.includes(MEMORY_TOKEN)) return;
      if (!isSafeLeaf(el)) return;
      cleanEl(el);
    });
  }

  function setupHideObserver() {
    if (!hideEnabled) return;
    const obs = new MutationObserver(records => {
      if (!promptText || !isEnabled) return;
      for (const r of records) {
        let nodes;
        if (r.type === 'childList') {
          nodes = r.addedNodes;
        } else {
          const p = r.target.parentElement;
          if (p) nodes = [p]; else continue;
        }
        for (const node of nodes) {
          if (node.nodeType !== 1) continue;
          const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT, null, false);
          let el = node;
          while (el) {
            if (!el.closest('.omd-modal, .omd-overlay, .omd-fab') && (el.textContent.includes(SYS_TOKEN) || el.textContent.includes(USER_TOKEN) || el.textContent.includes(TIME_TOKEN) || el.textContent.includes(TOOL_TOKEN) || el.textContent.includes(MEMORY_TOKEN))) {
              if (isSafeLeaf(el)) cleanEl(el);
            }
            el = walker.nextNode();
        }
      }
    }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: false });
  }

  // ── CSS ──

  GM_addStyle(`
    :root { --omd-bg: #FFFFFF; --omd-text: #0F1115; --omd-muted: #61666B; --omd-border: #E5E6E8; --omd-hover-bg: rgba(38,49,72,0.06); --omd-shadow: 0px 4px 10px rgba(0,0,0,0.02), 0px 2px 4px rgba(0,0,0,0.04), 0px 0px 1px rgba(0,0,0,0.2), 0px 0px 4px rgba(0,0,0,0.02), 0px 12px 36px rgba(0,0,0,0.06); --omd-accent: #3964FE; --omd-input-bg: #F5F6F7; --omd-input-border: #D9DBDE; }
    @media (prefers-color-scheme: dark) { :root { --omd-bg: #1E1E2A; --omd-text: #E4E4ED; --omd-muted: #9B9BB5; --omd-border: #2E2E3E; --omd-hover-bg: rgba(200,210,240,0.08); --omd-shadow: 0px 4px 10px rgba(0,0,0,0.08), 0px 2px 4px rgba(0,0,0,0.12), 0px 0px 1px rgba(0,0,0,0.3), 0px 0px 4px rgba(0,0,0,0.08), 0px 12px 36px rgba(0,0,0,0.15); --omd-input-bg: #262636; --omd-input-border: #363648; } }

    .omd-fab {
      all: unset; width: 48px; height: 48px; border-radius: 10px;
      background: var(--omd-bg); border: 1px solid var(--omd-border);
      cursor: pointer; display: flex; align-items: center; justify-content: center;
      box-shadow: var(--omd-shadow);
    }
    .omd-fab:hover { border-color: var(--omd-accent); transform: translateY(-1px); }
    .omd-fab svg { width: 22px; height: 22px; }
    .omd-fab svg path { fill: var(--omd-muted); }
    .omd-fab:hover svg path { fill: var(--omd-accent); }

    .omd-overlay {
      all: unset; position: fixed; inset: 0; z-index: 99998;
      background: rgba(0,0,0,0.36); opacity: 0; visibility: hidden;
    }
    .omd-overlay.open { opacity: 1; visibility: visible; }

    .omd-modal {
      all: unset; position: fixed; top: 50%; left: 50%;
      transform: translate(-50%, -50%) scale(0.96); z-index: 99999;
      width: 760px; height: 500px; background: var(--omd-bg); border-radius: 24px;
      box-shadow: var(--omd-shadow); opacity: 0; visibility: hidden;
      display: flex; flex-direction: column;
      font-family: "Noto Sans SC","Inter",system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
      color: var(--omd-text); font-size: 14px;
    }
    .omd-modal.open { opacity: 1; visibility: visible; transform: translate(-50%, -50%) scale(1); }

    .omd-header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 22px 24px 0; margin: 0 0 8px; flex-shrink: 0;
    }
    .omd-header-title { font-size: 16px; font-weight: 600; color: var(--omd-text); }
    .omd-header-close {
      all: unset; width: 14px; height: 14px; border-radius: 4096px;
      cursor: pointer; display: flex; align-items: center; justify-content: center;
      color: var(--omd-muted);
    }
    .omd-header-close:hover { color: var(--omd-text); }
    .omd-header-close svg { width: 14px; height: 14px; }

    .omd-body { display: flex; flex: 1; padding: 0 24px 22px; overflow: hidden; }
    .omd-body-inner { display: flex; flex-direction: row; flex: 1; }

    .omd-nav {
      width: 172px; flex-shrink: 0; display: flex;
      flex-direction: column; gap: 4px; padding: 4px 0 0;
    }
    .omd-nav-btn {
      all: unset; width: 164px; height: 40px; border-radius: 12px;
      padding: 9px 10px 9px 8px; display: flex; align-items: center;
      gap: 8px; cursor: pointer; font-size: 14px; font-weight: 400;
      color: var(--omd-text); background: transparent; box-sizing: border-box;
    }
    .omd-nav-btn:hover { background: var(--omd-hover-bg); }
    .omd-nav-btn.active { background: var(--omd-hover-bg); }
    .omd-nav-btn svg { width: 16px; height: 16px; flex-shrink: 0; }
    .omd-content { flex: 1; overflow-y: auto; padding-left: 24px; }

    .omd-pr { display: flex; flex-direction: column; gap: 12px; }
    .omd-pr-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .omd-pr-label { font-size: 14px; font-weight: 500; color: var(--omd-text); }
    .omd-pr-toggle {
      position: relative; width: 36px; height: 20px; flex-shrink: 0;
      background: var(--omd-input-bg); border: 1px solid var(--omd-input-border);
      border-radius: 10px; cursor: pointer;
    }
    .omd-pr-toggle::after {
      content: ''; position: absolute; top: 3px; left: 2px;
      width: 14px; height: 14px; background: var(--omd-muted);
      border-radius: 50%;
    }
    .omd-pr-toggle.on { background: var(--omd-accent); border-color: var(--omd-accent); }
    .omd-pr-toggle.on::after { transform: translateX(16px); background: #fff; }
    .omd-pr-textarea {
      width: 100%; min-height: 200px; resize: vertical;
      background: var(--omd-input-bg); border: 1px solid var(--omd-input-border);
      color: var(--omd-text); font-size: 13px; padding: 12px; box-sizing: border-box;
      border-radius: 12px; outline: none; font-family: inherit;
    }
    .omd-pr-textarea:focus { border-color: var(--omd-accent); }
    .omd-pr-textarea::placeholder { color: var(--omd-muted); opacity: .5; }
    .omd-pr-actions { display: flex; gap: 8px; }
    .omd-pr-btn {
      all: unset; flex: 1; text-align: center; padding: 10px; font-size: 13px;
      font-weight: 500; border-radius: 10px; cursor: pointer;
    }
    .omd-pr-btn.primary { background: var(--omd-accent); color: #fff; }
    .omd-pr-btn.primary:hover { opacity: .9; }
    .omd-pr-btn.secondary { background: var(--omd-input-bg); border: 1px solid var(--omd-input-border); color: var(--omd-text); }
    .omd-pr-btn.secondary:hover { border-color: var(--omd-accent); }
    .ds-notification { color: #0F1115; }
    @media (prefers-color-scheme: dark) { .ds-notification { color: #E4E4ED; } }
    .omd-default-avatar { display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 50%; flex-shrink: 0; color: #61666B; }
    .omd-default-avatar svg { width: 20px; height: 20px; }
    @media (prefers-color-scheme: dark) { .omd-default-avatar { color: #9B9BB5; } }
    .omd-pr-textfield { flex: 1; height: 36px; background: var(--omd-input-bg); border: 1px solid var(--omd-input-border); color: var(--omd-text); font-size: 13px; padding: 0 12px; border-radius: 10px; outline: none; font-family: inherit; box-sizing: border-box; }
    .omd-pr-textfield:focus { border-color: var(--omd-accent); }
    .omd-token-group { display: flex; flex-direction: column; align-items: center; }
    .omd-token-vbar { width: 6px; height: 100px; border-radius: 3px; background: rgba(0,0,0,.06); overflow: hidden; position: relative; }
    .omd-token-vfill { position: absolute; bottom: 0; width: 100%; border-radius: 3px; min-height: 2px; transition: height .3s, background .3s; }
    .omd-token-vpct { font-size: 9px; color: var(--omd-muted); white-space: nowrap; }
    .omd-token-vtooltip { display: none; font-size: 9px; color: var(--omd-muted); white-space: nowrap; }
    .omd-fab-wrapper:hover .omd-token-vpct { display: none; }
    .omd-fab-wrapper:hover .omd-token-vtooltip { display: block; }
    @media (prefers-color-scheme: dark) { .omd-token-vbar { background: rgba(255,255,255,.08); } }
    .omd-fab-wrapper { position: fixed; bottom: 24px; right: 24px; z-index: 99999; display: flex; flex-direction: column; align-items: center; gap: 8px; }
  `);

  // ── Icons ──

  const DS_ICON = `<svg viewBox="0 0 34 26" xmlns="http://www.w3.org/2000/svg"><path d="M33.615 2.598c-.36-.176-.515.16-.726.33-.072.055-.132.127-.193.193-.526.562-1.14.93-1.943.887-1.174-.067-2.176.302-3.062 1.2-.188-1.107-.814-1.767-1.766-2.191-.498-.22-1.002-.441-1.35-.92-.244-.341-.31-.721-.433-1.096-.077-.226-.154-.457-.415-.496-.282-.044-.393.193-.504.391-.443.81-.614 1.702-.598 2.605.04 2.033.898 3.652 2.603 4.803.193.132.243.264.182.457-.116.397-.254.782-.376 1.179-.078.253-.194.308-.465.198-.936-.391-1.744-.97-2.458-1.669-1.213-1.173-2.31-2.467-3.676-3.48a16.254 16.254 0 0 0-.975-.668c-1.395-1.354.183-2.467.548-2.599.382-.138.133-.612-1.102-.606-1.234.005-2.364.42-3.803.97a4.34 4.34 0 0 1-.66.193 13.577 13.577 0 0 0-4.08-.143c-2.667.297-4.799 1.558-6.365 3.712C.116 8.436-.327 11.378.215 14.444c.57 3.233 2.22 5.91 4.755 8.002 2.63 2.17 5.658 3.233 9.113 3.03 2.098-.122 4.434-.403 7.07-2.633.664.33 1.362.463 2.518.562.892.083 1.75-.044 2.414-.182 1.04-.22.97-1.184.593-1.36-3.05-1.421-2.38-.843-2.99-1.311 1.55-1.834 3.918-5.093 4.648-9.531.072-.49.164-1.18.153-1.577-.006-.242.05-.336.326-.364a5.903 5.903 0 0 0 2.187-.672c1.977-1.08 2.774-2.853 2.962-4.978.028-.325-.006-.661-.35-.832Z"/></svg>`;
  const I = p => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;

  const NAV_ITEMS = [
    { id: 'prompt', icon: I('<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>'), label: '伪系统提示词' },
    { id: 'memory', icon: I('<path d="M12 2a10 10 0 0 1 7.07 17.07A10 10 0 0 1 4.93 4.93 9.97 9.97 0 0 1 12 2z"/><path d="M12 6v6l4 2"/>'), label: '记忆' },
    { id: 'tools', icon: I('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'), label: '工具' },
    { id: 'misc', icon: I('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>'), label: '杂项' },
  ];

  const DEFAULT_AVATAR = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M11.0307 5.46369C11.0305 3.78995 9.6734 2.43357 7.99961 2.43357C6.32601 2.43379 4.96972 3.79009 4.96949 5.46369C4.96949 7.13748 6.32587 8.49455 7.99961 8.49477C9.67354 8.49477 11.0307 7.13762 11.0307 5.46369ZM12.3163 5.46369C12.3163 7.84777 10.3837 9.78042 7.99961 9.78042C5.61572 9.7802 3.68288 7.84763 3.68288 5.46369C3.6831 3.07993 5.61586 1.14718 7.99961 1.14695C10.3836 1.14695 12.3161 3.0798 12.3163 5.46369Z" fill="currentColor"></path><path d="M8.00002 10.3316C11.7343 10.3316 14.1864 11.8997 15.0387 14.4445L14.4292 14.6483L13.8197 14.8531C13.1955 12.9893 11.3673 11.6182 8.00002 11.6182C4.63277 11.6182 2.80455 12.9893 2.18031 14.8531L1.5708 14.6483L0.961304 14.4445C1.81368 11.8997 4.26579 10.3316 8.00002 10.3316Z" fill="currentColor"></path></svg>`;

  // ── Apply Misc Settings ──

  function applySettings() {
    const ha = GM_getValue(K_HIDE_AVATAR, false);
    const ue = GM_getValue(K_USERNAME_ENABLED, false);
    const un = GM_getValue(K_USERNAME, '');
    const avatarImg = document.querySelector('.ede5bc47 img');
    if (avatarImg) {
      if (ha) {
        avatarImg.style.display = 'none';
        if (!avatarImg.parentElement.querySelector('.omd-default-avatar')) {
          const el = document.createElement('div');
          el.className = 'omd-default-avatar';
          el.innerHTML = DEFAULT_AVATAR;
          avatarImg.parentElement.insertBefore(el, avatarImg);
        }
      } else {
        avatarImg.style.display = '';
        const el = avatarImg.parentElement.querySelector('.omd-default-avatar');
        if (el) el.remove();
      }
    }

    const nameEl = document.querySelector('._9d8da05');
    if (nameEl) {
      const target = ue && un ? un : null;
      if (target && nameEl.textContent !== target) {
        nameEl.textContent = target;
      }
    }
  }

  function applyWhenReady() {
    const sel = '.ede5bc47 img, ._9d8da05';
    if (document.querySelector(sel)) {
      applySettings();
      return;
    }
    const obs = new MutationObserver(() => {
      if (document.querySelector(sel)) {
        obs.disconnect();
        applySettings();
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  }

  // ── UI ──

  function createUI() {
    if (document.querySelector('.omd-fab')) return;

    const fab = document.createElement('button');
    fab.className = 'omd-fab';
    fab.innerHTML = DS_ICON;

    const wrapper = document.createElement('div');
    wrapper.className = 'omd-fab-wrapper';
    const tokenGroup = document.createElement('div');
    tokenGroup.className = 'omd-token-group';
    tokenGroup.innerHTML = `<span class="omd-token-vpct">0%</span><div class="omd-token-vbar"><div class="omd-token-vfill"></div></div><span class="omd-token-vtooltip"></span>`;
    wrapper.append(tokenGroup, fab);
    wrapper.appendChild(fab);

    const overlay = document.createElement('div');
    overlay.className = 'omd-overlay';

    const modal = document.createElement('div');
    modal.className = 'omd-modal';
    modal.innerHTML = `
      <div class="omd-header">
        <span class="omd-header-title">Oh My DeepSeek</span>
        <button class="omd-header-close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>
      <div class="omd-body">
        <div class="omd-body-inner">
          <div class="omd-nav">${NAV_ITEMS.map(item => `<button class="omd-nav-btn" data-tab="${item.id}">${item.icon}${item.label}</button>`).join('')}</div>
          <div class="omd-content" id="omd-content"></div>
        </div>
      </div>`;

    document.body.append(wrapper, overlay, modal);
    tokenVbarEl = document.querySelector('.omd-token-vbar');
    updateTokenVbar();

    const navBtns = modal.querySelectorAll('.omd-nav-btn');
    const content = modal.querySelector('#omd-content');
    const closeBtn = modal.querySelector('.omd-header-close');

    function open() { modal.classList.add('open'); overlay.classList.add('open'); fab.style.opacity = '0'; fab.style.pointerEvents = 'none'; if (wrapper) wrapper.style.opacity = '0'; switchTab(NAV_ITEMS[0].id); }
    function close_() { modal.classList.remove('open'); overlay.classList.remove('open'); fab.style.opacity = ''; fab.style.pointerEvents = ''; if (wrapper) wrapper.style.opacity = ''; }

    function switchTab(tabId) {
      navBtns.forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
      if (tabId === 'prompt') { content.innerHTML = buildPrompt(); bindPrompt(); }
      else if (tabId === 'memory') { content.innerHTML = buildMemory(); bindMemory(); }
      else if (tabId === 'tools') { content.innerHTML = buildTools(); bindTools(); }
      else if (tabId === 'misc') { content.innerHTML = buildMisc(); bindMisc(); }
    }

    function buildPrompt() {
      return `<div class="omd-pr">
        <div class="omd-pr-row">
          <span class="omd-pr-label">启用注入</span>
          <div class="omd-pr-toggle ${isEnabled?'on':''}" id="omd-enable"></div>
        </div>
        <textarea class="omd-pr-textarea" id="omd-input" placeholder="输入系统提示词……">${promptText.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</textarea>
        <div class="omd-pr-actions">
          <button class="omd-pr-btn secondary" id="omd-cancel">取消</button>
          <button class="omd-pr-btn primary" id="omd-save">保存</button>
        </div>
      </div>`;
    }

    function bindPrompt() {
      const toggle = modal.querySelector('#omd-enable');
      const input  = modal.querySelector('#omd-input');
      const save   = modal.querySelector('#omd-save');
      const cancel = modal.querySelector('#omd-cancel');

      makeToggleHandler(toggle, K_ENABLED, v => isEnabled = v, () => {});

      save.addEventListener('click', () => {
        promptText = input.value.trim();
        GM_setValue(K_PROMPT, promptText);
        GM_setValue(K_ENABLED, isEnabled);
        fab.className = 'omd-fab';
        showToast('伪系统提示词已保存');
        close_();
      });

      cancel.addEventListener('click', close_);
    }

    function bindToggle(el, cb) {
      el.addEventListener('click', () => cb(el.classList));
    }

    function makeToggleHandler(el, key, stateSetter, onAction, offAction) {
      bindToggle(el, c => {
        const on = c.toggle('on');
        stateSetter(on);
        GM_setValue(key, on);
        if (on) onAction(); else (offAction || (() => location.reload()))();
      });
    }

    function buildMisc() {
      return `<div class="omd-pr">
        <div class="omd-pr-row">
          <span class="omd-pr-label">隐藏头像（显示默认头像）*</span>
          <div class="omd-pr-toggle ${hideAvatar?'on':''}" id="omd-hide-avatar"></div>
        </div>
        <div class="omd-pr-row">
          <span class="omd-pr-label">自定义用户名*</span>
          <div class="omd-pr-toggle ${usernameEnabled?'on':''}" id="omd-username-enable"></div>
          <input class="omd-pr-textfield" id="omd-username-input" placeholder="用户名" value="${customUsername.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}" style="flex:1;margin-left:8px">
        </div>
        <div class="omd-pr-row">
          <span class="omd-pr-label">输入前缀注入</span>
          <div class="omd-pr-toggle ${timeEnabled?'on':''}" id="omd-time-enable"></div>
        </div>
        <div class="omd-pr-row">
          <span class="omd-pr-label">Token 统计</span>
          <div class="omd-pr-toggle ${tokenEnabled?'on':''}" id="omd-token-enable"></div>
          <input class="omd-pr-textfield" id="omd-token-limit" placeholder="上下文长度" value="${tokenLimit.toLocaleString()}" style="flex:1;margin-left:8px;text-align:right">
        </div>
        <div class="omd-pr-row">
          <span class="omd-pr-label">隐藏聊天中的注入内容</span>
          <div class="omd-pr-toggle ${hideEnabled?'on':''}" id="omd-hide"></div>
        </div>
      </div>`;
    }

    function bindMisc() {
      const avatarToggle = modal.querySelector('#omd-hide-avatar');
      const usernameToggle = modal.querySelector('#omd-username-enable');
      const timeToggle = modal.querySelector('#omd-time-enable');
      const tokenToggle = modal.querySelector('#omd-token-enable');
      const hideToggle = modal.querySelector('#omd-hide');
      const usernameInput = modal.querySelector('#omd-username-input');
      const tokenLimitInput = modal.querySelector('#omd-token-limit');

      makeToggleHandler(avatarToggle, K_HIDE_AVATAR, v => hideAvatar = v, applySettings);
      makeToggleHandler(usernameToggle, K_USERNAME_ENABLED, v => usernameEnabled = v, applySettings);
      makeToggleHandler(timeToggle, K_TIME_ENABLED, v => timeEnabled = v, () => {}, () => {});
      if (hideToggle) makeToggleHandler(hideToggle, K_HIDE, v => hideEnabled = v, hideInjectedSystemPrompt);
      makeToggleHandler(tokenToggle, K_TOKEN_ENABLED, v => { tokenEnabled = v; if (v) { updateTokenVbar(); } else if (tokenVbarEl) { const g = tokenVbarEl.closest('.omd-token-group'); if (g) g.style.display = 'none'; } }, () => {}, () => {});

      usernameInput.addEventListener('blur', () => {
        customUsername = usernameInput.value.trim();
        GM_setValue(K_USERNAME, customUsername);
        if (usernameEnabled) applySettings();
      });

      tokenLimitInput.addEventListener('blur', () => {
        tokenLimit = parseInt(tokenLimitInput.value.replace(/,/g,''), 10) || 1000000;
        GM_setValue(K_TOKEN_LIMIT, tokenLimit);
        if (tokenEnabled) updateTokenVbar();
      });
    }

    function buildTools() {
      const cat = _ensureToolCatalog();
      if (cat.descriptors.length === 0) {
        return `<div class="omd-pr"><p style="color:var(--omd-muted);font-size:13px;padding:12px 0">暂无注册的工具。通过 registerTool() 添加工具后刷新页面即可在此查看。</p></div>`;
      }
      const rows = cat.descriptors.map(d => {
        const n = d.invocationName || d.name;
        const disabled = _isToolDisabled(d);
        return `<div class="omd-pr-row" data-tool="${n}">
          <span class="omd-pr-label">${d.title || n}</span>
          <span style="color:var(--omd-muted);font-size:12px;font-family:monospace;flex:1;margin-left:8px">${n}</span>
          <div class="omd-pr-toggle ${disabled?'':'on'} omd-tool-toggle" data-tool="${n}"></div>
        </div>`;
      }).join('');
      return `<div class="omd-pr"><div class="omd-pr-row"><span class="omd-pr-label">工具 (${cat.descriptors.length})</span></div>${rows}</div>`;
    }

    function bindTools() {
      modal.querySelectorAll('.omd-tool-toggle').forEach(toggle => {
        const name = toggle.dataset.tool;
        const desc = _toolDescriptors.find(d => (d.invocationName || d.name) === name);
        if (!desc) return;
        toggle.addEventListener('click', () => {
          const disabled = toggle.classList.toggle('on');
          _setToolDisabled(desc, !disabled);
          showToast(disabled ? `${name} \u5DF2\u542F\u7528` : `${name} \u5DF2\u7981\u7528`);
        });
      });
    }

    function buildMemory() {
      const list = _memories.length === 0
        ? '<p style="color:var(--omd-muted);font-size:13px;padding:12px 0">暂无记忆。</p>'
        : _memories.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt).map(m => {
            const n = (m.name || '(unnamed)').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const c = (m.content || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 120);
            const tags = (m.tags || []).map(t => `<span style="font-size:11px;color:var(--omd-muted);background:var(--omd-input-bg);padding:1px 6px;border-radius:4px;margin-right:4px">${t}</span>`).join('');
            return `<div class="omd-pr-row" style="align-items:flex-start;padding:6px 0" data-id="${m.id}">
              <div style="flex:1;min-width:0">
                <div style="font-size:13px;font-weight:500;color:var(--omd-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${m.pinned ? '📍 ' : ''}${n}</div>
                <div style="font-size:12px;color:var(--omd-muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${c}</div>
                <div style="margin-top:4px">${tags}<span style="font-size:11px;color:var(--omd-muted)">[${m.type}]</span></div>
              </div>
              <button class="omd-pr-btn secondary omd-mem-del" data-id="${m.id}" style="padding:4px 8px;font-size:11px;flex-shrink:0">删除</button>
            </div>`;
          }).join('');
      return `<div class="omd-pr">
        <div class="omd-pr-row"><span class="omd-pr-label">记忆 (${_memories.length}/100)</span></div>
        <div class="omd-pr-row" style="gap:6px;flex-wrap:wrap">
          <input class="omd-pr-textfield" id="omd-mem-name" placeholder="名称" style="flex:2;min-width:120px">
          <input class="omd-pr-textfield" id="omd-mem-tags" placeholder="标签（英文逗号分隔）" style="flex:1;min-width:80px">
          <select id="omd-mem-type" style="height:36px;background:var(--omd-input-bg);border:1px solid var(--omd-input-border);color:var(--omd-text);border-radius:10px;font-size:13px;padding:0 8px;outline:none;font-family:inherit"><option value="user">用户画像</option><option value="feedback">行为反馈</option><option value="topic">话题上下文</option><option value="reference">参考资料</option></select>
        </div>
        <textarea class="omd-pr-textarea" id="omd-mem-content" placeholder="记忆内容……" style="min-height:60px;margin:6px 0"></textarea>
        <button class="omd-pr-btn primary" id="omd-mem-add" style="padding:6px">保存记忆</button>
        <div style="margin-top:8px">${list}</div>
      </div>`;
    }

    function bindMemory() {
      modal.querySelector('#omd-mem-add').addEventListener('click', () => {
        const name = modal.querySelector('#omd-mem-name').value.trim();
        const content = modal.querySelector('#omd-mem-content').value.trim();
        const type = modal.querySelector('#omd-mem-type').value;
        const tags = modal.querySelector('#omd-mem-tags').value.split(',').map(s => s.trim()).filter(Boolean);
        if (!content) { showToast('请输入记忆内容'); return; }
        _addMemory({ type, name, content, tags, pinned: false });
        showToast('已保存记忆');
        content.innerHTML = buildMemory(); bindMemory();
      });
      modal.querySelectorAll('.omd-mem-del').forEach(btn => {
        btn.addEventListener('click', () => {
          const id = parseInt(btn.dataset.id, 10);
          if (!id) return;
          _deleteMemory(id);
          showToast('已删除记忆 #' + id);
          content.innerHTML = buildMemory(); bindMemory();
        });
      });
    }

    fab.addEventListener('click', open);
    closeBtn.addEventListener('click', close_);
    overlay.addEventListener('click', close_);
    navBtns.forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal.classList.contains('open')) close_(); });
  }

  function hookIndexedDB() {
    const origGet = IDBObjectStore.prototype.get;
    const origGetAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.get = function (...args) {
      const request = origGet.apply(this, args);
      if (this.name === 'history-message') { patchIDBRequest(request); }
      return request;
    };
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = origGetAll.apply(this, args);
      if (this.name === 'history-message') { patchIDBRequest(request); }
      return request;
    };
    function patchIDBRequest(request) {
      const origResultDesc = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'result');
      if (!origResultDesc) return;
      let cleaned = false;
      Object.defineProperty(request, 'result', {
        get() {
          const result = origResultDesc.get.call(this);
          if (result && !cleaned) {
            cleaned = true;
            const cat = _ensureToolCatalog();
            if (cat.descriptors.length > 0) {
              stripToolCallsFromIDBResult(result, { toolDescriptors: cat.descriptors, onToolCallsRestored: getOnToolCallsRestored() });
            }
          }
          return result;
        },
      });
    }
  }

  _registerMemoryTools();
  interceptXHR();
  interceptFetch();
  interceptTextareaValue();
  interceptClipboard();
  hookIndexedDB();

  setupHideObserver();
  hideInjectedSystemPrompt();
  function sanitizeToolExecutionForRestoreStorage(execution) {
    return { name: execution.name, provider: execution.provider, descriptorId: execution.descriptorId, result: { ok: execution.result?.ok, summary: execution.result?.summary, detail: execution.result?.detail && execution.result.detail.length > 4000 ? execution.result.detail.slice(0, 4000) + '\n...[truncated]' : execution.result?.detail, output: execution.result?.output === undefined ? undefined : (typeof execution.result.output === 'string' && execution.result.output.length > 8000 ? execution.result.output.slice(0, 8000) + '\n...[truncated]' : execution.result.output) } };
  }

  async function persistToolBlockSession(session, fullText) {
    if (!session || session.executions.length === 0) return;
    const strippedContent = fullText ? stripToolCalls(fullText, { descriptors: _toolDescriptors }) : '';
    session.content = strippedContent || session.content || ('tool_call:' + (session.executions[0]?.name || 'unknown'));
    session.updatedAt = Date.now();
    const block = { id: session.id, source: 'storage', url: session.url, createdAt: session.createdAt, content: session.content, executions: session.executions.map(sanitizeToolExecutionForRestoreStorage), metadata: { chatSessionId: session.chatSessionId ?? '', toolCount: session.executions.length, updatedAt: session.updatedAt } };
    const key = TOOL_RESTORE_STORAGE_KEY;
    let existing = [];
    try { existing = JSON.parse(GM_getValue(key, '[]')); } catch {}
    const next = [block, ...existing.filter(i => i.id !== block.id)].filter(i => Date.now() - i.createdAt < 2592000000).slice(-100);
    try { GM_setValue(key, JSON.stringify(next)); } catch {}
    restoredToolRecords.set(block.id, block);
    scheduleRenderRestoredToolBlocks();
  }

  function shouldTryRestoreToolBlock(block, currentUrl) {
    const chatSessionId = getToolRecordChatSessionId(block);
    if (chatSessionId) return getCurrentChatSessionId() === chatSessionId;
    if (isToolRecordOnCurrentRoute(block, currentUrl)) return true;
    try { return new URL(block.url).origin === location.origin; } catch { return false; }
  }

  function restorePersistedToolBlocks() {
    const key = TOOL_RESTORE_STORAGE_KEY;
    let blocks = [];
    try { blocks = JSON.parse(GM_getValue(key, '[]')); } catch {}
    if (blocks.length === 0) return;
    const url = getToolBlockUrl();
    const matched = blocks.filter(b => shouldTryRestoreToolBlock(b, url));
    if (matched.length > 0) rememberRestoredToolRecords(matched.map(b => ({ ...b, source: 'storage' })));
  }

  function init() {
    createUI();
    applyWhenReady();
    setupSessionTracker();
    restorePersistedToolBlocks();
  }
  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();
