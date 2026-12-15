(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const HISTORY_KEY = 'wumetax_domain_lookup_history_v1';

  const form = $('#lookupForm');
  const input = $('#domainInput');
  const clearInput = $('#clearInput');
  const lookupButton = $('#lookupButton');
  const messageSection = $('#messageSection');
  const resultSection = $('#resultSection');
  const registeredContent = $('#registeredContent');
  const historyList = $('#historyList');
  const historyEmpty = $('#historyEmpty');

  let currentResult = null;
  let toastTimer = null;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  function normalizeInput(value) {
    let text = String(value || '').trim();
    if (!text) return '';
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      text = url.hostname;
    } catch {
      text = text.replace(/^https?:\/\//i, '').split('/')[0];
    }
    return text.replace(/^www\./i, '').replace(/\.$/, '').toLowerCase();
  }

  function formatDate(value, timeZone) {
    if (!value) return '未提供';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat('zh-TW', {
      year: 'numeric', month: '2-digit', day: '2-digit', timeZone
    }).format(date);
  }

  function relativeDays(value, mode = 'future') {
    if (!value) return 'Registry 未提供日期';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const today = new Date();
    const days = Math.round((date.getTime() - today.getTime()) / 86400000);

    if (mode === 'age') {
      const years = Math.max(0, Math.floor((today.getTime() - date.getTime()) / 31557600000));
      return years > 0 ? `約 ${years} 年前建立` : '建立未滿 1 年';
    }
    if (days > 0) return `約 ${days.toLocaleString('zh-TW')} 天後到期`;
    if (days === 0) return '今天到期';
    return `已超過 ${Math.abs(days).toLocaleString('zh-TW')} 天`;
  }

  function escapeForCopy(value) {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  }

  async function copyText(text, label = '已複製') {
    const value = String(text || '');
    try {
      await navigator.clipboard.writeText(value);
      showToast(label);
    } catch {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      showToast(label);
    }
  }

  function showToast(message) {
    let toast = $('.toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 1900);
  }

  function showMessage(message, type = 'notice') {
    messageSection.hidden = false;
    messageSection.innerHTML = '';
    const box = document.createElement('div');
    box.className = `message-box${type === 'error' ? ' error' : ''}`;
    box.textContent = message;
    messageSection.appendChild(box);
    if (!reducedMotion.matches) messageSection.animate?.([
      { opacity: 0, transform: 'translateY(-6px)' },
      { opacity: 1, transform: 'translateY(0)' }
    ], { duration: 260, easing: 'ease-out' });
  }

  function hideMessage() {
    messageSection.hidden = true;
    messageSection.innerHTML = '';
  }

  function setLoading(loading) {
    lookupButton.disabled = loading;
    $('#refreshResult').disabled = loading;
    form.setAttribute('aria-busy', String(loading));
    lookupButton.setAttribute('aria-label', loading ? '正在查詢網域' : '查詢網域');
    lookupButton.classList.toggle('is-loading', loading);
    input.disabled = loading;
  }

  function setText(selector, value) {
    const node = $(selector);
    if (node) node.textContent = value ?? '—';
  }

  function getResultUrl(domain = currentResult?.domain) {
    const url = new URL(window.location.href);
    url.search = '';
    if (domain) url.searchParams.set('domain', domain);
    return url.toString();
  }

  function renderNameservers(items = [], selector = '#nameserverList') {
    const box = $(selector);
    box.innerHTML = '';
    if (!items.length) {
      const row = document.createElement('div');
      row.className = 'list-item';
      row.textContent = '未提供 Nameserver';
      box.appendChild(row);
      return;
    }
    items.forEach((ns, index) => {
      const row = document.createElement('div');
      row.className = 'list-item';
      const code = document.createElement('code');
      code.textContent = ns;
      const tag = document.createElement('span');
      tag.textContent = `NS ${String(index + 1).padStart(2, '0')}`;
      row.append(code, tag);
      box.appendChild(row);
    });
  }

  function renderStatuses(items = []) {
    const box = $('#statusList');
    box.innerHTML = '';
    if (!items.length) {
      const pill = document.createElement('span');
      pill.className = 'status-pill';
      pill.textContent = 'Registry 未提供狀態';
      box.appendChild(pill);
      return;
    }
    items.forEach((status) => {
      const pill = document.createElement('span');
      pill.className = 'status-pill';
      pill.textContent = status.label || status.raw || status;
      if (status.raw && status.label && status.raw !== status.label) pill.title = status.raw;
      box.appendChild(pill);
    });
  }

  function renderDns(groups = {}) {
    const box = $('#dnsRecords');
    box.innerHTML = '';
    ['A', 'AAAA', 'MX', 'NS'].forEach((type) => {
      const group = document.createElement('div');
      group.className = 'dns-group';
      const typeEl = document.createElement('span');
      typeEl.className = 'dns-type';
      typeEl.textContent = type;
      const values = document.createElement('div');
      values.className = 'dns-values';
      const records = Array.isArray(groups[type]) ? groups[type] : [];
      if (!records.length) {
        const empty = document.createElement('div');
        empty.className = 'dns-empty';
        empty.textContent = '查無記錄';
        values.appendChild(empty);
      } else {
        records.slice(0, 8).forEach((record) => {
          const value = document.createElement('div');
          value.className = 'dns-value';
          value.textContent = record;
          values.appendChild(value);
        });
      }
      group.append(typeEl, values);
      box.appendChild(group);
    });
  }

  function renderPropagation(items = []) {
    const box = $('#propagationGrid');
    if (!box) return;
    box.innerHTML = '';

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'propagation-empty';
      empty.textContent = '目前沒有區域 DNS 解析資料。';
      box.appendChild(empty);
      return;
    }

    items.forEach((item) => {
      const card = document.createElement('article');
      card.className = `propagation-region ${item.status || 'error'}`;

      const head = document.createElement('div');
      head.className = 'propagation-region-head';

      const location = document.createElement('div');
      location.className = 'propagation-location';
      const flag = document.createElement('span');
      flag.className = 'propagation-flag';
      flag.textContent = item.flag || '🌐';
      const name = document.createElement('strong');
      name.textContent = item.name || item.code || '區域';
      location.append(flag, name);

      const badge = document.createElement('span');
      badge.className = 'propagation-badge';
      badge.textContent = item.status === 'resolved' ? '已解析' : item.status === 'empty' ? '查無記錄' : '查詢失敗';
      head.append(location, badge);

      const records = document.createElement('div');
      records.className = 'propagation-records';

      const addressValues = [...(item.a || []), ...(item.cname || [])];
      const addressRow = document.createElement('div');
      addressRow.className = 'propagation-row';
      const addressLabel = document.createElement('span');
      addressLabel.textContent = 'A / CNAME';
      const addressText = document.createElement('code');
      addressText.textContent = addressValues.length ? addressValues.slice(0, 2).join(' · ') : '—';
      addressRow.append(addressLabel, addressText);

      const nsRow = document.createElement('div');
      nsRow.className = 'propagation-row';
      const nsLabel = document.createElement('span');
      nsLabel.textContent = 'NS';
      const nsText = document.createElement('code');
      nsText.textContent = (item.ns || []).length ? item.ns.slice(0, 2).join(' · ') : '—';
      nsRow.append(nsLabel, nsText);

      records.append(addressRow, nsRow);
      if (Number.isFinite(item.ttl)) {
        const ttl = document.createElement('small');
        ttl.className = 'propagation-ttl';
        ttl.textContent = `TTL 約 ${item.ttl} 秒`;
        records.appendChild(ttl);
      }

      card.append(head, records);
      box.appendChild(card);
    });
  }

  function renderResult(data) {
    currentResult = data;
    hideMessage();
    resultSection.hidden = false;
    resultSection.classList.remove('is-visible');

    const domain = data.domain || '—';
    setText('#resultDomain', domain);
    setText('#sourceBadge', data.source === 'rdap' ? 'RDAP' : (data.source || 'LOOKUP').toUpperCase());

    const panel = $('#statusPanel');
    panel.classList.remove('available', 'unknown');

    const isWhois = data.source === 'whois';
    const hasRegistration = data.registered === true;
    const hasDns = Boolean(data.dns);
    registeredContent.hidden = !hasRegistration && !hasDns;
    $('#registrationDetails').hidden = !hasRegistration;
    $('#registrationStatuses').hidden = !hasRegistration;
    $('#dnsDetails').hidden = !hasDns;
    $('#twnicWhois').hidden = !domain.endsWith('.tw') || (data.registered !== null && !data.rdapCached);
    $('.registry-ns').hidden = !data.rdapNameservers?.length;

    if (hasRegistration) {
      setText('#statusBadge', '已註冊');
      setText('#statusTitle', '此網域已有註冊紀錄');
      setText('#statusDescription', '以下資訊由 Registry / Registrar 的 RDAP 資料與公開 DNS 記錄整理。');
      if (isWhois) {
        setText('#statusDescription', 'RDAP 暫時無法取得資料，註冊資訊由 TWNIC 官方 WHOIS 提供。');
      } else if (data.rdapCached) {
        const cachedAt = new Date(data.rdapCheckedAt).toLocaleString('zh-TW', { hour12: false });
        setText('#statusDescription', `註冊局暫時限制查詢。註冊資料沿用 ${cachedAt} 的結果，DNS 已重新查詢。`);
      }
    } else if (data.registered === false) {
      panel.classList.add('available');
      setText('#statusBadge', '查無註冊');
      setText('#statusTitle', '目前查無此網域的註冊紀錄');
      setText('#statusDescription', '此結果通常代表網域可能尚未註冊；是否能實際購買仍需以網域註冊商的即時結果為準。');
    } else {
      panel.classList.add('unknown');
      setText('#statusBadge', '無法確認');
      setText('#statusTitle', '目前無法確認註冊狀態');
      setText('#statusDescription', data.message || 'Registry 暫時無法回應，請稍後再試。');
    }

    setText('#registrar', data.registrar?.name || '未提供');
    setText('#registrarId', data.registrar?.ianaId ? `IANA ID ${data.registrar.ianaId}` : '未提供 IANA Registrar ID');
    setText('#registeredAt', formatDate(data.dates?.registration, isWhois ? 'Asia/Taipei' : undefined));
    setText('#domainAge', relativeDays(data.dates?.registration, 'age'));
    setText('#expiresAt', formatDate(data.dates?.expiration, isWhois ? 'Asia/Taipei' : undefined));
    setText('#expiryHint', relativeDays(data.dates?.expiration));
    setText('#updatedAt', formatDate(data.dates?.updated));
    setText('#dnssec', data.dnssec === true ? '已簽署' : data.dnssec === false ? '未簽署 / 未提供' : '未提供');
    setText('#cloudflareDns', data.cloudflareDns ? '是' : '否 / 無法判斷');
    setText('#registrySourceLabel', isWhois ? 'WHOIS 來源' : 'RDAP 來源');
    setText('#rdapHost', data.whoisHost || data.rdapHost || '未提供');
    setText('#rawSummary', isWhois ? '查看 WHOIS 註冊資料' : '查看原始 RDAP 資料');

    renderNameservers(data.nameservers || []);
    renderNameservers(data.rdapNameservers || [], '#rdapNameserverList');
    setText('#nameserverSource', data.nameserverSource === 'dns' ? '本次 DNS NS 解析 · Cloudflare Resolver' : data.nameserverSource === 'rdap' || data.nameserverSource === 'whois' ? `${data.nameserverSource.toUpperCase()} 註冊資料（DNS 未取得 NS，使用備援）` : '本次 DNS 查詢未取得 NS 記錄');
    const checkedAt = data.checkedAt ? new Date(data.checkedAt).toLocaleString('zh-TW', { hour12: false }) : '未提供';
    setText('#nameserverFreshness', '查詢時間：' + checkedAt + (Number.isFinite(data.nameserverTtl) ? ' · DNS TTL：' + data.nameserverTtl + ' 秒。' : '。') + ' 每次重新向上游查詢；DNS 解析器仍可能保留 TTL 內的快取。');
    const difference = $('#nameserverDifference');
    difference.hidden = !data.nameserverMismatch;
    difference.textContent = 'DNS 與 RDAP 的名稱伺服器不同。上方顯示 DNS 本次回覆；註冊資料或 DNS 傳播可能尚未同步，可展開比對。';
    renderStatuses(data.statuses || []);
    renderDns(data.dns || {});
    renderPropagation(data.propagation || []);
    setText('#rawJson', JSON.stringify(data.raw || {}, null, 2));

    const url = new URL(window.location.href);
    url.search = '';
    url.searchParams.set('domain', domain);
    history.replaceState(null, '', url);
    saveHistory(domain);
    renderHistory();

    requestAnimationFrame(() => {
      resultSection.classList.add('is-visible');
      setTimeout(() => resultSection.scrollIntoView({ behavior: reducedMotion.matches ? 'instant' : 'smooth', block: 'start' }), 80);
    });
  }

  async function lookup(domainValue) {
    if (lookupButton.disabled) return;
    const domain = normalizeInput(domainValue);
    input.value = domain;
    clearInput.hidden = !domain;

    if (!domain || !domain.includes('.')) {
      resultSection.hidden = true;
      showMessage('請輸入完整網域，例如 wumetax.com。', 'error');
      return;
    }

    setLoading(true);
    hideMessage();
    try {
      const response = await fetch(`/api/domain?domain=${encodeURIComponent(domain)}&fresh=1`, {
        cache: 'no-store',
        headers: { Accept: 'application/json' }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || `查詢失敗（HTTP ${response.status}）`);
      }
      renderResult(data);
    } catch (error) {
      resultSection.hidden = true;
      showMessage(error?.message || '查詢失敗，請稍後再試。', 'error');
    } finally {
      setLoading(false);
      if (window.innerWidth > 720) input.focus({ preventScroll: true });
    }
  }

  function getHistory() {
    try {
      const items = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(items) ? items.filter((item) => typeof item === 'string').slice(0, 8) : [];
    }
    catch { return []; }
  }

  function saveHistory(domain) {
    if (!domain) return;
    const next = [domain, ...getHistory().filter((item) => item !== domain)].slice(0, 8);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* Lookup still works when storage is unavailable. */ }
  }

  function renderHistory() {
    const items = getHistory();
    historyList.innerHTML = '';
    historyEmpty.hidden = items.length > 0;
    items.forEach((domain) => {
      const button = document.createElement('button');
      button.className = 'history-item';
      button.type = 'button';
      button.textContent = domain;
      button.addEventListener('click', () => lookup(domain));
      historyList.appendChild(button);
    });
  }
  async function copyResultUrl() {
    if (!currentResult?.domain) return;
    await copyText(getResultUrl(), '查詢網址已複製');
  }

  function setupReveal() {
    const targets = $$('.reveal:not(.is-visible)');
    if (!('IntersectionObserver' in window)) {
      targets.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    targets.forEach((el) => observer.observe(el));
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    lookup(input.value);
  });

  input.addEventListener('input', () => { clearInput.hidden = input.value.trim().length === 0; });
  clearInput.addEventListener('click', () => {
    input.value = '';
    clearInput.hidden = true;
    input.focus();
  });

  $$('#lookupForm, body').forEach(() => {});
  $$('[data-domain]').forEach((button) => button.addEventListener('click', () => lookup(button.dataset.domain)));

  $('#copyDomain').addEventListener('click', () => currentResult?.domain && copyText(currentResult.domain, '網域已複製'));
  $('#copyNs').addEventListener('click', () => {
    const list = currentResult?.nameservers || [];
    if (list.length) copyText(list.join('\n'), 'Nameserver 已複製');
    else showToast('目前沒有 Nameserver 可複製');
  });
  $('#copyRaw').addEventListener('click', () => currentResult && copyText(escapeForCopy(currentResult.raw || currentResult), 'JSON 已複製'));
  $('#shareResult').addEventListener('click', copyResultUrl);
  $('#refreshResult').addEventListener('click', () => currentResult?.domain && lookup(currentResult.domain));

  const header = $('.site-header');
  const updateHeader = () => header.classList.toggle('is-scrolled', window.scrollY > 24);
  window.addEventListener('scroll', updateHeader, { passive: true });
  updateHeader();

  $('#clearHistory').addEventListener('click', () => {
    try { localStorage.removeItem(HISTORY_KEY); } catch { showToast('瀏覽器無法存取查詢紀錄'); return; }
    renderHistory();
    showToast('查詢紀錄已清除');
  });

  renderHistory();
  setupReveal();

  const preset = new URLSearchParams(window.location.search).get('domain');
  if (preset) {
    input.value = preset;
    clearInput.hidden = false;
    lookup(preset);
  }
})();
