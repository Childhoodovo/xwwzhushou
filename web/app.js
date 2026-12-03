/* 小蛙蛙助手 · 控制台（原生 JS，无需构建） */
(function () {
  'use strict';

  const SCOPES = [
    { value: 'readonly', label: '只读' },
    { value: 'control', label: '管控' },
    { value: 'full', label: '高危' }
  ];

  const ACTION_LABELS = {
    'sys.info': '查系统信息',
    'dir.list': '列目录',
    'file.read': '读文件',
    'app.open': '打开软件',
    'file.open': '打开文件',
    screenshot: '截屏',
    'shell.run': '执行命令',
    'sys.power': '关机/重启',
    'web.open': '打开网页',
    'web.read': '读网页',
    'desktop.click': '点击桌面',
    'win.ocr': '识屏'
  };

  const STATUS_TEXT = {
    pending: { text: '待领取', color: '#b45309' },
    running: { text: '执行中', color: '#1d4ed8' },
    done: { text: '成功', color: '#047857' },
    failed: { text: '失败', color: '#b91c1c' },
    timeout: { text: '超时', color: '#64748b' },
    cancelled: { text: '已取消', color: '#64748b' }
  };

  const $ = (id) => document.getElementById(id);

  let token = localStorage.getItem('xwwzhushou_token') || '';
  let me = null;
  let agents = [];
  let pairCode = null;
  let busy = '';
  let replaceFor = null;
  let replaceCode = null;
  let openRecords = '';
  let records = {};
  let adminAgents = null;
  let adminBusy = false;

  function esc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  async function api(path, options) {
    const opts = Object.assign({}, options || {});
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (token) opts.headers.Authorization = 'Bearer ' + token;
    const res = await fetch('/api' + path, opts);
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (res.status === 401 && path !== '/auth/login') {
      logout();
      throw new Error('登录已失效，请重新登录');
    }
    if (!res.ok || (body && body.success === false)) {
      const message = (body && body.error) || '请求失败（' + res.status + '）';
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }
    return body;
  }

  function toast(text, isError) {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = [
      'position:fixed', 'left:50%', 'top:24px', 'transform:translateX(-50%)',
      'padding:9px 16px', 'border-radius:9px', 'font-size:13px', 'z-index:99',
      'box-shadow:0 6px 20px rgba(0,0,0,.12)', 'transition:opacity .25s',
      'background:' + (isError ? '#e5484d' : '#111827'), 'color:#fff'
    ].join(';');
    document.body.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; }, 1800);
    setTimeout(() => el.remove(), 2100);
  }

  function relativeTime(value) {
    if (!value) return '从未';
    const diff = Date.now() - new Date(value).getTime();
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    return Math.floor(diff / 86400000) + ' 天前';
  }

  function formatTime(value) {
    if (!value) return '';
    const date = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function renderCodeBox(code, hint) {
    return '' +
      '<div class="code-row">' +
        '<span class="code">' + esc(code.code) + '</span>' +
        '<button class="mini" data-act="copy" data-code="' + esc(code.code) + '">复制</button>' +
        '<span class="code-hint">' + esc(hint) + '</span>' +
      '</div>';
  }

  function renderRecords(agentId) {
    const rows = records[agentId];
    if (!rows) return '<div class="records">读取中…</div>';
    if (!rows.length) return '<div class="records">最近没有执行记录</div>';
    const items = rows.map((row) => {
      const status = STATUS_TEXT[row.status] || { text: row.status, color: 'var(--text-3)' };
      const name = ACTION_LABELS[row.action] || row.action;
      return '' +
        '<div class="record-row">' +
          '<span class="record-time">' + esc(formatTime(row.createdAt)) + '</span>' +
          '<span class="record-name">' + esc(name) + (row.target ? ' · ' + esc(row.target) : '') + '</span>' +
          '<span class="record-status" style="color:' + status.color + '">' + esc(status.text) + '</span>' +
        '</div>';
    }).join('');
    return '<div class="records">' + items + '</div>';
  }

  function renderAgents() {
    const box = $('agents');
    $('agent-count').textContent = agents.length ? agents.length + ' 台' : '';
    // 个人版只带一台电脑：已经绑好就不再显示「绑定新电脑」，换机器走列表里的「换绑」
    $('add-agent').classList.toggle('hidden', agents.length > 0);

    if (!agents.length) {
      box.innerHTML = '' +
        '<div class="empty">还没有绑定电脑。点下面的「＋ 绑定新电脑」生成 8 位绑定码，' +
        '再在要控制的那台电脑上运行 agent\\scripts\\install.bat，把它填进去。</div>';
    } else {
      box.innerHTML = agents.map((agent) => {
        const offline = agent.enabled === false || !agent.online;
        const statusText = agent.enabled === false ? '已停用' : agent.online ? '在线' : '离线';
        const options = SCOPES.map((item) =>
          '<option value="' + item.value + '"' + (agent.scope === item.value ? ' selected' : '') + '>' + item.label + '</option>'
        ).join('');
        const replacing = replaceFor && replaceFor.agentId === agent.agentId && replaceCode;
        return '' +
          '<div class="agent">' +
            '<div class="agent-row">' +
              '<div class="seq' + (agent.enabled === false ? ' off' : '') + '">' + esc(agent.seq || '?') + '</div>' +
              '<div class="agent-main">' +
                '<div class="agent-name">' + esc(agent.name || agent.agentId) +
                  '<span class="dot' + (!offline ? ' online' : '') + '"></span>' +
                  '<span style="font-weight:400;font-size:12px;color:var(--text-3)">' + statusText + '</span>' +
                '</div>' +
                '<div class="agent-sub">' + esc(agent.osName || 'Windows') + ' ' + esc(agent.arch || '') +
                  ' · 最近心跳 ' + esc(relativeTime(agent.lastSeenAt)) + '</div>' +
              '</div>' +
              '<div class="agent-actions">' +
                '<select class="mini" data-act="scope" data-id="' + esc(agent.agentId) + '">' + options + '</select>' +
                '<button class="mini" data-act="unbind" data-id="' + esc(agent.agentId) + '">解绑</button>' +
                '<button class="mini" data-act="replace" data-id="' + esc(agent.agentId) + '">换绑</button>' +
                '<button class="mini' + (openRecords === agent.agentId ? ' active' : '') + '" data-act="records" data-id="' + esc(agent.agentId) + '">记录</button>' +
              '</div>' +
            '</div>' +
            (replacing ? '<div class="code-box">' + renderCodeBox(replaceCode,
              '在新电脑上填这串码：' + (agent.seq || '') + '号会转过去，旧电脑立刻失效') + '</div>' : '') +
            (openRecords === agent.agentId ? renderRecords(agent.agentId) : '') +
          '</div>';
      }).join('');
    }

    const codeBox = $('code-box');
    if (pairCode && !replaceFor) {
      codeBox.classList.remove('hidden');
      codeBox.innerHTML = renderCodeBox(pairCode, '在电脑上运行 agent 并填入这串码，10 分钟内有效');
    } else {
      codeBox.classList.add('hidden');
      codeBox.innerHTML = '';
    }
  }

  async function loadMine() {
    const body = await api('/local-agent/my-binding');
    const data = (body && body.data) || {};
    agents = Array.isArray(data.agents) ? data.agents : (data.agent ? [data.agent] : []);
    pairCode = data.pairCode || null;
    renderAgents();
  }

  async function generateCode(seq) {
    busy = 'code';
    try {
      const body = await api('/local-agent/my-pair-code', {
        method: 'POST',
        body: JSON.stringify(seq ? { seq: seq } : {})
      });
      if (seq) {
        replaceCode = body.data;
        pairCode = null;
      } else {
        pairCode = body.data;
        replaceFor = null;
        replaceCode = null;
      }
      renderAgents();
    } catch (error) {
      toast(error.message, true);
    } finally {
      busy = '';
    }
  }

  async function unbindAgent(agentId) {
    const agent = agents.find((item) => item.agentId === agentId);
    if (!agent) return;
    if (!window.confirm('解绑 ' + (agent.seq || '?') + ' 号电脑「' + (agent.name || agent.agentId) + '」？')) return;
    try {
      await api('/local-agent/my-binding/' + encodeURIComponent(agentId), { method: 'DELETE' });
      toast('已解绑');
      if (replaceFor && replaceFor.agentId === agentId) { replaceFor = null; replaceCode = null; }
      if (openRecords === agentId) openRecords = '';
      await loadMine();
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function updateScope(agentId, scope) {
    const agent = agents.find((item) => item.agentId === agentId);
    const before = agent ? agent.scope : '';
    if (agent) agent.scope = scope;
    try {
      await api('/local-agent/my-binding/' + encodeURIComponent(agentId), {
        method: 'PATCH',
        body: JSON.stringify({ scope: scope })
      });
      toast('权限已更新');
    } catch (error) {
      if (agent) agent.scope = before;
      renderAgents();
      toast(error.message, true);
    }
  }

  async function toggleRecords(agentId) {
    if (openRecords === agentId) {
      openRecords = '';
      renderAgents();
      return;
    }
    openRecords = agentId;
    replaceFor = null;
    replaceCode = null;
    records[agentId] = records[agentId] || null;
    renderAgents();
    try {
      const body = await api('/local-agent/my-binding/' + encodeURIComponent(agentId) + '/commands?limit=10');
      records[agentId] = (body && body.data) || [];
    } catch (error) {
      records[agentId] = [];
      toast(error.message, true);
    }
    if (openRecords === agentId) renderAgents();
  }

  async function loadAdmin() {
    if (adminAgents || adminBusy) return;
    adminBusy = true;
    try {
      const body = await api('/local-agent/agents');
      adminAgents = (body && body.data) || [];
      renderAdmin();
    } catch (error) {
      toast(error.message, true);
    } finally {
      adminBusy = false;
    }
  }

  function renderAdmin() {
    const box = $('admin-body');
    if (!adminAgents || !adminAgents.length) {
      box.innerHTML = '<div class="empty">还没有任何电脑</div>';
      return;
    }
    const rows = adminAgents.map((agent) => {
      const options = SCOPES.map((item) =>
        '<option value="' + item.value + '"' + (agent.scope === item.value ? ' selected' : '') + '>' + item.label + '</option>'
      ).join('');
      return '' +
        '<tr>' +
          '<td>' + esc(agent.seq || '-') + '</td>' +
          '<td>' + esc(agent.name || agent.agentId) + '</td>' +
          '<td style="color:var(--text-3)">' + esc(agent.ownerName || '-') + '</td>' +
          '<td style="color:var(--text-3)">' + (agent.enabled === false ? '已停用' : agent.online ? '在线' : '离线') + '</td>' +
          '<td><select class="mini" data-admin-act="scope" data-id="' + esc(agent.agentId) + '">' + options + '</select></td>' +
          '<td class="right"><button class="mini" data-admin-act="toggle" data-id="' + esc(agent.agentId) + '">' +
            (agent.enabled === false ? '启用' : '停用') + '</button></td>' +
        '</tr>';
    }).join('');
    box.innerHTML = '' +
      '<table><thead><tr><th>编号</th><th>电脑</th><th>归属</th><th>状态</th><th>权限</th><th class="right">操作</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table>';
  }

  async function patchAdmin(agentId, patch) {
    try {
      await api('/local-agent/agents/' + encodeURIComponent(agentId), {
        method: 'PATCH',
        body: JSON.stringify(patch)
      });
      const agent = adminAgents.find((item) => item.agentId === agentId);
      if (agent) {
        Object.keys(patch).forEach((key) => { agent[key] = patch[key]; });
        if (patch.scope) agent.scope = patch.scope;
        if ('enabled' in patch) agent.enabled = patch.enabled;
      }
      renderAdmin();
      toast('已保存');
    } catch (error) {
      toast(error.message, true);
    }
  }

  function showLogin() {
    $('login-view').classList.remove('hidden');
    $('panel-view').classList.add('hidden');
    $('logout').classList.add('hidden');
    $('who').textContent = '';
  }

  function showPanel() {
    $('login-view').classList.add('hidden');
    $('panel-view').classList.remove('hidden');
    $('logout').classList.remove('hidden');
    $('who').textContent = me ? me.username + '（' + (me.role === 'super_admin' ? '管理员' : '成员') + '）' : '';
    $('admin-panel').classList.toggle('hidden', !me || me.role !== 'super_admin');
  }

  function logout() {
    token = '';
    me = null;
    localStorage.removeItem('xwwzhushou_token');
    agents = [];
    pairCode = null;
    adminAgents = null;
    showLogin();
  }

  function bindEvents() {
    $('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      const btn = $('login-btn');
      const errBox = $('login-error');
      errBox.classList.add('hidden');
      btn.disabled = true;
      btn.textContent = '登录中…';
      try {
        const body = await api('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username: $('login-user').value.trim(), password: $('login-pass').value })
        });
        token = body.data.token;
        me = body.data.user;
        localStorage.setItem('xwwzhushou_token', token);
        showPanel();
        await loadMine();
      } catch (error) {
        errBox.textContent = error.message;
        errBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = '登录';
      }
    });

    $('logout').addEventListener('click', logout);

    $('add-agent').addEventListener('click', () => { void generateCode(0); });

    $('agents').addEventListener('click', (event) => {
      const target = event.target.closest('[data-act]');
      if (!target) return;
      const act = target.getAttribute('data-act');
      const agentId = target.getAttribute('data-id');
      if (act === 'copy') {
        navigator.clipboard.writeText(target.getAttribute('data-code') || '').then(
          () => toast('已复制'),
          () => toast('复制失败，请手动选中', true)
        );
        return;
      }
      if (act === 'unbind') { void unbindAgent(agentId); return; }
      if (act === 'replace') {
        const agent = agents.find((item) => item.agentId === agentId);
        if (!agent) return;
        replaceFor = agent;
        replaceCode = null;
        openRecords = '';
        renderAgents();
        void generateCode(agent.seq);
        return;
      }
      if (act === 'records') { void toggleRecords(agentId); return; }
    });

    $('agents').addEventListener('change', (event) => {
      const target = event.target.closest('[data-act="scope"]');
      if (!target) return;
      void updateScope(target.getAttribute('data-id'), target.value);
    });

    $('admin-panel').addEventListener('toggle', (event) => {
      if (event.target.open) void loadAdmin();
    });

    $('admin-body').addEventListener('click', (event) => {
      const target = event.target.closest('[data-admin-act]');
      if (!target) return;
      const agentId = target.getAttribute('data-id');
      if (target.getAttribute('data-admin-act') === 'toggle') {
        const agent = (adminAgents || []).find((item) => item.agentId === agentId);
        if (agent) void patchAdmin(agentId, { enabled: agent.enabled === false });
      }
    });

    $('admin-body').addEventListener('change', (event) => {
      const target = event.target.closest('[data-admin-act="scope"]');
      if (!target) return;
      void patchAdmin(target.getAttribute('data-id'), { scope: target.value });
    });
  }

  async function boot() {
    bindEvents();
    if (!token) {
      showLogin();
      return;
    }
    try {
      const body = await api('/auth/me');
      me = body.data.user;
      showPanel();
      await loadMine();
    } catch (error) {
      showLogin();
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
