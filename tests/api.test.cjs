const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync('functions/api/domain.js','utf8').replace(/^import .*\n/, '').replaceAll('export ', '');
function harness(mode='registered', whoisReply) {
 const socketCalls = [];
 const writesToWhois = [];
 const connect = (address) => {
  socketCalls.push(address);
  if (!whoisReply) throw new Error('WHOIS unavailable');
  const body = new TextEncoder().encode(whoisReply);
  return {
   closed: Promise.resolve(),
   close: async () => {},
   writable: new WritableStream({write: (value) => writesToWhois.push(new TextDecoder().decode(value))}),
   readable: new ReadableStream({start(controller) {
    controller.enqueue(body.subarray(0, 22));
    controller.enqueue(body.subarray(22));
    controller.close();
   }})
  };
 };
 let rdapStatus;
 const calls=[], stored=new Map(), writes=[];
 const json=(v,status=200)=>new Response(JSON.stringify(v),{status});
 const cache={match:async r=>stored.get(r.url)?.clone(),put:async(r,s)=>{writes.push(r.url);stored.set(r.url,s)},delete:async r=>stored.delete(r.url)};
 const context=vm.createContext({URL,Request,Response,AbortSignal,TextEncoder,TextDecoder,setTimeout,clearTimeout,connect,caches:{default:cache},fetch:async(url,options={})=>{
  calls.push({url:String(url),options});
  if(String(url).includes('iana.org')) return json({services:[[['com', 'tw'],['https://rdap.example/']]]});
  if (String(url).includes('rdap.example') && rdapStatus) {
    return new Response('{}', { status: rdapStatus, headers: { 'Retry-After': '60' } });
  }
  if(String(url).includes('rdap.example')) return mode==='missing'?json({},404):mode==='error'?json({},503):json({ldhName:'EXAMPLE.COM',nameservers:[{ldhName:'old.gandi.net.'}],secureDNS:{delegationSigned:true},events:[{eventAction:'registration',eventDate:'2000-01-01'}],entities:[{roles:['registrar'],vcardArray:['vcard',[['fn',{},'text','Test Registrar']]]}],status:['ok']});
  const type=new URL(url).searchParams.get('type');
  if(mode==='dns-failed' && String(url).includes('cloudflare-dns')) return json({},503);
  const types={A:1,AAAA:28,MX:15,NS:2};
  const records={A:'192.0.2.1',AAAA:'2001:db8::1',MX:'10 mail.example.com.',NS:'new.ns.cloudflare.com.'};
  return json({Status:0,Answer:mode==='dns-empty'?[]:[{type:5,data:'alias.example.com.',TTL:900},{type:types[type],data:records[type],TTL:mode==='zero-ttl'?0:300}]});
 }});
 vm.runInContext(source,context);
 return {calls,writes,context,socketCalls,writesToWhois,setRdapStatus(status) { rdapStatus = status; },async run(domain='example.com') {
  const response=await context.onRequest({request:new Request('https://local/api/domain?domain='+encodeURIComponent(domain)),waitUntil:()=>{}});
  return {response,data:await response.json()};
 }};
}
test('DNS NS replaces stale RDAP NS and identifies mismatch',async()=>{const h=harness();const {response,data}=await h.run('https://www.Example.com/path');assert.equal(response.status,200);assert.equal(data.domain,'example.com');assert.deepEqual(data.nameservers,['new.ns.cloudflare.com']);assert.deepEqual(data.rdapNameservers,['old.gandi.net']);assert.equal(data.nameserverSource,'dns');assert.equal(data.nameserverMismatch,true);assert.equal(data.nameserverTtl,300);assert.equal(data.cloudflareDns,true);assert.equal(data.registrar.name,'Test Registrar');assert.equal(data.dnssec,true);assert(Number.isFinite(Date.parse(data.checkedAt)));assert.deepEqual(data.propagation.map(r=>r.code),['TW','US','JP','SG']);assert.equal(h.calls.filter(c=>c.url.includes('edns_client_subnet')).length,8);assert.match(response.headers.get('cache-control'),/no-store/);});
test('every lookup repeats target RDAP and DNS requests without serving normal results from HTTP cache',async()=>{const h=harness();await h.run();await h.run();assert.equal(h.calls.filter(c=>c.url.includes('rdap.example')).length,2);assert.equal(h.calls.filter(c=>c.url.includes('cloudflare-dns')).length,8);assert(h.calls.filter(c=>!c.url.includes('iana.org')).every(c=>c.options.cache==='no-store'));assert.equal(h.writes.filter(url=>url.includes('/api/domain/rdap-backup')).length,2);});
test('only matching DNS record types are shown',async()=>{const {data}=await harness().run();assert.deepEqual(data.dns.A,['192.0.2.1']);assert.deepEqual(data.dns.AAAA,['2001:db8::1']);assert.deepEqual(data.dns.MX,['10 mail.example.com']);assert.deepEqual(data.dns.NS,['new.ns.cloudflare.com']);});
test('failed DNS explicitly falls back to RDAP',async()=>{const {data}=await harness('dns-failed').run();assert.equal(data.nameserverSource,'rdap');assert.equal(data.nameserverDnsOk,false);assert.deepEqual(data.nameservers,['old.gandi.net']);assert.equal(data.nameserverTtl,null);assert.equal(data.cloudflareDns,false);});
test('empty DNS explicitly falls back without claiming DNS failure',async()=>{const {data}=await harness('dns-empty').run();assert.equal(data.nameserverSource,'rdap');assert.equal(data.nameserverDnsOk,true);assert.equal(data.nameserverMismatch,false);});
test('TTL zero is preserved for current and regional records',async()=>{const {data}=await harness('zero-ttl').run();assert.equal(data.nameserverTtl,0);assert(data.propagation.every(r=>r.ttl===0));});
test('invalid input rejected before upstream',async()=>{const h=harness();assert.equal((await h.run('invalid')).response.status,400);assert.equal(h.calls.length,0);});
test('authoritative 404 remains unregistered',async()=>{assert.equal((await harness('missing').run()).data.registered,false);});
test('upstream error remains unknown',async()=>{assert.equal((await harness('error').run()).data.registered,null);});
test('unsupported TLD remains unknown',async()=>{assert.equal((await harness().run('example.test')).data.registered,null);});
test('unsupported method rejected',()=>{assert.equal(harness().context.onRequest({request:new Request('https://local/api/domain',{method:'POST'})}).status,405);});

test('cold RDAP rate limit returns live DNS and preserves unknown registration', async () => {
 const h = harness();
 h.setRdapStatus(429);
 const {data} = await h.run();
 assert.equal(data.registered, null);
 assert.equal(data.rdapStatus, 429);
 assert.equal(data.retryAfter, '60');
 assert.equal(data.rdapCached, false);
 assert.deepEqual(data.dns.NS, ['new.ns.cloudflare.com']);
 assert.equal(data.propagation.length, 4);
 assert.equal(h.writes.filter(url => url.includes('/api/domain/rdap-backup')).length, 0);
});

test('rate limit uses prior registration data and authoritative 404 clears it', async () => {
 const h = harness();
 const first = (await h.run()).data;
 h.setRdapStatus(429);
 const {data} = await h.run();
 assert.equal(data.registered, true);
 assert.equal(data.rdapCached, true);
 assert.equal(data.rdapCheckedAt, first.rdapCheckedAt);
 assert.equal(data.registrar.name, 'Test Registrar');
 assert.equal(h.calls.filter(call => call.url.includes('cloudflare-dns')).length, 8);
 h.setRdapStatus(404);
 assert.equal((await h.run()).data.registered, false);
 h.setRdapStatus(429);
 assert.equal((await h.run()).data.registered, null);
});

const twnicReply = [
 'Domain Name: erc-group.com.tw',
 '   Domain Status: ok',
 '   Registrant:',
 '      private@example.test',
 '   Record expires on 2030-04-18 00:00:00 (UTC+8)',
 '   Record created on 2007-04-09 17:53:08 (UTC+8)',
 '   Domain servers in listed order:',
 '      lola.ns.cloudflare.com',
 '      quentin.ns.cloudflare.com',
 '   Registration Service Provider: HINET'
].join('\r\n');

test('cold TWNIC RDAP 429 falls back to official WHOIS and keeps DNS', async () => {
 const h = harness('registered', twnicReply);
 h.setRdapStatus(429);
 const {data} = await h.run('erc-group.com.tw');
 assert.equal(h.socketCalls.length, 1);
 assert.equal(h.socketCalls[0].hostname, 'whois.twnic.net.tw');
 assert.equal(h.socketCalls[0].port, 43);
 assert.deepEqual(h.writesToWhois, ['erc-group.com.tw\r\n']);
 assert.equal(data.registered, true);
 assert.equal(data.source, 'whois');
 assert.equal(data.rdapCached, false);
 assert.equal(data.registrar.name, 'HINET');
 assert.equal(data.dates.expiration, '2030-04-17T16:00:00.000Z');
 assert.deepEqual(data.raw.nameservers, ['lola.ns.cloudflare.com', 'quentin.ns.cloudflare.com']);
 assert.deepEqual(data.dns.NS, ['new.ns.cloudflare.com']);
 assert.doesNotMatch(JSON.stringify(data), /private@example\.test/);
});

test('WHOIS provides registry nameservers if DNS has no NS', async () => {
 const h = harness('dns-empty', twnicReply);
 h.setRdapStatus(503);
 const {data} = await h.run('erc-group.com.tw');
 assert.equal(data.nameserverSource, 'whois');
 assert.deepEqual(data.nameservers, ['lola.ns.cloudflare.com', 'quentin.ns.cloudflare.com']);
});

test('WHOIS refuses a mismatched domain or rate limit reply', async () => {
 for (const reply of [twnicReply.replace('erc-group.com.tw', 'other.com.tw'), '% Query rate limit exceeded']) {
  const h = harness('registered', reply);
  h.setRdapStatus(429);
  assert.equal((await h.run('erc-group.com.tw')).data.registered, null);
 }
});

test('WHOIS is skipped for authoritative 404 and non-Taiwan domains', async () => {
 const h = harness('registered', twnicReply);
 h.setRdapStatus(404);
 assert.equal((await h.run('erc-group.com.tw')).data.registered, false);
 h.setRdapStatus(429);
 assert.equal((await h.run('example.com')).data.registered, null);
 assert.equal(h.socketCalls.length, 0);
});
