'use strict';
// node --test: what Pay, Withdraw, and Receive send, worked out before paying.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  planPayment,
  planInvoice,
  planWithdraw,
  fmtAtoms,
  parseMsat,
  BASE_MAXDELAY,
  MAX_U64,
} = require('../src/renderer/payplan.js');
const { renderConfig } = require('../src/main/node.js');

const USDX = '2a515539da5e6a60caa7766ecd65bac0c10d15717ddd2088844ba58f4d04b9de';
const GOLD = '3a0f9192219db59f8d7f87d93ac6311095dfe1255d149727b87baaa7d2cc71a1';
const NOW = 1_800_000_000;
const inv = (o) => Object.assign({ type: 'bolt11 invoice', valid: true, bolt11: 'lntsqt1x', amount_msat: 10_000_000, created_at: NOW - 10, expiry: 3600, min_final_cltv_expiry: 180, payee: '03ab' }, o);

test('an ordinary invoice keeps the usual limit of 2016 blocks', () => {
  const p = planPayment(inv({ asset: USDX }), 'sequentia-testnet', '', NOW);
  assert.ok(p.ok);
  assert.strictEqual(p.params.maxdelay, BASE_MAXDELAY);
  assert.strictEqual(p.params.asset, USDX);
  assert.strictEqual(p.unpinnedAsset, false);
  assert.strictEqual(p.requiresAssetConfirm, false);
  assert.strictEqual(p.assetWarning, '');
  assert.match(p.lockText, /2,016 blocks \(about 34 hours\)/);
});

test("an Ark operator's receive invoice raises maxdelay only as far as it needs", () => {
  // An operator's receive: about 5,780 blocks of final lock time.
  const p = planPayment(inv({ asset: USDX, min_final_cltv_expiry: 5780 }), 'sequentia-testnet', '', NOW);
  assert.ok(p.ok);
  assert.strictEqual(p.params.maxdelay, 5780 + 3 * 270);
  assert.ok(p.params.maxdelay < 20160);
  assert.match(p.lockText, /6,590 blocks \(about 4\.6 days\)/);
});

test('a final lock past the network limit is refused before paying', () => {
  const p = planPayment(inv({ asset: USDX, min_final_cltv_expiry: 20161 }), 'sequentia-testnet', '', NOW);
  assert.strictEqual(p.ok, false);
  assert.match(p.reason, /longer than this network allows \(20160\)/);
});

test('the route margin never takes maxdelay past the network limit', () => {
  const p = planPayment(inv({ asset: USDX, min_final_cltv_expiry: 20000 }), 'sequentia-testnet', '', NOW);
  assert.strictEqual(p.params.maxdelay, 20160);
});

test('the invoice names the asset; a different choice is refused', () => {
  const p = planPayment(inv({ asset: USDX }), 'sequentia-testnet', GOLD, NOW);
  assert.strictEqual(p.ok, false);
  assert.match(p.reason, /another asset/);
});

test('an invoice that names no asset needs an explicit choice and flags confirmation', () => {
  assert.strictEqual(planPayment(inv({}), 'sequentia-testnet', '', NOW).ok, false);
  // Auto-selected UI state cannot silently bind an asset-less invoice to GOLD.
  const auto = planPayment(inv({}), 'sequentia-testnet', GOLD, NOW, { autoSelectedAsset: true });
  assert.strictEqual(auto.ok, false);
  assert.match(auto.reason, /names no asset/);

  const p = planPayment(inv({ description: '100 USDX order' }), 'sequentia-testnet', GOLD, NOW);
  assert.ok(p.ok);
  assert.strictEqual(p.params.asset, GOLD);
  assert.strictEqual(p.unpinnedAsset, true);
  assert.strictEqual(p.requiresAssetConfirm, true);
  assert.match(p.assetWarning, /does not specify an asset/);
  assert.strictEqual(p.description, '100 USDX order');
});

test('on Bitcoin there is no asset, and the cap is 2016', () => {
  const p = planPayment(inv({ bolt11: 'lntb1x', min_final_cltv_expiry: 144 }), 'testnet4', USDX, NOW);
  assert.ok(p.ok);
  assert.strictEqual(p.params.asset, undefined);
  assert.strictEqual(p.requiresAssetConfirm, false);
  assert.strictEqual(p.params.maxdelay, 2016);
  assert.match(p.lockText, /about 14 days/);
  assert.strictEqual(planPayment(inv({ min_final_cltv_expiry: 2017 }), 'testnet4', '', NOW).ok, false);
});

test('expired, invalid and amountless invoices are refused', () => {
  assert.match(planPayment(inv({ asset: USDX, created_at: NOW - 4000 }), 'sequentia-testnet', '', NOW).reason, /expired/);
  assert.match(planPayment(inv({ valid: false }), 'sequentia-testnet', '', NOW).reason, /not valid/);
  assert.match(planPayment(inv({ amount_msat: undefined }), 'sequentia-testnet', '', NOW).reason, /no amount/);
  assert.match(planPayment(inv({ asset: USDX, amount_msat: 0 }), 'sequentia-testnet', '', NOW).reason, /no positive amount/);
  assert.match(planPayment(inv({ asset: USDX, amount_msat: 'bad' }), 'sequentia-testnet', '', NOW).reason, /malformed amount/);
});

test('an invoice on Sequentia names its asset; on Bitcoin none', () => {
  assert.strictEqual(planInvoice('sequentia-testnet', '', '100', 'l', 'd').ok, false);
  const s = planInvoice('sequentia-testnet', USDX, '500000000', 'l', 'd');
  assert.deepStrictEqual(s.params, { amount_msat: '500000000000msat', label: 'l', description: 'd', asset: USDX });
  const b = planInvoice('testnet4', USDX, '', 'l', 'd');
  assert.deepStrictEqual(b.params, { amount_msat: 'any', label: 'l', description: 'd' });
  assert.strictEqual(planInvoice('testnet4', '', '1.5', 'l', 'd').ok, false);
  assert.strictEqual(planInvoice('testnet4', '', '0', 'l', 'd').ok, false);
});

test('64-bit integer precision: fmtAtoms, planWithdraw, and planInvoice preserve low bits above 2^53 - 1', () => {
  // 2^53 + 1 = 9,007,199,254,740,993 (IEEE-754 Number rounds this to ...992).
  const over53Atoms = '9007199254740993';
  const over53Msat = '9007199254740993000msat';
  assert.strictEqual(parseMsat(over53Msat), 9007199254740993000n);
  assert.strictEqual(fmtAtoms(over53Msat), '9,007,199,254,740,993');
  assert.strictEqual(fmtAtoms(9007199254740993999n), '9,007,199,254,740,993');

  // Full u64 atom ceiling: 2^64 - 1 = 18,446,744,073,709,551,615.
  const u64MaxAtoms = MAX_U64.toString(10);
  assert.strictEqual(fmtAtoms(MAX_U64 * 1000n), '18,446,744,073,709,551,615');

  const w1 = planWithdraw('sequentia-testnet', 'tsq1qdest', over53Atoms, GOLD);
  assert.ok(w1.ok);
  assert.deepStrictEqual(w1.params, {
    destination: 'tsq1qdest',
    satoshi: '9007199254740993sat',
    asset: GOLD,
  });

  const wMax = planWithdraw('testnet4', 'tb1qdest', u64MaxAtoms, '');
  assert.ok(wMax.ok);
  assert.deepStrictEqual(wMax.params, {
    destination: 'tb1qdest',
    satoshi: '18446744073709551615sat',
  });

  const wAll = planWithdraw('sequentia-testnet', 'tsq1qdest', '', USDX);
  assert.ok(wAll.ok);
  assert.strictEqual(wAll.params.satoshi, 'all');

  // Overflow past u64 and invalid inputs are rejected.
  assert.strictEqual(planWithdraw('testnet4', 'tb1qdest', (MAX_U64 + 1n).toString(10), '').ok, false);
  assert.strictEqual(planWithdraw('testnet4', 'tb1qdest', '0', '').ok, false);
  assert.strictEqual(planWithdraw('sequentia-testnet', 'tsq1qdest', '100', '').ok, false);
  assert.strictEqual(planWithdraw('testnet4', 'tb1qdest\nevil', '100', '').ok, false);

  const invOver53 = planInvoice('sequentia-testnet', USDX, over53Atoms, 'lbl', 'desc');
  assert.ok(invOver53.ok);
  assert.strictEqual(invOver53.params.amount_msat, '9007199254740993000msat');
  assert.strictEqual(planInvoice('testnet4', '', u64MaxAtoms, 'lbl', 'desc').ok, false);
});

test('renderer UI never auto-selects a single channel asset on Pay and requires confirmation for asset-less invoices', async () => {
  // Minimal dependency-free DOM harness to exercise src/renderer/renderer.js directly.
  class FakeEl {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.textContent = '';
      this.innerHTML = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.style = {};
      this.dataset = {};
      this.children = [];
      this.options = tag === 'select' ? [{ value: '', textContent: 'Choose an asset' }] : [];
      this._listeners = {};
      this.classList = {
        toggle: () => {},
        contains: () => false,
      };
    }
    appendChild(child) {
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') this.options.push(child);
      return child;
    }
    remove(idx) {
      if (this.tagName === 'SELECT') this.options.splice(idx, 1);
    }
    addEventListener(ev, fn) {
      (this._listeners[ev] ||= []).push(fn);
    }
    async dispatch(ev, extra = {}) {
      for (const fn of (this._listeners[ev] || [])) await fn(Object.assign({ target: this }, extra));
    }
    querySelector(sel) { return lookup(sel); }
    querySelectorAll() { return []; }
  }

  const elements = new Map();
  const selectIds = new Set(['#pay-asset', '#rc-asset', '#ch-asset', '#oc-asset', '#rest-proto']);
  function lookup(sel) {
    if (!elements.has(sel)) {
      const tag = selectIds.has(sel) ? 'select' : 'div';
      elements.set(sel, new FakeEl(tag, sel.replace(/^#/, '')));
    }
    return elements.get(sel);
  }

  const rpcCalls = [];
  let decodedReply = {};
  const fulmenMock = {
    getConfig: async () => ({
      version: 2,
      onboarded: true,
      mode: 'external',
      activeNetwork: 'sequentia-testnet',
      socket: '/tmp/fake-sock',
      transport: null,
      nodes: { 'sequentia-testnet': { enabled: true, backend: { host: '127.0.0.1', port: 18332 } } },
      networksMeta: { 'sequentia-testnet': { label: 'Sequentia testnet', backendName: 'sequentiad', defaultPort: 18332 } },
      bundled: false,
      appVersion: '0.2.1',
    }),
    nodeStatus: async () => ({ running: false, networks: {} }),
    rpc: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'getinfo') {
        return { id: '02'.repeat(33), alias: 'node', version: '26.06', network: 'sequentia-testnet', blockheight: 100, num_peers: 1, num_active_channels: 1 };
      }
      if (method === 'listpeerchannels') {
        return { channels: [{ peer_id: '03'.repeat(33), channel_asset: GOLD, state: 'CHANNELD_NORMAL', to_us_msat: '50000000msat', total_msat: '100000000msat' }] };
      }
      if (method === 'listfunds') {
        return { outputs: [{ asset: GOLD, status: 'confirmed', reserved: false, amount_msat: '9007199254740993000msat' }] };
      }
      if (method === 'decode') return decodedReply;
      if (method === 'pay') return { status: 'complete', amount_sent_msat: '10000000msat', parts: 1 };
      if (method === 'withdraw') return { txid: 'deadbeef' };
      return {};
    },
  };

  const payNav = new FakeEl('button');
  payNav.dataset.view = 'pay';
  const doc = {
    querySelector: (s) => lookup(s),
    querySelectorAll: (s) => (s === '.nav' ? [payNav] : []),
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ textContent: t }),
  };

  const ctx = vm.createContext({
    window: { FulmenPlan: require('../src/renderer/payplan.js'), fulmen: fulmenMock },
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    BigInt,
  });
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'renderer.js'), 'utf8');
  vm.runInContext(src, ctx);
  await new Promise((r) => setTimeout(r, 30));

  // Trigger loading Pay/Receive assets when user has channels in ONLY ONE asset (GOLD).
  await payNav.dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(lookup('#pay-asset').value, '', 'Pay asset selector must NOT auto-select single high-value asset');
  assert.strictEqual(lookup('#rc-asset').value, GOLD, 'Receive asset selector may pre-select single channel asset');

  // Reviewing an invoice that names GOLD does not require extra asset-less confirmation
  // and must NOT silently leave GOLD selected in #pay-asset for a subsequent asset-less invoice.
  decodedReply = inv({ asset: GOLD, description: 'tagged invoice' });
  lookup('#pay-inv').value = 'lntsqt1tagged';
  await lookup('#pay-go').dispatch('click');
  assert.strictEqual(lookup('#pay-review').hidden, false);
  assert.strictEqual(lookup('#pay-asset-warn').hidden, true);
  assert.strictEqual(lookup('#pay-confirm').disabled, false);
  assert.strictEqual(lookup('#pay-asset').value, '');

  // Reviewing an asset-less invoice without picking an asset fails cleanly.
  decodedReply = inv({ description: '100 USDX spoof' });
  lookup('#pay-inv').value = 'lntsqt1assetless';
  await lookup('#pay-go').dispatch('click');
  assert.strictEqual(lookup('#pay-review').hidden, true);
  assert.match(lookup('#pay-msg').textContent, /names no asset/);

  // User explicitly picks GOLD for the asset-less invoice -> review opens with warning & disabled Pay button.
  lookup('#pay-asset').value = GOLD;
  await lookup('#pay-go').dispatch('click');
  assert.strictEqual(lookup('#pay-review').hidden, false);
  assert.strictEqual(lookup('#pay-asset-warn').hidden, false);
  assert.strictEqual(lookup('#pay-confirm').disabled, true);
  assert.doesNotMatch(lookup('#pay-summary').textContent, /100 USDX spoof/, 'Untrusted description must not be inline in amount/asset summary');
  assert.match(lookup('#pay-desc').textContent, /100 USDX spoof/);

  // Clicking Pay before checking acknowledgment must NOT invoke rpc('pay').
  const beforeCount = rpcCalls.filter((c) => c.method === 'pay').length;
  await lookup('#pay-confirm').dispatch('click');
  assert.strictEqual(rpcCalls.filter((c) => c.method === 'pay').length, beforeCount);

  // Ticking acknowledgment enables Pay and sends exact params.
  lookup('#pay-asset-ack').checked = true;
  await lookup('#pay-asset-ack').dispatch('change');
  assert.strictEqual(lookup('#pay-confirm').disabled, false);
  await lookup('#pay-confirm').dispatch('click');
  const payCalls = rpcCalls.filter((c) => c.method === 'pay');
  assert.strictEqual(payCalls.length, 1);
  assert.strictEqual(payCalls[0].params.asset, GOLD);

  // On-chain send (#oc-send) preserves > 2^53 - 1 precision via exact decimal string.
  lookup('#oc-dest').value = 'tsq1qrecipient';
  lookup('#oc-amount').value = '9007199254740993';
  lookup('#oc-asset').value = GOLD;
  await lookup('#oc-send').dispatch('click');
  const withdrawCalls = rpcCalls.filter((c) => c.method === 'withdraw');
  assert.strictEqual(withdrawCalls.length, 1);
  assert.strictEqual(withdrawCalls[0].params.satoshi, '9007199254740993sat');
});

test("the node's config takes no inbound connections", () => {
  const c = renderConfig({ network: 'sequentia-testnet', backend: { host: '127.0.0.1', port: 18884, user: 'u', pass: 'p' }, cliPath: '/x/elements-cli' });
  assert.match(c, /^network=sequentia-testnet\nautolisten=false\n/);
});

test('a Bitcoin test network node prices its own transactions at fixed rates', () => {
  const t4 = renderConfig({ network: 'testnet4', backend: { host: '127.0.0.1', port: 48332 }, cliPath: '/x/bitcoin-cli' });
  assert.match(t4, /^force-feerates=7500\/7500\/500\/7500\/7500\/7500$/m);
  const own = renderConfig({ network: 'testnet4', extra: ['force-feerates=1000'] });
  assert.strictEqual((own.match(/^force-feerates=/gm) || []).length, 1);
  assert.match(own, /^force-feerates=1000$/m);
  const seq = renderConfig({ network: 'sequentia-testnet', backend: { host: '127.0.0.1', port: 18884 } });
  assert.doesNotMatch(seq, /force-feerates/);
});
