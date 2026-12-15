// The ledger page. Reads every bounty from the escrow contract, and lets a
// connected account do the things the contract allows it to do.

import { Keypair } from '@stellar/stellar-sdk';
import { fromUnits, keypairSigner, makeChain } from './lib/chain.js';

const STATUS = ['open', 'proposed', 'released', 'refunded', 'cancelled'];
const LABEL = { open: 'Open', proposed: 'Release proposed', released: 'Paid', refunded: 'Returned', cancelled: 'Withdrawn' };
const FILTERS = [['all', 'All'], ['open', 'Open'], ['proposed', 'Release proposed'], ['released', 'Paid'], ['returned', 'Returned']];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => `${a.slice(0, 5)}…${a.slice(-5)}`;

const state = { chain: null, bounties: [], tokens: new Map(), now: 0, skew: 0, filter: 'all', search: '', open: new Set(), signer: null, signerKind: null, busy: new Map(), messages: new Map(), walletMessage: '' };

// ---- Formatting -------------------------------------------------------------------------------
const money = (b) => `${trim(fromUnits(b.amount, state.tokens.get(b.token).decimals))} ${state.tokens.get(b.token).symbol}`;
const trim = (s) => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
const day = (unix) => new Date(unix * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const stamp = (unix) => `${new Date(unix * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
function span(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} days`;
}
const account = (a) => `<a class="mono" href="${state.chain.accountUrl(a)}" title="${a}" rel="noopener">${short(a)}</a>`;
const kind = (b) => STATUS[b.status];
const clock = () => Math.floor(Date.now() / 1000) + state.skew;

function note(b) {
  const now = clock();
  switch (kind(b)) {
    case 'open':
      if (now > b.deadline) return `Deadline passed ${day(b.deadline)}. <b>Anyone can return it to the funder.</b>`;
      return `${b.claims ? `${b.claims} registered ${b.claims === 1 ? 'address' : 'addresses'}` : 'Nobody registered yet'} · deadline ${day(b.deadline)}`;
    case 'proposed':
      return now < b.payableAt ? `Pays ${account(b.payee)} in <b data-until="${b.payableAt}">${span(b.payableAt - now)}</b> unless vetoed` : `Veto window over. <b>Anyone can finalize</b> the payout to ${account(b.payee)}`;
    case 'released':
      return `to ${account(b.payee)} on ${day(b.settled)}`;
    case 'refunded':
      return `to the funder on ${day(b.settled)}, after the deadline`;
    default:
      return `by the funder on ${day(b.settled)}`;
  }
}

// ---- Rendering --------------------------------------------------------------------------------
function visible() {
  const q = state.search.trim().toLowerCase();
  return state.bounties.filter((b) => {
    const k = kind(b);
    const pass = state.filter === 'all' || state.filter === k || (state.filter === 'returned' && (k === 'refunded' || k === 'cancelled'));
    return pass && (!q || b.repo.toLowerCase().includes(q));
  });
}

function renderTotals() {
  const sum = (list) => {
    const by = new Map();
    for (const b of list) by.set(b.token, (by.get(b.token) ?? 0n) + b.amount);
    if (by.size === 0) return '0';
    return [...by].map(([t, v], i) => `${i ? '<small>' : ''}${trim(fromUnits(v, state.tokens.get(t).decimals))} ${state.tokens.get(t).symbol}${i ? '</small>' : ''}`).join('');
  };
  const of = (...kinds) => state.bounties.filter((b) => kinds.includes(kind(b)));
  $('totals').innerHTML = `<dl class="totals-list">
    <div><dt>Locked in the contract now</dt><dd>${sum(of('open', 'proposed'))}</dd></div>
    <div class="paid"><dt>Paid to contributors</dt><dd>${sum(of('released'))}</dd></div>
    <div><dt>Returned to funders</dt><dd>${sum(of('refunded', 'cancelled'))}</dd></div>
    <div><dt>Bounties recorded</dt><dd>${state.bounties.length}</dd></div></dl>`;
}

function renderFilters() {
  const count = (f) => state.bounties.filter((b) => f === 'all' || f === kind(b) || (f === 'returned' && ['refunded', 'cancelled'].includes(kind(b)))).length;
  $('filters').innerHTML = FILTERS.map(([f, label]) => `<button type="button" data-filter="${f}" aria-pressed="${state.filter === f}">${label}<span class="n">${count(f)}</span></button>`).join('');
}

function actions(b) {
  const now = clock();
  const me = state.signer?.publicKey;
  const k = kind(b);
  const list = [];
  if (k === 'open' && now <= b.deadline) list.push(['register', 'Register my address', 'Registers the connected address as a possible payee for this bounty. Only the address itself can do this.']);
  if (k === 'proposed' && now >= b.payableAt) list.push(['finalize', 'Finalize payout', 'Sends the bounty to the proposed address. Anyone may do this once the veto window is over.']);
  if (k === 'proposed' && me === b.funder) list.push(['veto', 'Veto this release', 'Stops the proposed payout and reopens the bounty. Only the funder can.']);
  if (k === 'open' && b.claims === 0 && me === b.funder) list.push(['cancel', 'Withdraw bounty', 'Returns an unclaimed bounty to you.']);
  if (k === 'open' && now > b.deadline) list.push(['refund', 'Return to funder', 'The deadline has passed. Anyone may send the money back to the funder.']);
  const busy = state.busy.get(b.id);
  const msg = state.messages.get(b.id);
  const hints = [];
  if (k === 'proposed' && b.funder.startsWith('C')) hints.push('The funder is a treasury smart account; its owner vetoes with <code>squashpay veto ' + b.id + '</code>.');
  if (list.length && !state.signer) hints.push('Connect an account at the top of the page to act on this bounty.');
  return `<div class="acts">${list.map(([a, label, title], i) => `<button type="button" class="${i === 0 ? 'primary' : ''}" data-act="${a}" data-id="${b.id}" title="${esc(title)}" ${!state.signer || busy ? 'disabled' : ''}>${busy === a ? 'Waiting…' : label}</button>`).join('')}
    ${hints.map((h) => `<p>${h}</p>`).join('')}${msg ? `<p class="${msg.kind}" role="status">${msg.html}</p>` : ''}</div>`;
}

function detail(b) {
  const gh = `https://github.com/${esc(b.repo)}`;
  const rows = [
    ['Funder', account(b.funder)],
    ['Releaser', `${account(b.releaser)}${b.releaser.startsWith('C') ? ' (treasury smart account)' : ''}`],
    ['Locked on', stamp(b.created)],
    ['Deadline', stamp(b.deadline)],
    ['Veto window', b.vetoWindow ? span(b.vetoWindow) : 'none'],
    ['Registered addresses', String(b.claims)],
  ];
  if (b.payee) rows.push([kind(b) === 'released' ? 'Paid to' : 'Proposed payee', account(b.payee)]);
  if (b.pr) rows.push(['Pull request', `<a href="${gh}/pull/${b.pr}" rel="noopener">${esc(b.repo)}#${b.pr}</a>`]);
  if (b.payableAt && kind(b) === 'proposed') rows.push(['Payable from', stamp(b.payableAt)]);
  if (b.settled) rows.push(['Settled', stamp(b.settled)]);
  return `<tr class="detail" id="detail-${b.id}"><td colspan="6"><dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>${actions(b)}</td></tr>`;
}

function renderLedger() {
  const list = visible();
  if (state.bounties.length === 0) {
    $('ledger').innerHTML = `<div class="state"><p><strong>No bounties on this contract yet</strong>A maintainer locks the first one with <code>squashpay fund</code>.</p></div>`;
    return;
  }
  if (list.length === 0) {
    $('ledger').innerHTML = `<div class="state"><p><strong>Nothing matches</strong>No bounty fits this filter.</p><button type="button" id="clear">Show all bounties</button></div>`;
    return;
  }
  $('ledger').innerHTML = `<table><thead><tr><th>No.</th><th>Issue</th><th class="r">Amount</th><th>Status</th><th></th><th><span class="sr">Details</span></th></tr></thead><tbody>${list
    .map((b) => {
      const open = state.open.has(b.id);
      return `<tr class="row${open ? ' is-open' : ''}" id="bounty-${b.id}" data-id="${b.id}">
        <td class="id num">${b.id}</td>
        <td class="issue"><a href="https://github.com/${esc(b.repo)}/issues/${b.issue}" rel="noopener">${esc(b.repo)}#${b.issue}</a></td>
        <td class="amount num r">${money(b)}</td>
        <td class="status"><span class="stamp ${kind(b)}">${LABEL[kind(b)]}</span></td>
        <td class="note">${note(b)}</td>
        <td class="more"><button type="button" aria-expanded="${open}" aria-controls="detail-${b.id}" aria-label="${open ? 'Hide' : 'Show'} details of bounty ${b.id}">${open ? '−' : '+'}</button></td></tr>${open ? detail(b) : ''}`;
    })
    .join('')}</tbody></table>`;
}

function renderWallet() {
  const s = state.signer;
  $('wallet').innerHTML = s
    ? `<span class="who">${state.signerKind === 'test' ? 'Test key' : 'Varial'} <b title="${s.publicKey}">${short(s.publicKey)}</b></span><button type="button" class="quiet" data-wallet="off">Disconnect</button>`
    : `<button type="button" data-wallet="varial">Connect Varial</button><button type="button" data-wallet="test" title="Makes a throwaway testnet key in this tab and funds it from friendbot">Use a test key</button>${state.walletMessage ? `<p class="msg">${esc(state.walletMessage)}</p>` : ''}`;
}

const render = () => (renderTotals(), renderFilters(), renderLedger(), renderWallet());

// ---- Data -------------------------------------------------------------------------------------
async function load() {
  if (state.bounties.length === 0) {
    $('ledger').innerHTML = `<table aria-busy="true"><tbody class="skeleton">${'<tr><td style="width:3rem"><span></span></td><td><span></span></td><td style="width:7rem"><span></span></td><td style="width:9rem"><span></span></td><td><span></span></td></tr>'.repeat(5)}</tbody></table>`;
  }
  try {
    const [bounties, now] = await Promise.all([state.chain.all(), state.chain.now()]);
    state.skew = now - Math.floor(Date.now() / 1000);
    for (const token of new Set(bounties.map((b) => b.token))) if (!state.tokens.has(token)) state.tokens.set(token, await state.chain.tokenInfo(token));
    state.bounties = bounties.sort((a, b) => b.id - a.id);
    render();
  } catch (err) {
    $('ledger').innerHTML = `<div class="state" role="alert"><p><strong>The ledger could not be read</strong>${esc(err.message ?? err)}</p><button type="button" id="retry">Try again</button></div>`;
  }
}

function csv() {
  const head = ['id', 'repo', 'issue', 'issue_url', 'token', 'amount', 'status', 'funder', 'releaser', 'payee', 'pull_request', 'locked_at', 'deadline', 'payable_from', 'settled_at', 'contract'];
  const iso = (u) => (u ? new Date(u * 1000).toISOString() : '');
  const rows = [...state.bounties].reverse().map((b) => [b.id, b.repo, b.issue, `https://github.com/${b.repo}/issues/${b.issue}`, state.tokens.get(b.token).symbol, trim(fromUnits(b.amount, state.tokens.get(b.token).decimals)), kind(b), b.funder, b.releaser, b.payee ?? '', b.pr || '', iso(b.created), iso(b.deadline), iso(b.payableAt), iso(b.settled), state.chain.contractId]);
  const text = [head, ...rows].map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(',')).join('\n');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/csv' })), download: `squashpay-${state.chain.contractId.slice(0, 8)}.csv` });
  a.click();
  URL.revokeObjectURL(a.href);
}

// ---- Accounts ---------------------------------------------------------------------------------
async function connect(which) {
  state.walletMessage = '';
  try {
    if (which === 'off') {
      state.signer = null;
      sessionStorage.removeItem('squashpay-test-key');
    } else if (which === 'test') {
      const pair = Keypair.random();
      state.walletMessage = 'Funding a test key from friendbot…';
      renderWallet();
      await state.chain.friendbot(pair.publicKey());
      sessionStorage.setItem('squashpay-test-key', pair.secret());
      state.signer = keypairSigner(pair.secret());
      state.signerKind = 'test';
      state.walletMessage = '';
    } else {
      const varial = await import('https://esm.sh/@stellar/varial-sdk@7.0.0');
      const access = await varial.requestAccess();
      if (access.error || !access.address) throw new Error(access.error?.message ?? 'Varial did not share an address');
      state.signer = {
        publicKey: access.address,
        async signTransaction(xdr, networkPassphrase) {
          const out = await varial.signTransaction(xdr, { networkPassphrase, address: access.address });
          if (out.error) throw new Error(out.error.message ?? String(out.error));
          return out.signedTxXdr;
        },
      };
      state.signerKind = 'varial';
    }
  } catch (err) {
    state.walletMessage = which === 'varial' ? `Varial is not available in this browser (${err.message ?? err}). Install the extension, or use a test key.` : `That did not work: ${err.message ?? err}`;
  }
  render();
}

async function act(name, id) {
  state.busy.set(id, name);
  state.messages.set(id, { kind: '', html: 'Waiting for the signature and the network…' });
  renderLedger();
  try {
    const tx = await state.chain[name](state.signer, id);
    state.messages.set(id, { kind: 'ok', html: `Done. <a href="${state.chain.txUrl(tx.hash)}" rel="noopener">View the transaction</a>` });
  } catch (err) {
    state.messages.set(id, { kind: 'err', html: esc(explain(err)) });
  }
  state.busy.delete(id);
  await load();
}

function explain(err) {
  const known = { Expired: 'The deadline has passed.', NotOpen: 'This bounty is no longer open.', TooEarly: 'The veto window is still running.', NotProposed: 'There is no pending release to act on.', Claimed: 'Someone has registered for this bounty, so it can no longer be withdrawn.', NotExpired: 'The deadline has not passed yet.', AuthRefused: 'The connected account is not allowed to do this.' };
  return known[err.code] ?? err.message ?? String(err);
}

// ---- Events -----------------------------------------------------------------------------------
document.addEventListener('click', (e) => {
  const t = e.target.closest('button, a, tr.row');
  if (!t) return;
  if (t.dataset.filter) return ((state.filter = t.dataset.filter), renderFilters(), renderLedger());
  if (t.dataset.wallet) return connect(t.dataset.wallet);
  if (t.dataset.act) return act(t.dataset.act, Number(t.dataset.id));
  if (t.id === 'refresh' || t.id === 'retry') return load();
  if (t.id === 'csv') return csv();
  if (t.id === 'clear') return ((state.filter = 'all'), (state.search = ''), ($('search').value = ''), render());
  if (t.tagName === 'A') return undefined;
  const row = t.closest('tr.row');
  if (row) {
    const id = Number(row.dataset.id);
    state.open.has(id) ? state.open.delete(id) : state.open.add(id);
    renderLedger();
    document.querySelector(`#bounty-${id} .more button`)?.focus();
  }
  return undefined;
});
$('search').addEventListener('input', (e) => ((state.search = e.target.value), renderLedger()));
setInterval(() => {
  const now = clock();
  let due = false;
  for (const el of document.querySelectorAll('[data-until]')) {
    const left = Number(el.dataset.until) - now;
    if (left <= 0) due = true;
    else el.textContent = span(left);
  }
  if (due) renderLedger();
}, 1000);

// ---- Start ------------------------------------------------------------------------------------
const saved = await fetch('deployment.json').then((r) => r.json());
const wanted = new URLSearchParams(location.search).get('contract');
const contractId = /^C[A-Z2-7]{55}$/.test(wanted ?? '') ? wanted : saved.contractId;
state.chain = makeChain({ rpcUrl: saved.rpcUrl, networkPassphrase: saved.networkPassphrase, contractId });
Object.assign($('contract-link'), { href: state.chain.contractUrl(), textContent: short(contractId), title: contractId });
const key = sessionStorage.getItem('squashpay-test-key');
if (key) ((state.signer = keypairSigner(key)), (state.signerKind = 'test'));
const target = Number(location.hash.match(/^#bounty-(\d+)$/)?.[1]);
if (target) state.open.add(target);
renderWallet();
await load();
if (target) document.getElementById(`bounty-${target}`)?.scrollIntoView({ block: 'center' });
