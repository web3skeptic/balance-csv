#!/usr/bin/env node
/**
 * balance-csv
 *
 * Fetches current ERC20 wrapper balances for all members of the PS group,
 * filters out zero holders, sorts richest first, and prints a CSV
 * to stdout (or writes to a file if a path is given as the first argument).
 *
 * Usage:
 *   node index.mjs
 *   node index.mjs balances.csv
 */

import { createPublicClient, http } from 'viem';
import { gnosis } from 'viem/chains';
import { writeFileSync } from 'fs';

const ONCHAIN_RPC_URL = 'https://rpc.aboutcircles.com/';
const CIRCLES_RPC_URL = 'https://staging.circlesubi.network/';

// PS group — update these if the group or wrapper changes
const GROUP_ADDRESS = '0x6f99506cd91560305bd4859dcddcb422eaa81f02';
const WRAPPER_ADDRESS = '0x563F72Da70b64A82e20AdC2Af6666B554d9115bE';

const ERC20_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
];

const client = createPublicClient({ chain: gnosis, transport: http(ONCHAIN_RPC_URL) });

async function jsonRpc(method, params) {
  const res = await fetch(CIRCLES_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message ?? JSON.stringify(data.error));
  return data.result;
}

async function getGroupMembers() {
  const result = await jsonRpc('circles_query', [
    {
      Namespace: 'V_CrcV2',
      Table: 'GroupMemberships',
      Columns: ['member'],
      Filter: [{ Type: 'FilterPredicate', FilterType: 'Equals', Column: 'group', Value: GROUP_ADDRESS }],
      Limit: 1000,
      Offset: 0,
    },
  ]);
  return (result?.rows ?? []).map((r) => r[0].toLowerCase());
}

async function fetchProfiles(addresses) {
  const result = await jsonRpc('circles_getProfileByAddressBatch', [addresses]);
  const map = new Map();
  if (!Array.isArray(result)) return map;
  for (let i = 0; i < addresses.length; i++) {
    const p = result[i];
    map.set(addresses[i], p?.name ?? null);
  }
  return map;
}

// Epoch = 2020-10-15 00:00 UTC (day 0 of Circles v2)
const CIRCLES_EPOCH_SEC = 1602720000n;
const DAILY_INFLATION = 1.07 ** (1 / 365);

function attoToCircles(inflationaryAtto) {
  if (inflationaryAtto <= 0n) return 0;
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const daysSinceEpoch = Number((nowSec - CIRCLES_EPOCH_SEC) / 86400n);
  const demurragedAtto = Number(inflationaryAtto) / Math.pow(DAILY_INFLATION, daysSinceEpoch);
  return Math.round(demurragedAtto / 1e18);
}

function truncate(addr) {
  return addr.slice(0, 8) + '...' + addr.slice(-6);
}

async function main() {
  const outFile = process.argv[2] ?? null;

  console.error(`Group:   ${GROUP_ADDRESS}`);
  console.error(`Wrapper: ${WRAPPER_ADDRESS}`);

  console.error('Fetching group members...');
  const members = await getGroupMembers();
  const groupLower = GROUP_ADDRESS.toLowerCase();
  const accounts = members.filter((m) => m !== groupLower);
  console.error(`Accounts: ${accounts.length}`);

  console.error('Fetching balances...');
  const rawBalances = await Promise.all(
    accounts.map((acc) =>
      client.readContract({ address: WRAPPER_ADDRESS, abi: ERC20_ABI, functionName: 'balanceOf', args: [acc] })
    )
  );

  console.error('Fetching profiles...');
  const profileMap = await fetchProfiles(accounts).catch(() => new Map());

  const rows = accounts
    .map((acc, i) => ({ address: acc, balance: rawBalances[i] ?? 0n, name: profileMap.get(acc) ?? null }))
    .filter((r) => r.balance > 0n)
    .sort((a, b) => (a.balance < b.balance ? 1 : a.balance > b.balance ? -1 : 0));

  const lines = ['name,address,balance_crc'];
  for (const r of rows) {
    const name = (r.name ?? truncate(r.address)).replace(/,/g, ' ');
    lines.push(`${name},${r.address},${attoToCircles(r.balance)}`);
  }

  // Weighted lottery: each holder's chance is proportional to their balance
  const winner = pickWeightedWinner(rows);
  const winnerName = winner ? (winner.name ?? winner.address) : 'none';
  const winnerBalance = winner ? attoToCircles(winner.balance) : 0;
  console.error('');
  console.error('=== LOTTERY WINNER ===');
  console.error(`  Name:    ${winnerName}`);
  console.error(`  Address: ${winner?.address ?? 'n/a'}`);
  console.error(`  Balance: ${winnerBalance} CRC`);
  console.error('=====================');
  console.error('');

  const csv = lines.join('\n') + '\n';

  if (outFile) {
    writeFileSync(outFile, csv);
    console.error(`Written to ${outFile} (${rows.length} rows)`);
  } else {
    process.stdout.write(csv);
  }
}

function pickWeightedWinner(rows) {
  if (rows.length === 0) return null;
  const total = rows.reduce((sum, r) => sum + r.balance, 0n);
  if (total === 0n) return rows[Math.floor(Math.random() * rows.length)];
  // Pick a random point in [0, total) — balance is the weight (more CRC = more chances)
  const totalNum = Number(total);
  const pick = Math.random() * totalNum;
  let cumulative = 0;
  for (const r of rows) {
    cumulative += Number(r.balance);
    if (pick < cumulative) return r;
  }
  return rows[rows.length - 1];
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
