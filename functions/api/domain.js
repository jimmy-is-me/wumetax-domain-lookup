import { connect } from 'cloudflare:sockets';

const IANA_BOOTSTRAP = 'https://data.iana.org/rdap/dns.json';
const DNS_ENDPOINT = 'https://cloudflare-dns.com/dns-query';
const GOOGLE_DNS_JSON = 'https://dns.google/resolve';

const PROPAGATION_REGIONS = [
  { code: 'TW', name: '台灣', flag: '🇹🇼', subnet: '168.95.1.0/24' },
  { code: 'US', name: '美國', flag: '🇺🇸', subnet: '4.2.2.0/24' },
  { code: 'JP', name: '日本', flag: '🇯🇵', subnet: '210.130.1.0/24' },
  { code: 'SG', name: '新加坡', flag: '🇸🇬', subnet: '165.21.83.0/24' }
];

const STATUS_LABELS = {
  addPeriod: '新增寬限期',
  autoRenewPeriod: '自動續約寬限期',
  clientDeleteProhibited: '禁止由用戶端刪除',
  clientHold: '用戶端暫停解析',
  clientRenewProhibited: '禁止由用戶端續約',
  clientTransferProhibited: '禁止由用戶端移轉',
  clientUpdateProhibited: '禁止由用戶端更新',
  inactive: '未啟用',
  ok: '正常',
  pendingCreate: '等待建立',
  pendingDelete: '等待刪除',
  pendingRenew: '等待續約',
  pendingRestore: '等待復原',
  pendingTransfer: '等待移轉',
  pendingUpdate: '等待更新',
  redemptionPeriod: '贖回期',
  renewPeriod: '續約寬限期',
  serverDeleteProhibited: 'Registry 禁止刪除',
  serverHold: 'Registry 暫停解析',
  serverRenewProhibited: 'Registry 禁止續約',
  serverTransferProhibited: 'Registry 禁止移轉',
  serverUpdateProhibited: 'Registry 禁止更新',
  transferPeriod: '移轉寬限期'
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
      'x-content-type-options': 'nosniff',
      ...extraHeaders
    }
  });
}

function normalizeDomain(input) {
  let value = (input || '').trim();
  if (!value) return '';
  try {
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    const url = new URL(value);
    value = url.hostname;
  } catch {
    value = value.replace(/^https?:\/\//i, '').split('/')[0];
  }
  return value.replace(/^www\./i, '').replace(/\.$/, '').toLowerCase();
}

function validDomain(domain) {
  if (!domain || domain.length > 253 || !domain.includes('.')) return false;
  if (/\s/.test(domain)) return false;
  const ascii = /^[a-z0-9.-]+$/i.test(domain);
  if (!ascii) return false;
  const labels = domain.split('.');
  return labels.every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

async function cachedFetchJson(url, ttl = 86400, headers = {}) {
  const cache = caches.default;
  const key = new Request(url, { method: 'GET' });
  let response = await cache.match(key);
  if (!response) {
    response = await fetch(url, { headers, redirect: 'follow' });
    if (!response.ok) throw new Error(`Upstream ${response.status}`);
    const cloned = new Response(response.body, response);
    cloned.headers.set('Cache-Control', `public, max-age=${ttl}`);
    await cache.put(key, cloned.clone());
    response = cloned;
  }
  return response.json();
}

async function getRdapBase(domain) {
  const tld = domain.split('.').pop();
  const bootstrap = await cachedFetchJson(IANA_BOOTSTRAP, 86400, { 'accept': 'application/json' });
  const service = (bootstrap.services || []).find(([tlds]) => Array.isArray(tlds) && tlds.map((v) => v.toLowerCase()).includes(tld));
  if (!service || !service[1]?.length) return null;
  return service[1][0];
}

function rdapUrl(base, domain) {
  const cleanBase = base.endsWith('/') ? base : `${base}/`;
  return new URL(`domain/${encodeURIComponent(domain)}`, cleanBase).toString();
}

function findEvent(events, actions) {
  const wanted = actions.map((v) => v.toLowerCase());
  const event = (events || []).find((item) => wanted.includes(String(item.eventAction || '').toLowerCase()));
  return event?.eventDate || null;
}

function vcardValue(entity, names) {
  const fields = entity?.vcardArray?.[1];
  if (!Array.isArray(fields)) return null;
  for (const name of names) {
    const found = fields.find((field) => Array.isArray(field) && String(field[0]).toLowerCase() === name.toLowerCase());
    if (found && found.length >= 4) {
      const value = found[3];
      if (Array.isArray(value)) return value.filter(Boolean).join(' ');
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

function extractRegistrar(raw) {
  const entity = (raw.entities || []).find((item) => Array.isArray(item.roles) && item.roles.includes('registrar'));
  if (!entity) return { name: null, ianaId: null };
  const publicId = (entity.publicIds || []).find((item) => /iana/i.test(item.type || ''));
  return {
    name: vcardValue(entity, ['fn', 'org']) || entity.handle || null,
    ianaId: publicId?.identifier || null
  };
}

function normalizeStatuses(statuses = []) {
  return statuses.map((status) => ({
    raw: status,
    label: STATUS_LABELS[status] || status
  }));
}

function formatDnsAnswer(type, answer) {
  const data = String(answer?.data || '').replace(/\.$/, '');
  if (type === 'MX') {
    const match = data.match(/^(\d+)\s+(.+)$/);
    if (match) return `${match[1]} ${match[2].replace(/\.$/, '')}`;
  }
  return data;
}

const DNS_TYPES = { A: 1, AAAA: 28, MX: 15, NS: 2 };

async function dnsQuery(domain, type) {
  try {
    const url = new URL(DNS_ENDPOINT);
    url.searchParams.set('name', domain);
    url.searchParams.set('type', type);
    const response = await fetch(url.toString(), {
      headers: { accept: 'application/dns-json', 'cache-control': 'no-cache' },
      cache: 'no-store'
    });
    if (!response.ok) return { records: [], ttl: null, ok: false };
    const data = await response.json();
    const answers = (data.Answer || []).filter((answer) => Number(answer.type) === DNS_TYPES[type]);
    const ttls = answers.map((answer) => Number(answer.TTL)).filter((ttl) => Number.isFinite(ttl) && ttl >= 0);
    return {
      records: [...new Set(answers.map((answer) => formatDnsAnswer(type, answer)).filter(Boolean))],
      ttl: ttls.length ? Math.min(...ttls) : null,
      ok: Number(data.Status) === 0
    };
  } catch {
    return { records: [], ttl: null, ok: false };
  }
}

async function getDns(domain) {
  const types = Object.keys(DNS_TYPES);
  const results = await Promise.all(types.map((type) => dnsQuery(domain, type)));
  return {
    records: Object.fromEntries(types.map((type, index) => [type, results[index].records])),
    ns: results[types.indexOf('NS')]
  };
}

async function googleRegionalDns(domain, type, subnet) {
  try {
    const url = new URL(GOOGLE_DNS_JSON);
    url.searchParams.set('name', domain);
    url.searchParams.set('type', type);
    url.searchParams.set('edns_client_subnet', subnet);

    const response = await fetch(url.toString(), {
      headers: { 'accept': 'application/dns-json, application/json' },
      cache: 'no-store'
    });
    if (!response.ok) return { ok: false, status: null, answers: [], ttl: null };

    const data = await response.json();
    const answers = (data.Answer || []).map((answer) => ({
      type: Number(answer.type),
      ttl: Number.isFinite(Number(answer.TTL)) && Number(answer.TTL) >= 0 ? Number(answer.TTL) : null,
      data: String(answer.data || '').replace(/\.$/, '')
    }));

    const ttls = answers.map((item) => item.ttl).filter((ttl) => Number.isFinite(ttl) && ttl >= 0);
    return {
      ok: Number(data.Status) === 0,
      status: Number(data.Status),
      answers,
      ttl: ttls.length ? Math.min(...ttls) : null
    };
  } catch {
    return { ok: false, status: null, answers: [], ttl: null };
  }
}

async function getPropagation(domain) {
  return Promise.all(PROPAGATION_REGIONS.map(async (region) => {
    const [aResult, nsResult] = await Promise.all([
      googleRegionalDns(domain, 'A', region.subnet),
      googleRegionalDns(domain, 'NS', region.subnet)
    ]);

    const a = aResult.answers.filter((item) => item.type === 1).map((item) => item.data);
    const cname = aResult.answers.filter((item) => item.type === 5).map((item) => item.data);
    const ns = nsResult.answers.filter((item) => item.type === 2).map((item) => item.data);
    const hasRecords = a.length || cname.length || ns.length;
    const querySucceeded = aResult.ok || nsResult.ok;

    return {
      code: region.code,
      name: region.name,
      flag: region.flag,
      status: hasRecords ? 'resolved' : (querySucceeded ? 'empty' : 'error'),
      a,
      cname,
      ns,
      ttl: aResult.ttl ?? nsResult.ttl ?? null
    };
  }));
}

function cloudflareDns(nameservers = []) {
  return nameservers.some((ns) => /\.ns\.cloudflare\.com$/i.test(ns));
}

const RDAP_BACKUP_TTL = 900;

async function queryRdap(domain, base, context) {
  const url = rdapUrl(base, domain);
  const cache = caches.default;
  const cacheUrl = new URL('/api/domain/rdap-backup', context.request.url);
  cacheUrl.searchParams.set('source', url);
  const key = new Request(cacheUrl);
  const response = await fetch(url, {
    headers: {
      'accept': 'application/rdap+json, application/json;q=0.9',
      'cache-control': 'no-cache',
      'user-agent': 'WUMETAX-Domain-Lookup/1.0 (+https://wumetax.com/)'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(4500),
    cache: 'no-store'
  });
  if (response.status === 404) {
    context.waitUntil(cache.delete(key).catch(() => {}));
    return { found: false, url, status: 404, raw: { status: 404 } };
  }
  const text = await response.text();
  let raw = null;
  try { raw = text ? JSON.parse(text) : null; } catch {}
  const retryAfter = response.headers.get('Retry-After');
  if (response.status === 429) {
    const backup = await cache.match(key).then((entry) => entry?.json()).catch(() => null);
    if (backup) return { found: true, url, status: 429, retryAfter, ...backup };
  }
  if (!response.ok || !raw || typeof raw.ldhName !== 'string' || raw.ldhName.toLowerCase() !== domain) {
    return { found: null, raw, url, status: response.status, retryAfter };
  }
  const snapshot = { raw, rdapCheckedAt: new Date().toISOString() };
  context.waitUntil(cache.put(key, new Response(JSON.stringify(snapshot), {
    headers: { 'Cache-Control': `public, max-age=${RDAP_BACKUP_TTL}`, 'Content-Type': 'application/json' }
  })).catch(() => {}));
  return { found: true, url, status: response.status, ...snapshot };
}

async function lookupRdap(domain, context) {
  try {
    const base = await getRdapBase(domain);
    if (!base) return { found: null, message: 'IANA 目前沒有提供此網域後綴的 RDAP 服務。' };
    return await queryRdap(domain, base, context);
  } catch {
    return { found: null, message: '暫時無法連線至註冊局 RDAP，請稍後再試。' };
  }
}

const TWNIC_WHOIS = 'whois.twnic.net.tw';

function parseWhoisDate(value) {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}:\d{2}))?(?:\s+\(UTC\+0?8(?::00)?\))?$/);
  if (!match) return null;
  const timestamp = Date.parse(match[1] + 'T' + (match[2] || '00:00:00') + '+08:00');
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function parseTwnicWhois(text, domain) {
  const field = (label) => text.match(new RegExp('^[ \\t]*' + label + '[ \\t]*([^\\r\\n]+)', 'im'))?.[1].trim();
  if (/^[ \t]*(?:%\s*)?(?:query rate limit|rate limit|quota exceeded|too many (?:requests|queries))/im.test(text)) return null;
  if (field('Domain Name:')?.toLowerCase() !== domain) return null;
  const registrar = field('Registration Service Provider:') || null;
  const registration = parseWhoisDate(field('Record created on'));
  const expiration = parseWhoisDate(field('Record expires on'));
  if (!registrar && !registration && !expiration) return null;

  const nameserverBlock = text.match(/^[ \t]*Domain servers in listed order:[ \t]*\r?\n((?:[ \t]+[a-z0-9.-]+[ \t]*\r?\n?)+)/im)?.[1] || '';
  const nameservers = [...new Set(nameserverBlock.trim().toLowerCase().split(/\s+/)
    .map((name) => name.replace(/\.$/, '')).filter(validDomain))];
  const statuses = [...text.matchAll(/^[ \t]*Domain Status:[ \t]*([^\s\r\n]+)/gim)].map((match) => match[1]);
  return { registrar, registration, expiration, nameservers, statuses };
}

async function readWhois(socket, domain) {
  const writer = socket.writable.getWriter();
  try {
    await writer.write(new TextEncoder().encode(domain + '\r\n'));
  } finally {
    writer.releaseLock();
  }

  const reader = socket.readable.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 32768) throw new Error('WHOIS response exceeded size limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function queryTwnicWhois(domain) {
  let socket;
  let timer;
  try {
    socket = connect({ hostname: TWNIC_WHOIS, port: 43 });
    socket.closed.catch(() => {});
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('WHOIS request timed out')), 3500);
    });
    const text = await Promise.race([readWhois(socket, domain), deadline]);
    return parseTwnicWhois(text, domain);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    socket?.close().catch(() => {});
  }
}

async function lookupRegistry(domain, context) {
  const rdap = await lookupRdap(domain, context);
  if (rdap.found !== null || !domain.endsWith('.tw')) return rdap;
  const whois = await queryTwnicWhois(domain);
  return whois ? { ...rdap, found: true, whois } : rdap;
}

export async function onRequestGet(context) {
  const requestUrl = new URL(context.request.url);
  const domain = normalizeDomain(requestUrl.searchParams.get('domain'));
  if (!validDomain(domain)) {
    return json({ registered: null, domain, message: '請輸入有效的完整網域，例如 wumetax.com。' }, 400);
  }

  const [result, dnsResult, propagation] = await Promise.all([
    lookupRegistry(domain, context),
    getDns(domain),
    getPropagation(domain)
  ]);
  const whois = result.whois;
  const raw = result.found === true && !whois ? result.raw : null;
  const rdapNameservers = (raw?.nameservers || [])
    .map((item) => item.ldhName || item.unicodeName)
    .filter(Boolean)
    .map((name) => name.replace(/\.$/, '').toLowerCase());
  const dns = dnsResult.records;
  const registryNameservers = whois?.nameservers ?? rdapNameservers;
  const nameservers = dns.NS.length ? dns.NS.map((ns) => ns.toLowerCase()) : registryNameservers;
  const nameserverSource = dns.NS.length ? 'dns' : registryNameservers.length ? (whois ? 'whois' : 'rdap') : null;
  const nameserverMismatch = dns.NS.length > 0 && rdapNameservers.length > 0 &&
    JSON.stringify([...new Set(nameservers)].sort()) !== JSON.stringify([...new Set(rdapNameservers)].sort());
  const rateLimited = result.status === 429;
  const message = result.message || (rateLimited
    ? '註冊局 RDAP 暫時限制查詢（HTTP 429），請稍後再試。'
    : `註冊局 RDAP 暫時無法提供有效的註冊資料（HTTP ${result.status}）。`);

  return json({
    checkedAt: new Date().toISOString(),
    nameserverSource,
    nameserverTtl: nameserverSource === 'dns' ? dnsResult.ns.ttl : null,
    nameserverDnsOk: dnsResult.ns.ok,
    nameserverMismatch,
    rdapNameservers,
    registered: result.found,
    domain,
    unicodeName: raw?.unicodeName || null,
    source: whois ? 'whois' : 'rdap',
    whoisHost: whois ? TWNIC_WHOIS : null,
    rdapHost: result.url ? new URL(result.url).hostname : null,
    rdapStatus: result.status ?? null,
    rdapCached: rateLimited && Boolean(raw),
    rdapCheckedAt: result.rdapCheckedAt ?? null,
    retryAfter: result.retryAfter ?? null,
    message: result.found === null ? message : undefined,
    registrar: raw ? extractRegistrar(raw) : { name: whois?.registrar ?? null, ianaId: null },
    dates: {
      registration: whois?.registration ?? findEvent(raw?.events, ['registration']),
      expiration: whois?.expiration ?? findEvent(raw?.events, ['expiration']),
      updated: findEvent(raw?.events, ['last changed', 'last update of rdap database'])
    },
    nameservers,
    statuses: normalizeStatuses(whois?.statuses ?? raw?.status ?? []),
    dnssec: typeof raw?.secureDNS?.delegationSigned === 'boolean' ? raw.secureDNS.delegationSigned : null,
    cloudflareDns: cloudflareDns(nameservers),
    dns,
    propagation,
    raw: whois || result.raw || (result.status ? { status: result.status } : null)
  });
}

export function onRequest(context) {
  if (context.request.method === 'GET') return onRequestGet(context);
  return json({ message: 'Method not allowed.' }, 405, { allow: 'GET' });
}
