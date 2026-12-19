/* eslint-disable no-undef */
(function () {
  const vscode = acquireVsCodeApi();

  const state = {
    messages: [],
    conversations: [],
    activeConversationId: '',
    showHistory: false,
    attachments: [],
    hasApiKey: false,
    hasInstructionsFile: false,
    instructionsPath: ".geminicode/instructions.md",
    model: "gemini-helium",
    streaming: false,
    assistantBuffer: '',
    totalTokensEstimate: 0,
    quota: {
      requestsUsed: 0,
      requestsLimit: 500,
      tokensUsed: 0,
      tokensLimit: 1000000,
      rateLimited: false,
    },
    slashCommands: [{"command":"/expliquer","label":"Expliquer le code","prompt":"Explique clairement ce code, son rôle, ses entrées/sorties et ses cas limites."},{"command":"/refactor","label":"Refactoriser","prompt":"Propose une refactorisation propre et lisible sans changer le comportement fonctionnel."},{"command":"/tests","label":"Générer des tests","prompt":"Écris des tests unitaires pertinents couvrant les cas nominaux et les cas limites."},{"command":"/bug","label":"Trouver les bugs","prompt":"Analyse ce code pour détecter les bugs potentiels, erreurs de typage ou failles."},{"command":"/doc","label":"Documenter","prompt":"Ajoute une documentation concise et utile (JSDoc/docstring) au code joint."}],
  };

  const messagesEl = document.getElementById('messages');
  const historyPanelEl = document.getElementById('history-panel');
  const historyListEl = document.getElementById('history-list');
  const historyBtn = document.getElementById('btn-history');
  const attachmentsEl = document.getElementById('attachments');
  const apiBannerEl = document.getElementById('api-banner');
  const instrStatusEl = document.getElementById('instructions-status');
  const promptEl = document.getElementById('prompt');
  const modelSelectEl = document.getElementById('model-select');
  const sendBtn = document.getElementById('send-btn');
  const stopBtn = document.getElementById('stop-btn');
  const tokenCountEl = document.getElementById('token-count');
  const quotaReqEl = document.getElementById('quota-req');
  const quotaTokEl = document.getElementById('quota-tok');
  const quotaFillEl = document.getElementById('quota-fill');

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderInline(text) {
    return escapeHtml(text)
      .replace(/`([^`]+)`/g, '<code class="md-code-inline">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }

  function parseFenceMeta(info) {
    const trimmed = String(info || '').trim();
    if (!trimmed) return { lang: 'text', filePath: '' };
    const m = trimmed.match(/(?:file|path)=([^\s]+)/);
    const first = trimmed.split(/\s+/)[0] || 'text';
    return {
      lang: first.includes('=') ? 'text' : first,
      filePath: m ? m[1].replace(/^[`'"]+|[`'"]+$/g, '') : '',
    };
  }

  function parseSearchReplace(rawCode) {
    const m = rawCode.match(/<<<<<<<\s*SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>>\s*REPLACE/);
    if (!m) return null;
    return { searchCode: m[1], replaceCode: m[2] };
  }

  function buildCodeBlockHtml(info, rawCode) {
    const meta = parseFenceMeta(info);
    const patch = parseSearchReplace(rawCode);
    const finalCode = patch ? patch.replaceCode : rawCode;
    const encCode = encodeURIComponent(finalCode);
    const encSearch = encodeURIComponent(patch ? patch.searchCode : '');
    const encFile = encodeURIComponent(meta.filePath || '');

    const titleHtml = meta.filePath
      ? '<button class="file-link" data-action="openSelect" data-file="' + encFile + '" data-search="' + encSearch + '" data-code="' + encCode + '">' + escapeHtml(meta.filePath) + '</button>'
      : '<span>' + escapeHtml(meta.lang) + '</span>';

    const selectBtn = meta.filePath
      ? '<button class="code-btn" data-action="openSelect" data-file="' + encFile + '" data-search="' + encSearch + '" data-code="' + encCode + '">' +
          "Sélectionner" +
        '</button>'
      : '';

    const replaceLabel = patch
      ? "Remplacer"
      : "Insérer";

    const bodyHtml = patch
      ? '<div class="patch-old"><div class="patch-label">' + "À remplacer" + '</div><pre><code>' + escapeHtml(patch.searchCode) + '</code></pre></div>' +
        '<div class="patch-new"><div class="patch-label">' + "Nouveau code" + '</div><pre><code>' + escapeHtml(patch.replaceCode) + '</code></pre></div>'
      : '<pre><code>' + escapeHtml(finalCode) + '</code></pre>';

    return (
      '<div class="code-block">' +
        '<div class="code-header">' +
          titleHtml +
          '<div class="code-actions">' +
            '<button class="code-btn" data-action="copy" data-code="' + encCode + '">' +
              "Copier" +
            '</button>' +
            selectBtn +
            '<button class="code-btn primary" data-action="insert" data-file="' + encFile + '" data-search="' + encSearch + '" data-code="' + encCode + '">' +
              replaceLabel +
            '</button>' +
          '</div>' +
        '</div>' +
        bodyHtml +
      '</div>'
    );
  }

  function renderMarkdown(raw) {
    const blocks = [];
    const regex = /```([^\n]*)\n([\s\S]*?)```/g;
    let lastIndex = 0;
    let match;

    while ((match = regex.exec(raw)) !== null) {
      if (match.index > lastIndex) {
        const prose = raw.slice(lastIndex, match.index).trim();
        if (prose) {
          prose.split(/\n\n+/).forEach((para) => {
            blocks.push('<p class="md-p">' + renderInline(para).replace(/\n/g, '<br/>') + '</p>');
          });
        }
      }
      blocks.push(buildCodeBlockHtml(match[1], match[2].replace(/\n$/, '')));
      lastIndex = regex.lastIndex;
    }

    if (lastIndex < raw.length) {
      const tail = raw.slice(lastIndex).trim();
      if (tail) {
        tail.split(/\n\n+/).forEach((para) => {
          blocks.push('<p class="md-p">' + renderInline(para).replace(/\n/g, '<br/>') + '</p>');
        });
      }
    }

    return blocks.join('');
  }

  function renderHistory() {
    historyPanelEl.classList.toggle('hidden', !state.showHistory);
    historyBtn.classList.toggle('active', state.showHistory);
    const saved = state.conversations.filter((c) => c.messageCount > 0);
    historyBtn.textContent = "Historique" + ' (' + saved.length + ')';

    historyListEl.innerHTML = '';
    if (saved.length === 0) {
      const p = document.createElement('div');
      p.className = 'history-empty';
      p.textContent = "Aucune conversation enregistrée pour ce projet.";
      historyListEl.appendChild(p);
      return;
    }

    saved.forEach((conv) => {
      const row = document.createElement('div');
      row.className = 'history-item' + (conv.id === state.activeConversationId ? ' active' : '');

      const main = document.createElement('div');
      main.className = 'history-item-main';
      main.onclick = () => {
        state.showHistory = false;
        vscode.postMessage({ type: 'selectConversation', id: conv.id });
      };

      const title = document.createElement('div');
      title.className = 'history-item-title';
      title.textContent = conv.title;

      const meta = document.createElement('div');
      meta.className = 'history-item-meta';
      const dt = new Date(conv.updatedAt);
      meta.textContent = dt.toLocaleDateString() + ' ' + dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · ' + conv.messageCount + ' msg';

      main.appendChild(title);
      main.appendChild(meta);

      const del = document.createElement('button');
      del.className = 'history-del';
      del.textContent = '×';
      del.title = "Supprimer";
      del.onclick = (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: 'deleteConversation', id: conv.id });
      };

      row.appendChild(main);
      row.appendChild(del);
      historyListEl.appendChild(row);
    });
  }

  function renderAttachments() {
    attachmentsEl.innerHTML = '';
    state.attachments.forEach((att) => {
      const item = document.createElement('div');
      item.className = 'attachment-item';
      const span = document.createElement('span');
      span.className = 'attachment-name';
      span.textContent = att.label;
      span.title = att.path || att.label;

      const btn = document.createElement('button');
      btn.className = 'attachment-remove';
      btn.textContent = '×';
      btn.title = "Retirer";
      btn.onclick = () => vscode.postMessage({ type: 'removeAttachment', id: att.id });

      item.appendChild(span);
      item.appendChild(btn);
      attachmentsEl.appendChild(item);
    });
    tokenCountEl.textContent = state.totalTokensEstimate
      ? '~' + state.totalTokensEstimate.toLocaleString() + ' tok'
      : '0 tok';
  }

  function renderQuota() {
    const q = state.quota || {};
    const reqLimit = q.requestsLimit || 500;
    const tokLimit = q.tokensLimit || 1000000;
    const reqLeft = Math.max(0, reqLimit - (q.requestsUsed || 0));
    const tokLeft = Math.max(0, tokLimit - (q.tokensUsed || 0));
    const reqPct = reqLimit > 0 ? Math.max(0, Math.min(100, Math.round((reqLeft / reqLimit) * 100))) : 0;
    const tokPct = tokLimit > 0 ? Math.max(0, Math.min(100, Math.round((tokLeft / tokLimit) * 100))) : 0;
    const pct = q.rateLimited ? 0 : Math.min(reqPct, tokPct);

    quotaReqEl.className = q.rateLimited || pct <= 10 ? 'quota-error' : pct <= 25 ? 'quota-warn' : '';
    quotaReqEl.textContent = q.rateLimited
      ? "Quota API atteint (429)"
      : "Quota : " + reqLeft + '/' + reqLimit + ' req';
    quotaTokEl.textContent = tokPct + '% (' + tokLeft.toLocaleString() + ' tok)';
    quotaFillEl.value = pct;
    quotaFillEl.className = 'quota-progress' + (q.rateLimited || pct <= 10 ? ' error' : pct <= 25 ? ' warn' : '');
  }

  function renderMessages() {
    messagesEl.innerHTML = '';
    if (state.messages.length === 0 && !state.assistantBuffer) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML =
        '<h3>' + "HarshDev Gemini Code" + '</h3>' +
        '<p>' +
        "Joignez un fichier, votre sélection ou tout le projet, puis posez votre question." +
        '</p>';

      const grid = document.createElement('div');
      grid.className = 'quick-grid';
      state.slashCommands.slice(0, 4).forEach((cmd) => {
        const b = document.createElement('button');
        b.className = 'quick-btn';
        b.textContent = cmd.command + ' — ' + cmd.label;
        b.onclick = () => {
          promptEl.value = cmd.prompt;
          promptEl.focus();
        };
        grid.appendChild(b);
      });
      empty.appendChild(grid);
      messagesEl.appendChild(empty);
      return;
    }

    const list = state.messages.slice();
    if (state.streaming && state.assistantBuffer) {
      list.push({ role: 'assistant', content: state.assistantBuffer });
    }

    list.forEach((msg) => {
      const wrap = document.createElement('div');
      wrap.className = 'msg ' + msg.role + (msg.error ? ' error' : '');
      const role = document.createElement('div');
      role.className = 'msg-role';
      role.textContent = msg.role === 'user' ? "Vous" : 'Gemini';

      const body = document.createElement('div');
      body.className = 'msg-body';

      if (msg.attachments && msg.attachments.length > 0) {
        const att = document.createElement('div');
        att.className = 'msg-attachments';
        att.textContent = msg.attachments.join(' · ');
        body.appendChild(att);
      }

      const content = document.createElement('div');
      content.innerHTML = msg.role === 'user' ? escapeHtml(msg.content).replace(/\n/g, '<br/>') : renderMarkdown(msg.content);
      body.appendChild(content);

      wrap.appendChild(role);
      wrap.appendChild(body);
      messagesEl.appendChild(wrap);
    });

    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function syncControls() {
    sendBtn.disabled = state.streaming;
    stopBtn.classList.toggle('hidden', !state.streaming);
    apiBannerEl.classList.toggle('hidden', state.hasApiKey);
    instrStatusEl.textContent = state.hasInstructionsFile
      ? "Règles : " + state.instructionsPath
      : "Aucune règle projet";
    renderHistory();
    renderQuota();
  }

  function sendCurrentPrompt() {
    const text = promptEl.value.trim();
    if (!text || state.streaming) return;
    vscode.postMessage({
      type: 'sendMessage',
      text,
      model: modelSelectEl.value,
    });
    promptEl.value = '';
  }

  messagesEl.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const action = target.getAttribute('data-action');
    if (!action) return;
    const code = decodeURIComponent(target.getAttribute('data-code') || '');
    const searchCode = decodeURIComponent(target.getAttribute('data-search') || '');
    const filePath = decodeURIComponent(target.getAttribute('data-file') || '');
    if (action === 'copy') {
      vscode.postMessage({ type: 'copyCode', code });
    } else if (action === 'openSelect') {
      vscode.postMessage({ type: 'openAndSelect', filePath, searchCode, code });
    } else if (action === 'insert') {
      vscode.postMessage({ type: 'insertCode', filePath, searchCode, code });
    }
  });

  historyBtn.onclick = () => {
    state.showHistory = !state.showHistory;
    renderHistory();
  };
  document.getElementById('btn-history-close').onclick = () => {
    state.showHistory = false;
    renderHistory();
  };
  document.getElementById('btn-active-file').onclick = () => vscode.postMessage({ type: 'attachActiveFile' });
  document.getElementById('btn-pick-file').onclick = () => vscode.postMessage({ type: 'attachFile' });
  document.getElementById('btn-selection').onclick = () => vscode.postMessage({ type: 'attachSelection' });
  document.getElementById('btn-workspace').onclick = () => vscode.postMessage({ type: 'attachWorkspace' });
  document.getElementById('btn-instructions').onclick = () => vscode.postMessage({ type: 'openInstructions' });
  document.getElementById('btn-set-key').onclick = () => vscode.postMessage({ type: 'setApiKey' });
  document.getElementById('btn-new-chat').onclick = () => vscode.postMessage({ type: 'newChat' });
  document.getElementById('btn-export').onclick = () => vscode.postMessage({ type: 'exportHistory' });
  sendBtn.onclick = sendCurrentPrompt;
  stopBtn.onclick = () => vscode.postMessage({ type: 'stopStream' });

  modelSelectEl.onchange = () => {
    state.model = modelSelectEl.value;
    vscode.postMessage({ type: 'changeModel', model: state.model });
  };

  promptEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendCurrentPrompt();
    }
  });

  window.addEventListener('message', (event) => {
    const msg = event.data;
    switch (msg.type) {
      case 'state':
        state.messages = msg.messages || [];
        state.conversations = msg.conversations || [];
        state.activeConversationId = msg.activeConversationId || '';
        state.attachments = msg.attachments || [];
        state.hasApiKey = Boolean(msg.hasApiKey);
        state.hasInstructionsFile = Boolean(msg.hasInstructionsFile);
        state.instructionsPath = msg.instructionsPath || state.instructionsPath;
        state.totalTokensEstimate = msg.totalTokensEstimate || 0;
        if (msg.quota) {
          state.quota = msg.quota;
        }
        if (msg.model) {
          state.model = msg.model;
          modelSelectEl.value = msg.model;
        }
        renderAttachments();
        renderMessages();
        syncControls();
        break;
      case 'streamStart':
        state.streaming = true;
        state.assistantBuffer = '';
        syncControls();
        break;
      case 'streamDelta':
        state.assistantBuffer += msg.text || '';
        renderMessages();
        break;
      case 'streamEnd':
        state.streaming = false;
        state.assistantBuffer = '';
        syncControls();
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
