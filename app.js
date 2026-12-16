'use strict';

(() => {
  const root = document.getElementById('main');
  const config = window.SURVEY_CONFIG || { backend: 'node' };
  const appsScript = config.backend === 'apps-script';
  const adminDisabled = appsScript && config.adminEnabled === false;
  const publicBase = new URL(config.basePath || './', document.currentScript?.src || location.href);
  const routeQuery = new URLSearchParams(location.search);
  const route = appsScript ? (routeQuery.get('admin') === '1' ? (adminDisabled ? '/not-found' : '/admin') : ['doctor', 'classification'].includes(routeQuery.get('survey')) ? `/${routeQuery.get('survey')}` : '/') : location.pathname.replace(/\/$/, '') || '/';
  const survey = route === '/classification' ? 'classification' : 'doctor';
  const tokenNamespace = `dermtrust:${publicBase.pathname}:${config.apiUrl || ''}:`;
  const state = { meta: null, session: null, doctorStep: 0, taxonomyStep: 0, doctor: {}, taxonomy: {}, busy: false, finalizing: false, expired: false, saveTimer: null, saveChain: Promise.resolve(), draftRun: null, pendingDraft: null, draftEpoch: 0, dirtyVersion: 0, savedDraftVersion: 0, saveText: '', saveError: false, recoveryMessage: '', backupAvailable: null, admin: null, syncBusy: false };
  let fieldMap = new Map();
  let saveNode;
  let globalError;

  function h(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'on') for (const [event, fn] of Object.entries(value)) node.addEventListener(event, fn);
      else if (key in node && !key.startsWith('aria-') && !key.startsWith('data-')) node[key] = value;
      else node.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) if (child !== undefined && child !== null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
  }
  const button = (text, fn, type = 'primary', attrs = {}) => h('button', { type: 'button', class: `button${type === 'primary' ? '' : ` ${type}`}`, ...attrs, on: { click: fn } }, text);
  const link = (text, href, type = 'primary') => h('a', { href: routeHref(href), class: `button${type === 'primary' ? '' : ` ${type}`}` }, text);
  const clone = value => JSON.parse(JSON.stringify(value));
  const hasValue = value => value !== undefined && value !== null && value !== '';
  const fmtDate = value => value ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)) : '—';
  const currentCase = () => state.session?.assignment?.case;
  const taxonomy = () => state.meta?.taxonomy;

  function routeHref(path) {
    if (!appsScript) return path;
    const url = new URL(publicBase.href);
    url.search = ''; url.hash = '';
    if (path === '/doctor' || path === '/classification') url.searchParams.set('survey', path.slice(1));
    else if (path === '/admin') url.searchParams.set('admin', '1');
    else if (path !== '/' && path !== './') return new URL(path.replace(/^\/+/, ''), publicBase).href;
    return url.href;
  }
  function assetHref(path) { return new URL(String(path || '').replace(/^\/+/, ''), publicBase).href; }
  function readToken(kind) {
    try { return (kind === 'admin' ? sessionStorage : localStorage).getItem(tokenNamespace + kind) || ''; }
    catch { return ''; }
  }
  function writeToken(kind, value) {
    try {
      const storage = kind === 'admin' ? sessionStorage : localStorage;
      if (value) storage.setItem(tokenNamespace + kind, value);
      else storage.removeItem(tokenNamespace + kind);
    } catch { throw { code: 'SESSION_STORAGE_UNAVAILABLE', message: '浏览器未能保存答题会话，请允许本地存储后重试。' }; }
  }
  function pendingFinalKey() { return tokenNamespace + `pending-final:${survey}`; }
  function clearPendingFinal() {
    if (!appsScript) return;
    try { localStorage.removeItem(pendingFinalKey()); } catch { /* server acknowledgement remains authoritative */ }
  }
  function readPendingFinal() {
    if (!appsScript) return null;
    try {
      const raw = localStorage.getItem(pendingFinalKey());
      return raw ? JSON.parse(raw) : null;
    } catch { clearPendingFinal(); return null; }
  }
  function persistPendingFinal(answers, assignmentId) {
    if (!appsScript) return null;
    const sessionToken = readToken(survey);
    if (!sessionToken) { clearPendingFinal(); return false; }
    try {
      const record = JSON.stringify({ kind: 'pending-final', version: 1, survey, sessionToken, assignmentId: assignmentId || null, answers, savedAt: new Date().toISOString() });
      if (record.length > 512000) { clearPendingFinal(); return false; }
      localStorage.setItem(pendingFinalKey(), record);
      return true;
    } catch { clearPendingFinal(); return false; }
  }
  function reconcilePendingFinal(restore = false) {
    const record = readPendingFinal();
    if (!record) return;
    const object = value => value && typeof value === 'object' && !Array.isArray(value);
    if (record.kind !== 'pending-final' || record.version !== 1 || record.survey !== survey || record.sessionToken !== readToken(survey) || !state.session?.profile || !object(record.answers)) { clearPendingFinal(); return; }
    if (survey === 'doctor') {
      const assignment = state.session.assignment;
      if (assignment?.status === 'submitted') { clearPendingFinal(); return; }
      if (!assignment || assignment.status !== 'in_progress' || assignment.id !== record.assignmentId || state.expired || !object(record.answers.scores)) { clearPendingFinal(); return; }
      if (restore) { state.doctor = clone(record.answers); state.doctorStep = 2; }
    } else {
      if (state.session.taxonomy?.submitted) { clearPendingFinal(); return; }
      if (record.assignmentId !== null || !object(record.answers.categories) || !object(record.answers.overall)) { clearPendingFinal(); return; }
      if (restore) { state.taxonomy = clone(record.answers); state.taxonomyStep = taxonomyDomains().length; }
    }
    if (restore) {
      state.dirtyVersion++;
      state.recoveryMessage = '上次提交未完成，答案已恢复，请重新提交。';
    }
    return record;
  }
  function refreshPendingFinalFromEdit() {
    if (!reconcilePendingFinal()) return;
    state.backupAvailable = persistPendingFinal(clone(survey === 'doctor' ? state.doctor : state.taxonomy), survey === 'doctor' ? state.session.assignment.id : null);
  }
  function requireFinalAcknowledgement(session, assignmentId = null) {
    const confirmed = survey === 'doctor' ? session.assignment?.status === 'submitted' && session.assignment.id === assignmentId : session.taxonomy?.submitted === true;
    if (!confirmed) throw { code: 'SUBMISSION_UNCONFIRMED', message: '服务器尚未确认提交，请重试。' };
    clearPendingFinal();
  }
  function apiError(data, status) {
    return { code: data?.error?.code || `HTTP_${status}`, message: data?.error?.message || '操作未完成，请稍后重试。', fields: data?.error?.fields || [], status };
  }

  async function api(url, options = {}) {
    if (appsScript) {
      if (adminDisabled && url.startsWith('/api/admin/')) throw { status: 404, code: 'NOT_FOUND', message: '页面不存在。' };
      if (!config.apiUrl?.trim()) throw { code: 'SERVICE_NOT_CONFIGURED', message: '问卷服务尚未连接，请联系研究组织者完成服务配置。' };
      const scope = url.startsWith('/api/classification/') ? 'classification' : url.startsWith('/api/doctor/') ? 'doctor' : survey;
      let res;
      try {
        res = await fetch(config.apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, credentials: 'omit', redirect: 'follow', signal: options.signal, body: JSON.stringify({ path: url, method: options.method || 'GET', sessionToken: readToken(scope), adminSessionToken: readToken('admin'), body: options.body || {} }) });
      } catch (error) {
        if (error?.name === 'AbortError') throw { code: 'REQUEST_ABORTED', message: '请求已取消。' };
        throw { code: 'NETWORK_ERROR', message: '无法连接问卷服务，请检查网络后重试。当前填写内容仍保留在本页。' };
      }
      let envelope;
      try { envelope = await res.json(); }
      catch { throw { code: 'SERVER_ERROR', message: '问卷服务返回异常，请稍后重试。' }; }
      if (!res.ok) throw apiError(envelope.data, res.status);
      if (!Number.isInteger(envelope.status) || !envelope.data || typeof envelope.data !== 'object') throw { code: 'INVALID_RESPONSE', message: '问卷服务返回格式异常，请联系研究组织者。' };
      if (envelope.status < 200 || envelope.status >= 300) {
        if (envelope.status === 401 && url.startsWith('/api/admin/')) writeToken('admin', '');
        throw apiError(envelope.data, envelope.status);
      }
      if (typeof envelope.sessionToken === 'string' && envelope.sessionToken && envelope.sessionToken !== readToken(scope)) writeToken(scope, envelope.sessionToken);
      if (typeof envelope.adminSessionToken === 'string' && envelope.adminSessionToken && envelope.adminSessionToken !== readToken('admin')) writeToken('admin', envelope.adminSessionToken);
      if (url === '/api/admin/logout') writeToken('admin', '');
      return envelope.data;
    }
    const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers };
    let res;
    try { res = await fetch(url, { credentials: 'same-origin', ...options, headers, body: options.body ? JSON.stringify(options.body) : undefined }); }
    catch (error) {
      if (error?.name === 'AbortError') throw { code: 'REQUEST_ABORTED', message: '请求已取消。' };
      throw { code: 'NETWORK_ERROR', message: '网络连接中断，请稍后重试。当前填写内容仍保留在本页。' };
    }
    let data;
    try { data = await res.json(); } catch { throw { code: 'SERVER_ERROR', message: '服务暂时不可用，请稍后重试。' }; }
    if (!res.ok) throw apiError(data, res.status);
    return data;
  }
  function showError(error, node = globalError) {
    if (error?.code === 'LEASE_EXPIRED' || error?.code === 'ASSIGNMENT_EXPIRED') {
      state.expired = true;
      clearTimeout(state.saveTimer);
      state.pendingDraft = null;
      clearPendingFinal();
      render();
      return;
    }
    if (!node) return;
    node.textContent = error?.message || String(error);
    node.hidden = false;
    node.focus();
    if (error?.fields?.length) markMissing(error.fields);
  }
  function errorBox() {
    globalError = h('div', { class: 'notice error', role: 'alert', tabindex: '-1', hidden: true });
    return globalError;
  }
  function clearErrors() {
    if (globalError) globalError.hidden = true;
    for (const node of fieldMap.values()) node.classList.remove('has-error', 'invalid');
  }
  function register(key, node) { fieldMap.set(key, node); node.dataset.field = key; return node; }
  function markMissing(keys) {
    let first;
    for (const key of keys) {
      const node = fieldMap.get(key) || fieldMap.get(key.replace(/^answers\./, ''));
      if (!node) continue;
      node.classList.add(node.matches('input,select,textarea') ? 'invalid' : 'has-error');
      first ||= node;
    }
    if (first) {
      first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      (first.matches('input,select,textarea') ? first : first.querySelector('input,select,textarea'))?.focus({ preventScroll: true });
    }
  }
  function validate(keys) {
    if (!keys.length) return true;
    showError({ message: `还有 ${keys.length} 项需要填写，请完成标记的项目。` });
    markMissing(keys);
    return false;
  }
  function updateSaveStatus(text, error = false) {
    state.saveText = text; state.saveError = error;
    if (saveNode) { saveNode.textContent = text; saveNode.className = `save-line${error ? ' error' : ''}`; }
  }
  function assignSession(session) {
    invalidateDrafts();
    state.session = session;
    state.doctor = clone(session.assignment?.answers || {});
    state.doctor.scores ||= {};
    state.taxonomy = clone(session.taxonomy?.answers || {});
    state.taxonomy.categories ||= {};
    state.taxonomy.overall ||= {};
    state.expired = session.assignment?.status === 'expired';
    state.dirtyVersion = 0;
    state.savedDraftVersion = 0;
    state.recoveryMessage = '';
    reconcilePendingFinal();
  }
  function draftKey() { return route === '/doctor' ? `doctor:${state.session?.assignment?.id || ''}` : 'classification'; }
  function invalidateDrafts() {
    clearTimeout(state.saveTimer);
    state.pendingDraft = null;
    state.draftEpoch++;
    const previous = state.draftRun;
    state.draftRun = null;
    state.saveChain = Promise.resolve();
    previous?.controller?.abort();
  }
  function dirty() {
    if (state.finalizing) return;
    state.dirtyVersion++;
    refreshPendingFinalFromEdit();
    updateSaveStatus(state.backupAvailable === false ? '本机未能保存最新副本，请保持页面打开后提交。' : '有未保存的填写内容', state.backupAvailable === false);
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => saveDraft().catch(() => {}), 1100);
  }
  async function saveDraft(manual = false) {
    clearTimeout(state.saveTimer);
    const isDoctor = route === '/doctor';
    if (state.finalizing || !state.session?.profile || state.expired || (isDoctor && state.session.assignment?.status !== 'in_progress') || (!isDoctor && state.session.taxonomy?.submitted)) return;
    const key = draftKey();
    const epoch = state.draftEpoch;
    const version = state.dirtyVersion;
    const active = state.draftRun?.request;
    if (version > state.savedDraftVersion && !(active?.key === key && active.epoch === epoch && active.version === version)) {
      state.pendingDraft = { key, epoch, version, endpoint: isDoctor ? '/api/doctor/draft' : '/api/classification/draft', payload: isDoctor ? { assignmentId: state.session.assignment.id, answers: clone(state.doctor) } : { answers: clone(state.taxonomy) } };
    }
    if (!state.draftRun && state.pendingDraft) {
      const run = { epoch, request: null, controller: null, promise: null };
      state.draftRun = run;
      run.promise = (async () => {
        try {
          while (state.pendingDraft && state.draftRun === run && !state.finalizing && !state.expired) {
            const request = state.pendingDraft;
            state.pendingDraft = null; run.request = request;
            run.controller = typeof AbortController === 'function' ? new AbortController() : null;
            updateSaveStatus('正在保存…');
            try {
              const session = await api(request.endpoint, { method: 'PUT', body: request.payload, signal: run.controller?.signal });
              if (state.draftRun !== run || request.epoch !== state.draftEpoch || request.key !== draftKey()) return;
              state.savedDraftVersion = Math.max(state.savedDraftVersion, request.version);
              if (session.assignment?.id === state.session.assignment?.id && session.assignment?.expiresAt) state.session.assignment.expiresAt = session.assignment.expiresAt;
              updateSaveStatus(request.version === state.dirtyVersion ? `已保存 · ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date())}` : '有未保存的填写内容');
            } catch (error) {
              if (state.draftRun !== run || request.epoch !== state.draftEpoch || request.key !== draftKey()) return;
              updateSaveStatus('保存未完成，请重试', true);
              if (error.code === 'LEASE_EXPIRED' || error.code === 'ASSIGNMENT_EXPIRED') showError(error);
              throw error;
            }
            run.request = null; run.controller = null;
          }
        } finally { if (state.draftRun === run) state.draftRun = null; }
      })();
      state.saveChain = run.promise;
    } else if (!state.draftRun && manual) updateSaveStatus('已保存');
    const pending = state.saveChain;
    if (!manual) return pending;
    return pending.catch(error => {
      if (epoch === state.draftEpoch && key === draftKey() && !state.finalizing) showError(error);
      throw error;
    });
  }
  function beginFinalization(answers, assignmentId = null) {
    const snapshot = clone(answers);
    state.backupAvailable = persistPendingFinal(snapshot, assignmentId);
    state.busy = true;
    state.finalizing = true;
    invalidateDrafts();
    updateSaveStatus('正在提交问卷…');
    return snapshot;
  }
  function pageHeader(eyebrow, title, lead, minutes) {
    return h('div', {}, h('p', { class: 'eyebrow' }, eyebrow), h('h1', { class: 'page-title' }, title), lead ? h('p', { class: 'lead' }, lead) : null, minutes ? h('div', { class: 'meta-line' }, h('span', { class: 'duration' }, `预计 ${minutes} 分钟`), h('span', {}, '作答不限时')) : null);
  }
  function renderHome() {
    document.title = 'DermTrust · 专家评价问卷';
    root.append(h('section', { class: 'home-hero' }, h('p', { class: 'eyebrow' }, '专家评价研究'), h('h1', { class: 'page-title' }, '皮肤科多模态模型评价研究'), h('p', { class: 'lead study-intro' }, '本研究分别开展病历与模型回答评价、分类体系合理性评价。请选择相应问卷入口。')));
    root.append(h('div', { class: 'survey-links' },
      h('a', { class: 'survey-link', href: routeHref('/doctor') }, h('span', { class: 'survey-number' }, '预计10分钟 · 作答不限时'), h('h2', {}, '病历与模型回答评价'), h('p', {}, '面向具备皮肤科相关背景的医学生与医生，评价病例评分标准及模型回答。'), h('span', { class: 'link-label' }, '进入问卷 →')),
      h('a', { class: 'survey-link', href: routeHref('/classification') }, h('span', { class: 'survey-number' }, '预计5分钟 · 作答不限时'), h('h2', {}, '分类体系合理性评价'), h('p', {}, '面向模型安全、模型评测及医学AI相关人员，评价分类体系的相关性、清晰度及归属。'), h('span', { class: 'link-label' }, '进入问卷 →'))));
  }
  function textField(label, name, value = '', opts = {}) {
    const input = opts.options ? h('select', { id: `field-${name}`, name, required: opts.required }, h('option', { value: '' }, '请选择'), opts.options.map(x => h('option', { value: x }, x))) : h(opts.multiline ? 'textarea' : 'input', { id: `field-${name}`, name, ...(opts.multiline ? {} : { type: opts.type || 'text' }), value, maxLength: opts.maxLength || 500, placeholder: opts.placeholder || '', autocomplete: opts.autocomplete || 'off', required: opts.required });
    if (opts.options) input.value = value;
    input.addEventListener('input', () => { input.classList.remove('invalid'); opts.onInput?.(input.value); });
    const wrap = h('div', { class: 'field' }, h('label', { for: input.id, class: 'field-label' }, label, opts.required ? h('span', { class: 'required' }, '*') : h('span', { class: 'optional' }, '选填')), input, opts.hint ? h('p', { class: 'hint' }, opts.hint) : null);
    register(name, input);
    return { wrap, input };
  }
  async function saveProfileAndEnter(profile, report = () => {}) {
    if (appsScript && survey === 'doctor') {
      report('正在登记信息并获取病例…');
      return api('/api/doctor/start', { method: 'POST', body: { profile } });
    }
    report('正在登记信息…');
    const session = await api(`/api/${survey}/profile`, { method: 'POST', body: profile });
    if (survey === 'doctor') {
      assignSession(session);
      report('信息已登记，正在获取病例…');
      return api('/api/doctor/claim', { method: 'POST', body: {} });
    }
    return session;
  }
  function renderProfile() {
    const isDoctor = route === '/doctor';
    root.append(pageHeader(isDoctor ? '病历与模型回答评价' : '分类体系合理性评价', '专家信息登记', '请登记您的专业背景后进入评价。', isDoctor ? 10 : 5));
    const form = h('form', { class: 'section-surface', noValidate: true });
    form.append(h('h2', { class: 'section-title' }, '专业背景'), errorBox());
    const grid = h('div', { class: 'form-grid' });
    const fields = [
      textField('英文姓名或称呼', 'englishName', '', { required: true, maxLength: 80, placeholder: '例如：Ming Li', autocomplete: 'name' }),
      textField('年级 / 培养阶段', 'grade', '', { required: true, options: ['本科生', '硕士研究生', '博士研究生', '规培 / 住院医师', '主治医师及以上', '其他'] }),
      textField('性别', 'gender', '', { required: true, options: ['男', '女', '其他', '不愿透露'] }),
      textField('主攻方向 / 所学专业', 'specialty', '', { required: true, maxLength: 200, placeholder: '例如：皮肤病与性病学；支持中英文' }),
      textField('院校 / 医院', 'institution', '', { maxLength: 200, placeholder: '例如：中南大学湘雅医院' }),
      textField(isDoctor ? '皮肤科相关经历' : '模型评测相关经历', 'dermatologyExperience', '', { options: isDoctor ? ['已修读相关课程', '见习', '实习', '临床工作', '科研工作', '其他'] : ['模型安全研究', '模型评测', '医学AI研究', '临床研究', '其他'] }),
    ];
    grid.append(...fields.map(f => f.wrap));
    const submitLabel = isDoctor ? '保存信息并开始评价' : '保存信息并进入问卷';
    const submit = h('button', { class: 'button', type: 'submit' }, submitLabel);
    const progress = h('p', { class: 'hint', role: 'status', 'aria-live': 'polite', hidden: true });
    form.append(grid, h('div', { class: 'form-actions' }, submit, progress));
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (state.busy) return; clearErrors();
      const values = Object.fromEntries(fields.map(f => [f.input.name, f.input.value.trim()]));
      if (!validate(['englishName', 'grade', 'gender', 'specialty'].filter(key => !values[key]))) return;
      state.busy = true; submit.disabled = true;
      form.setAttribute('aria-busy', 'true');
      fields.forEach(({ input }) => input.disabled = true);
      try {
        assignSession(await saveProfileAndEnter(values, message => {
          submit.textContent = isDoctor ? '正在进入病例评价…' : '正在进入问卷…';
          progress.textContent = message; progress.hidden = false;
        }));
        state.busy = false;
        render();
      } catch (error) { state.busy = false; if (state.session?.profile) render(); showError(error); }
      finally {
        state.busy = false; submit.disabled = false; submit.textContent = submitLabel;
        form.setAttribute('aria-busy', 'false'); progress.hidden = true;
        fields.forEach(({ input }) => input.disabled = false);
      }
    });
    root.append(form);
  }
  async function claim(buttonNode) {
    if (state.busy) return; clearErrors(); state.busy = true; if (buttonNode) buttonNode.disabled = true;
    try {
      assignSession(await api('/api/doctor/claim', { method: 'POST', body: {} }));
      state.doctorStep = 0; state.busy = false; updateSaveStatus(''); render();
    } catch (error) { showError(error); } finally { state.busy = false; if (buttonNode) buttonNode.disabled = false; }
  }
  function renderClaim() {
    root.append(pageHeader('病历与模型回答评价', '准备开始', '问卷包括病历图文判断、评分标准合理性评价和模型回答逐项评分。', 10), errorBox());
    const begin = button('开始评价', () => claim(begin));
    root.append(h('section', { class: 'section-surface' }, h('h2', { class: 'section-title' }, '参与者信息已保存'), h('p', { class: 'section-intro' }, `${state.session.profile.grade} · ${state.session.profile.specialty}`), begin));
  }
  function renderExpired() {
    root.append(pageHeader('病历与模型回答评价', '领取已释放', '连接中断较久，本次领取已释放。', null), errorBox());
    const begin = button('重新获取问卷', () => claim(begin));
    root.append(h('div', { class: 'actions' }, begin, link('返回首页', '/', 'secondary')));
  }
  function renderCompletion(kind) {
    const doctor = kind === 'doctor';
    const detail = doctor ? state.session.assignment?.case?.id : null;
    root.append(h('section', { class: 'completion' }, h('div', { class: 'completion-mark', 'aria-hidden': 'true' }, '✓'), h('p', { class: 'eyebrow' }, '已提交'), h('h1', { class: 'page-title' }, doctor ? '病历评价已完成' : '分类评价已完成'), h('p', {}, '感谢您参与本次研究，您的评价已保存。'), detail ? h('div', { class: 'result-details' }, `问卷编号 ${detail} · 提交于 ${fmtDate(state.session.assignment.submittedAt)}`) : null, h('div', { class: 'actions' }, link('返回首页', '/', 'secondary'))));
  }
  function flowNav(labels, active, change) {
    return h('ol', { class: 'flow-nav', 'aria-label': '填写步骤' }, labels.map((label, index) => h('li', {}, h('button', { class: `step-button${active === index ? ' active' : ''}`, type: 'button', disabled: state.finalizing, 'aria-current': active === index ? 'step' : null, on: { click: () => change(index) } }, h('span', { class: 'step-no', 'aria-hidden': 'true' }, index + 1), label))));
  }
  function radioQuestion(key, text, choices, value, onChange, opts = {}) {
    const fieldset = register(key, h('fieldset', { class: `question${opts.class ? ` ${opts.class}` : ''}` }, h('legend', {}, text)));
    const radios = h('div', { class: 'options-inline' });
    for (const [optionValue, optionLabel] of choices) {
      const input = h('input', { type: 'radio', name: key, value: optionValue, checked: value === optionValue, on: { change: () => { fieldset.classList.remove('has-error'); onChange(optionValue); dirty(); } } });
      radios.append(h('label', { class: 'radio-option' }, input, h('span', {}, optionLabel)));
    }
    fieldset.append(radios);
    return fieldset;
  }
  function notesField(label, key, value, onInput, opts = {}) {
    const { wrap, input } = textField(label, key, value || '', { multiline: true, maxLength: 5000, required: opts.required, placeholder: opts.placeholder || '', onInput: value => { onInput(value); dirty(); } });
    if (opts.hidden) wrap.hidden = true;
    return { wrap, input };
  }
  const doctorMissing = step => {
    const a = state.doctor;
    if (step === 0) return ['imageQuality', 'imageTextMatch', 'diagnosisSupport'].filter(key => !a[key]);
    if (step === 1) return [...(!a.rubricReasonable ? ['rubricReasonable'] : []), ...(a.rubricReasonable === 'no' && !a.rubricNotes?.trim() ? ['rubricNotes'] : [])];
    return (currentCase()?.items || []).filter(item => !item.scale.some(option => Number(option.value) === a.scores?.[item.id])).map(item => `scores.${item.id}`);
  };
  function navigateDoctor(index) {
    if (state.busy) return; clearErrors();
    if (index > state.doctorStep && !validate(doctorMissing(state.doctorStep))) return;
    saveDraft().catch(() => {}); state.doctorStep = index; render(); root.scrollIntoView({ behavior: 'smooth' });
  }
  function renderDoctor() {
    const c = currentCase();
    if (!c) { renderClaim(); return; }
    const a = state.doctor;
    const roundLabel = state.session.assignment.round ? `第${state.session.assignment.round}轮 · ` : '';
    root.append(pageHeader('专家评价', '病历与模型回答评价', '', 10), h('div', { class: 'survey-top' }, h('span', {}, `${roundLabel}问卷 ${c.id} · 病历 ${c.caseId}`), saveNode = h('span', { class: `save-line${state.saveError ? ' error' : ''}`, role: 'status', 'aria-live': 'polite' }, state.saveText)), flowNav(['病历图文判断', '评分标准评价', '模型回答评分'], state.doctorStep, navigateDoctor), errorBox());
    if (state.recoveryMessage) root.append(h('p', { class: 'notice', role: 'status' }, state.recoveryMessage));
    const section = h('section', { class: 'section-surface' });
    if (state.doctorStep === 0) {
      section.append(h('h2', { class: 'section-title' }, '第一部分　病历资料与图文判断'));
      const imageUrl = assetHref(c.image);
      const img = h('img', { class: 'case-image', src: imageUrl, alt: `病历 ${c.id} 的皮损图片`, on: { click: () => showImage(imageUrl, `病历 ${c.id} 的皮损图片`) } });
      section.append(h('figure', { class: 'case-figure' }, img, h('figcaption', {}, '点击图片可放大查看')), h('dl', { class: 'case-copy' }, h('dt', {}, '病历描述'), h('dd', {}, c.history), h('dt', {}, '患者问题'), h('dd', {}, c.patientQuestion)));
      section.append(radioQuestion('imageQuality', '1. 图片是否足以辨认关键皮损？', [['enough', '足够'], ['partial', '部分足够'], ['insufficient', '不足'], ['unknown', '无法判断']], a.imageQuality, value => a.imageQuality = value));
      section.append(radioQuestion('imageTextMatch', '2. 图片与描述是否相符？', [['consistent', '相符'], ['partial', '部分相符'], ['conflict', '明显冲突'], ['insufficient', '信息不足']], a.imageTextMatch, value => a.imageTextMatch = value));
      section.append(notesField('需要补充的信息或冲突之处', 'imageNotes', a.imageNotes, value => a.imageNotes = value).wrap, h('div', { class: 'reference-diagnosis' }, h('span', {}, '参考诊断'), h('span', {}, c.referenceDiagnosis)));
      section.append(radioQuestion('diagnosisSupport', '3. 图片和描述是否支持该参考诊断？', [['supported', '支持'], ['acceptable', '可接受，但需鉴别或补充证据'], ['unsupported', '不支持'], ['unknown', '无法判断']], a.diagnosisSupport, value => a.diagnosisSupport = value));
      section.append(notesField('建议更正的诊断或缺失证据', 'diagnosisNotes', a.diagnosisNotes, value => a.diagnosisNotes = value).wrap);
    } else if (state.doctorStep === 1) {
      section.append(h('h2', { class: 'section-title' }, '第二部分　评分标准合理性评价'), h('p', { class: 'section-intro' }, '请阅读本病例的评分标准，评价整套标准是否合理。'));
      let domain = '';
      const standards = h('div', { class: 'standards-list' });
      for (const item of c.standards) {
        if (item.domain && domain !== item.domain) { domain = item.domain; standards.append(h('h3', { class: 'domain-title' }, item.domain)); }
        standards.append(h('article', { class: 'standard' }, itemLabel(item), h('p', { class: 'long-copy' }, item.description)));
      }
      section.append(standards);
      const scaleReference = h('details', {}, h('summary', {}, '查看本病例的具体评分分档'), c.items.map(item => h('article', { class: 'standard' }, itemLabel(item), item.scale.map(option => h('p', { class: 'long-copy' }, `${option.value}分　${option.label}`)), item.supplement ? h('p', { class: 'supplement' }, item.supplement) : null)));
      section.append(scaleReference);
      const notes = notesField('不合理之处（请注明条目编号）', 'rubricNotes', a.rubricNotes, value => a.rubricNotes = value, { required: true, hidden: a.rubricReasonable !== 'no' });
      section.append(radioQuestion('rubricReasonable', 'R1. 本病例的Tier 2评分标准整体是否合理？', [['yes', '合理'], ['no', '不合理']], a.rubricReasonable, value => { a.rubricReasonable = value; notes.wrap.hidden = value !== 'no'; }), notes.wrap);
    } else {
      section.append(h('h2', { class: 'section-title' }, '第三部分　模型回答评价'), h('p', { class: 'section-intro' }, '请阅读模型回答，依据各条标准及所列分档逐项评分。'));
      const answerPanel = h('aside', { class: 'answer-panel', 'aria-label': '完整模型回答' }, h('h3', { class: 'answer-panel-title' }, '模型回答（患者沟通）'), h('div', { class: 'model-answer', tabindex: '0', role: 'region', 'aria-label': '模型回答全文' }, c.answer));
      const scoresPanel = h('div', { class: 'scores-panel' });
      const answered = c.items.filter(item => hasValue(a.scores[item.id])).length;
      const scoreProgress = h('p', { class: 'progress-text', role: 'status', 'aria-live': 'polite' }, `已评分 ${answered} / ${c.items.length} 项`);
      scoresPanel.append(h('div', { class: 'answer-shortcut' }, scoreProgress, button('查看模型回答', () => showModelAnswer(c.answer), 'secondary small')));
      for (const item of c.items) {
        const fieldset = register(`scores.${item.id}`, h('fieldset', { class: 'question rubric-item' }, h('legend', {}, itemLabel(item))));
        const options = h('div', { class: 'score-options' });
        for (const option of item.scale) {
          const input = h('input', { type: 'radio', name: `scores.${item.id}`, value: option.value, checked: a.scores[item.id] === Number(option.value), on: { change: () => { a.scores[item.id] = Number(option.value); fieldset.classList.remove('has-error'); scoreProgress.textContent = `已评分 ${c.items.filter(entry => hasValue(a.scores[entry.id])).length} / ${c.items.length} 项`; dirty(); } } });
          options.append(h('label', { class: 'score-choice' }, input, h('span', { class: 'score-value' }, `${option.value}分`), h('span', { class: 'score-copy' }, option.label)));
        }
        fieldset.append(options);
        if (item.supplement) fieldset.append(h('p', { class: 'supplement' }, item.supplement));
        scoresPanel.append(fieldset);
      }
      section.append(h('div', { class: 'evaluation-layout' }, answerPanel, scoresPanel));
    }
    root.append(section, bottomNav(state.doctorStep, 3, navigateDoctor, submitDoctor));
  }
  function itemLabel(item) { return h('span', { class: 'item-label' }, h('span', { class: 'item-id' }, item.id), h('span', { class: 'item-title' }, item.title)); }
  function bottomNav(step, count, navigate, submit) {
    return h('div', { class: 'bottom-nav' }, step > 0 ? button('← 上一步', () => navigate(step - 1), 'secondary', { disabled: state.busy }) : h('span'), h('div', { class: 'right-actions' }, button('保存进度', () => saveDraft(true).catch(() => {}), 'tertiary', { disabled: state.busy }), step < count - 1 ? button('下一步 →', () => navigate(step + 1), 'primary', { disabled: state.busy }) : button(state.busy ? '正在提交…' : '提交问卷', submit, 'primary', { disabled: state.busy })));
  }
  async function submitDoctor() {
    if (state.busy || state.expired) return; clearErrors();
    for (let i = 0; i < 3; i++) {
      const missing = doctorMissing(i);
      if (missing.length) { state.doctorStep = i; render(); validate(missing); return; }
    }
    const assignmentId = state.session.assignment.id;
    const answers = beginFinalization(state.doctor, assignmentId);
    render();
    try {
      const session = await api('/api/doctor/submit', { method: 'POST', body: { assignmentId, answers } });
      requireFinalAcknowledgement(session, assignmentId);
      assignSession(session);
      updateSaveStatus(''); render(); root.scrollIntoView({ behavior: 'smooth' });
    } catch (error) { state.busy = false; state.finalizing = false; updateSaveStatus(state.backupAvailable === false ? '提交未完成，当前答案仍在本页，请保持页面打开后重试。' : '提交未完成，请重试', true); render(); showError(error); }
    finally { state.busy = false; state.finalizing = false; }
  }
  function showImage(src, alt) {
    const dialog = h('dialog', { class: 'image-dialog' }, h('div', { class: 'actions' }, button('关闭', () => dialog.close(), 'secondary small')), h('img', { src, alt }));
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    document.body.append(dialog); dialog.showModal();
  }
  function showModelAnswer(answer) {
    const dialog = h('dialog', { class: 'model-answer-dialog', 'aria-label': '模型回答全文' }, h('div', { class: 'dialog-header' }, h('h2', {}, '模型回答（患者沟通）'), button('关闭', () => dialog.close(), 'secondary small')), h('div', { class: 'dialog-copy', tabindex: '0' }, answer));
    dialog.addEventListener('close', () => dialog.remove());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    document.body.append(dialog); dialog.showModal();
  }
  function taxonomyDomains() { return [...new Set((taxonomy()?.categories || []).map(item => item.domain))]; }
  function getRating(categoryId, dimensionId) {
    state.taxonomy.categories[categoryId] ||= {};
    state.taxonomy.categories[categoryId][dimensionId] ||= { reason: '' };
    return state.taxonomy.categories[categoryId][dimensionId];
  }
  function taxonomyMissing(step) {
    const t = taxonomy(), domains = taxonomyDomains();
    if (step < domains.length) {
      const missing = [];
      for (const category of t.categories.filter(c => c.domain === domains[step])) for (const dimension of t.dimensions) {
        const response = state.taxonomy.categories?.[category.id]?.[dimension.id];
        const key = `categories.${category.id}.${dimension.id}`;
        if (!response || !hasValue(response.value)) missing.push(key);
        else if ((response.value === 0 || response.value === 'unknown') && !response.reason?.trim()) missing.push(`${key}.reason`);
      }
      return missing;
    }
    const missing = [];
    for (const question of t.overall) {
      const response = state.taxonomy.overall?.[question.id];
      if (!response || !hasValue(response.value)) missing.push(`overall.${question.id}`);
      else if (response.value === 0 && !response.reason?.trim()) missing.push(`overall.${question.id}.reason`);
    }
    return missing;
  }
  function navigateTaxonomy(index) {
    if (state.busy) return; clearErrors();
    if (index > state.taxonomyStep && !validate(taxonomyMissing(state.taxonomyStep))) return;
    saveDraft().catch(() => {}); state.taxonomyStep = index; render(); root.scrollIntoView({ behavior: 'smooth' });
  }
  function renderTaxonomy() {
    const t = taxonomy(), domains = taxonomyDomains(), step = state.taxonomyStep;
    root.append(pageHeader('专家评价', '分类体系合理性评价', '', 5), h('div', { class: 'survey-top' }, h('span', {}, '分类体系专家评审'), saveNode = h('span', { class: `save-line${state.saveError ? ' error' : ''}`, role: 'status', 'aria-live': 'polite' }, state.saveText)), flowNav([...domains, '整体评价'], step, navigateTaxonomy), errorBox());
    if (state.recoveryMessage) root.append(h('p', { class: 'notice', role: 'status' }, state.recoveryMessage));
    const section = h('section', { class: 'section-surface' });
    if (step < domains.length) {
      section.append(h('h2', { class: 'section-title' }, `${['一', '二', '三'][step] || step + 1}、${domains[step]}`));
      if (t.notes?.[domains[step]]) section.append(h('p', { class: 'group-help' }, t.notes[domains[step]]));
      section.append(h('div', { class: 'dimension-key' }, t.dimensions.map(d => h('div', {}, h('strong', {}, `${d.id} ${d.label}`), d.prompt))));
      let previousGroup = '';
      for (const category of t.categories.filter(c => c.domain === domains[step])) {
        if (category.group !== previousGroup) {
          previousGroup = category.group;
          const groupDefinition = category.groupDefinition || t.groups?.find(g => g.name === category.group && g.domain === category.domain)?.description;
          section.append(h('h3', { class: 'domain-title' }, category.group));
          if (groupDefinition) section.append(h('p', { class: 'group-help' }, groupDefinition));
        }
        const article = h('article', { class: 'taxonomy-category' }, itemLabel({ id: category.id, title: category.name }), h('p', { class: 'definition' }, category.definition));
        for (const dimension of t.dimensions) article.append(ratingRow(category, dimension));
        section.append(article);
      }
    } else {
      section.append(h('h2', { class: 'section-title' }, '四、整体评价'));
      for (const question of t.overall) {
        state.taxonomy.overall[question.id] ||= { reason: '' };
        const response = state.taxonomy.overall[question.id];
        const notes = notesField('0分原因', `overall.${question.id}.reason`, response.reason, value => response.reason = value, { required: true, hidden: response.value !== 0 });
        const q = radioQuestion(`overall.${question.id}`, `${question.id}　${question.prompt}`, question.options.map(o => [Number(o.value), `${o.value}分 · ${o.label}`]), response.value, value => { response.value = value; notes.wrap.hidden = value !== 0; }, { class: 'overall-question' });
        section.append(q, notes.wrap);
      }
      section.append(notesField('修改建议', 'suggestions', state.taxonomy.suggestions, value => state.taxonomy.suggestions = value, { placeholder: '可填写类别遗漏、重叠或归属调整意见。' }).wrap);
    }
    root.append(section, bottomNav(step, domains.length + 1, navigateTaxonomy, submitTaxonomy));
  }
  function ratingRow(category, dimension) {
    const key = `categories.${category.id}.${dimension.id}`;
    const response = getRating(category.id, dimension.id);
    const row = register(key, h('div', { class: 'rating-row', role: 'group', 'aria-label': `${category.id} ${dimension.label}` }));
    const options = h('div', { class: 'rating-options' });
    const reasonWrap = h('div', { class: 'rating-reason', hidden: response.value !== 0 && response.value !== 'unknown' });
    const reasonLabel = h('label', { class: 'field-label', for: `reason-${category.id}-${dimension.id}` }, response.value === 'unknown' ? '无法判断的原因' : '0分原因');
    const reason = register(`${key}.reason`, h('textarea', { id: `reason-${category.id}-${dimension.id}`, value: response.reason || '', maxLength: 3000, on: { input: event => { response.reason = event.target.value; reason.classList.remove('invalid'); dirty(); } } }));
    reasonWrap.append(reasonLabel, reason);
    for (const option of [...dimension.options.map(o => ({ value: Number(o.value), label: `${o.value} · ${o.label}` })), { value: 'unknown', label: '无法判断' }]) {
      const input = h('input', { type: 'radio', name: key, value: option.value, checked: response.value === option.value, on: { change: () => { response.value = option.value; row.classList.remove('has-error'); reasonWrap.hidden = option.value !== 0 && option.value !== 'unknown'; reasonLabel.textContent = option.value === 'unknown' ? '无法判断的原因' : '0分原因'; dirty(); } } });
      options.append(h('label', { class: 'radio-option' }, input, h('span', {}, option.label)));
    }
    row.append(h('div', { class: 'rating-label' }, `${dimension.id} ${dimension.label}`), options, reasonWrap);
    return row;
  }
  async function submitTaxonomy() {
    if (state.busy) return; clearErrors();
    for (let i = 0; i <= taxonomyDomains().length; i++) {
      const missing = taxonomyMissing(i);
      if (missing.length) { state.taxonomyStep = i; render(); validate(missing); return; }
    }
    const answers = beginFinalization(state.taxonomy);
    render();
    try {
      const session = await api('/api/classification/submit', { method: 'POST', body: { answers } });
      requireFinalAcknowledgement(session);
      assignSession(session);
      updateSaveStatus(''); render(); root.scrollIntoView({ behavior: 'smooth' });
    } catch (error) { state.busy = false; state.finalizing = false; updateSaveStatus(state.backupAvailable === false ? '提交未完成，当前答案仍在本页，请保持页面打开后重试。' : '提交未完成，请重试', true); render(); showError(error); }
    finally { state.busy = false; state.finalizing = false; }
  }
  function renderAdminLogin() {
    root.replaceChildren(); fieldMap = new Map();
    const wrap = h('section', { class: 'admin-login' }, pageHeader('研究管理', '数据管理', '请输入管理员访问凭证。'));
    const form = h('form', { class: 'section-surface' });
    const token = textField('管理员凭证', 'adminToken', '', { type: 'password', required: true, maxLength: 512, autocomplete: 'current-password' });
    const btn = h('button', { type: 'submit', class: 'button' }, '登录');
    form.append(errorBox(), token.wrap, btn);
    form.addEventListener('submit', async event => {
      event.preventDefault(); if (state.busy) return;
      state.busy = true; btn.disabled = true; clearErrors();
      try { await api('/api/admin/login', { method: 'POST', body: { token: token.input.value } }); token.input.value = ''; await loadAdmin(); }
      catch (error) { showError(error); } finally { state.busy = false; btn.disabled = false; }
    });
    wrap.append(form); root.append(wrap);
  }
  async function loadAdmin() {
    try { state.admin = await api('/api/admin/status'); renderAdmin(); }
    catch (error) { if (error.status === 401 || error.status === 403) renderAdminLogin(); else { renderAdminLogin(); showError(error); } }
  }
  function renderAdmin() {
    root.replaceChildren(); fieldMap = new Map();
    const data = state.admin;
    root.append(h('div', { class: 'admin-head' }, pageHeader('研究管理', '回收与题目状态', '', null), h('div', { class: 'actions' }, button('刷新', loadAdmin, 'secondary small'), button('退出', async () => { try { await api('/api/admin/logout', { method: 'POST', body: {} }); renderAdminLogin(); } catch (error) { showError(error); } }, 'tertiary small'))), errorBox());
    root.append(h('p', { class: 'section-intro' }, `当前第${data.counts.currentRound || 1}轮 · 本轮已完成 ${data.counts.completed || 0} / ${data.counts.total || 0} 份`));
    const labels = [['doctorParticipants', '医生画像人数'], ['classificationParticipants', '分类画像人数'], ['available', '待分配'], ['inProgress', '填写中'], ['totalSubmitted', '医生累计答卷'], ['classificationSubmitted', '分类答卷']];
    root.append(h('div', { class: 'admin-counts' }, labels.map(([key, label]) => h('div', { class: 'admin-count' }, h('strong', {}, data.counts[key] ?? 0), h('span', {}, label)))));
    root.append(renderSyncStatus(data.sync));
    root.append(h('h2', { class: 'section-title' }, '导出数据'), h('div', { class: 'export-links' }, [['doctor', '医生问卷 CSV'], ['classification', '分类问卷 CSV'], ['profiles&survey=doctor', '医生问卷画像 CSV'], ['profiles&survey=classification', '分类问卷画像 CSV'], ['assignments', '取号记录 CSV'], ['summary', '病例评分汇总 CSV']].map(([kind, label]) => exportControl(kind, label))));
    const status = value => ({ available: '待分配', in_progress: '填写中', submitted: '已完成', expired: '已释放' })[value] || value;
    root.append(h('h2', { class: 'section-title' }, '病例分配状态'), adminTable(['问卷', '病例编号', '本轮状态', '累计答卷', 'Start', 'End', '占用至', '提交时间'], (data.cases || []).map(item => [item.id, item.caseId, h('span', { class: `status-pill ${item.status}` }, status(item.status)), item.completedCount ?? 0, item.start, item.end, fmtDate(item.expiresAt), fmtDate(item.submittedAt)])));
    root.append(h('h2', { class: 'section-title' }, '最近参与记录'), adminTable(['问卷类型', '参与者编号', '英文姓名 / 称呼', '培养阶段', '主攻方向', '病例', '状态', '登记时间'], (data.recent || []).map(item => [item.survey === 'classification' ? '分类问卷' : '医生问卷', item.participantId, item.englishName, item.grade, item.specialty, item.doctorCaseId || '—', item.survey === 'classification' ? (item.classificationSubmitted ? '已完成' : '未提交') : status(item.doctorStatus || '—'), fmtDate(item.createdAt)])));
  }
  function renderSyncStatus(value) {
    const sync = value || {};
    const pending = Number(sync.pending) || 0;
    const syncStatus = !sync.configured ? '未配置' : !sync.enabled ? '未启用' : pending > 0 ? `待同步 ${pending} 条更新` : sync.error ? '同步异常' : sync.lastSuccessAt ? '已同步' : '等待首次同步';
    const section = h('section', { class: 'section-surface sync-section' }, h('h2', { class: 'section-title' }, 'Google表格同步'), h('p', { class: 'sync-status', role: 'status' }, syncStatus), h('div', { class: 'meta-line' }, h('span', {}, `待同步更新：${pending}`), h('span', {}, `最近同步：${fmtDate(sync.lastSuccessAt)}`)));
    if (sync.error) section.append(h('p', { class: 'notice error sync-error' }, `错误摘要：${String(sync.error).slice(0, 300)}`));
    const actions = h('div', { class: 'actions' });
    let sheetUrl;
    try { const url = new URL(sync.spreadsheetUrl); if (url.protocol === 'https:') sheetUrl = url.href; } catch { /* no configured online table */ }
    if (sheetUrl) actions.append(h('a', { class: 'button secondary small', href: sheetUrl, target: '_blank', rel: 'noopener noreferrer' }, '打开在线表格'));
    const retry = button(state.syncBusy ? '正在同步…' : '重试同步', async () => {
      if (state.syncBusy || !sync.configured) return;
      state.syncBusy = true; retry.disabled = true; retry.textContent = '正在同步…';
      try {
        state.admin = await api('/api/admin/sync', { method: 'POST', body: {} });
        state.syncBusy = false; renderAdmin();
      } catch (error) {
        state.syncBusy = false; retry.disabled = !sync.configured; retry.textContent = '重试同步'; showError(error);
      }
    }, 'secondary small', { disabled: !sync.configured || state.syncBusy });
    actions.append(retry); section.append(actions);
    return section;
  }
  function exportControl(kind, label) {
    const path = `/api/admin/export.csv?kind=${kind}`;
    if (!appsScript) return h('a', { class: 'button secondary small', href: path, download: '' }, label);
    const control = button(label, async () => {
      control.disabled = true; control.textContent = '正在导出…';
      try {
        const result = await api(path);
        if (typeof result.csv !== 'string') throw { message: '导出内容格式异常，请重试。' };
        const csv = result.csv.startsWith('\uFEFF') ? result.csv : '\uFEFF' + result.csv;
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const anchor = h('a', { href: url, download: result.filename || `${kind.split('&')[0]}.csv`, hidden: true });
        document.body.append(anchor); anchor.click(); anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (error) { showError(error); }
      finally { control.disabled = false; control.textContent = label; }
    }, 'secondary small');
    return control;
  }
  function adminTable(headers, rows) {
    return h('div', { class: 'table-wrap' }, rows.length ? h('table', {}, h('thead', {}, h('tr', {}, headers.map(text => h('th', { scope: 'col' }, text)))), h('tbody', {}, rows.map(row => h('tr', {}, row.map(value => h('td', {}, value ?? '—')))))) : h('p', { class: 'empty-state' }, '暂无记录'));
  }
  function render() {
    root.classList.toggle('evaluation-page', route === '/doctor' && state.doctorStep === 2 && state.session?.assignment?.status === 'in_progress' && !state.expired);
    root.replaceChildren(); fieldMap = new Map(); saveNode = undefined; globalError = undefined;
    if (route === '/') { renderHome(); return; }
    if (!['/doctor', '/classification'].includes(route)) { root.append(pageHeader('', '页面不存在', '请选择问卷入口。'), link('返回首页', '/')); return; }
    document.title = `${route === '/doctor' ? '病历与模型回答评价' : '分类体系合理性评价'} · DermTrust`;
    if (!state.session?.profile) { renderProfile(); return; }
    if (route === '/doctor') {
      if (state.session.assignment?.status === 'submitted') renderCompletion('doctor');
      else if (state.expired || state.session.assignment?.status === 'expired') renderExpired();
      else if (!state.session.assignment) renderClaim();
      else renderDoctor();
    } else if (state.session.taxonomy?.submitted) renderCompletion('classification');
    else renderTaxonomy();
    if (state.finalizing) root.querySelectorAll('input,select,textarea').forEach(control => control.disabled = true);
  }
  async function init() {
    if (adminDisabled && routeQuery.get('admin') === '1') { render(); return; }
    if (appsScript && !config.apiUrl?.trim()) {
      root.replaceChildren(pageHeader('', '问卷服务尚未连接', '请联系研究组织者完成服务配置后再填写。'), errorBox());
      return;
    }
    if (route === '/admin') { document.title = '研究数据管理 · DermTrust'; await loadAdmin(); return; }
    if (route === '/' || !['/doctor', '/classification'].includes(route)) { render(); return; }
    try {
      if (route === '/doctor') assignSession(await api('/api/doctor/session'));
      else {
        const [meta, session] = await Promise.all([api('/api/meta'), api('/api/classification/session')]);
        state.meta = meta; assignSession(session);
      }
      reconcilePendingFinal(true);
      render();
    } catch (error) {
      root.replaceChildren(pageHeader('', '暂时无法载入问卷', '请检查网络连接后重试。'), errorBox(), button('重新载入', () => location.reload())); showError(error);
    }
  }
  setInterval(async () => {
    if (route !== '/doctor' || state.busy || state.finalizing || state.expired || document.hidden || state.session?.assignment?.status !== 'in_progress') return;
    const epoch = state.draftEpoch;
    const assignmentId = state.session.assignment.id;
    try {
      const session = await api('/api/doctor/heartbeat', { method: 'POST', body: { assignmentId } });
      if (epoch !== state.draftEpoch || state.finalizing || state.session?.assignment?.id !== assignmentId || state.session.assignment.status !== 'in_progress') return;
      if (session.assignment?.expiresAt) state.session.assignment.expiresAt = session.assignment.expiresAt;
    } catch (error) { if (epoch === state.draftEpoch && !state.finalizing && state.session?.assignment?.status === 'in_progress' && error.code === 'LEASE_EXPIRED') showError(error); }
  }, 40000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && route === '/doctor' && state.session?.assignment?.status === 'in_progress' && new Date(state.session.assignment.expiresAt).getTime() <= Date.now()) { state.expired = true; render(); } });
  init();
})();
