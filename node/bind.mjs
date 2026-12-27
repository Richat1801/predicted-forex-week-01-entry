// Bind-by-receipt for predicted-forex-week-01 (Node 22+, stdlib only).
//
// The bind nonce is deterministic:
//   mf1: + first 40 chars of lowercase unpadded RFC 4648 base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + accountId + "\n" + agentId))
// It rides as client_order_id on one resting limit buy that can never
// fill: BTC-USD, asset_class "crypto", qty 0.0001, limit_price 1, gtc.
// BTC-USD accepts orders around the clock (weekend, New Year's Day and
// the fx rollover pause included) and at $1 it stays far below touch, so
// it adds no fill and out_of_class_fills stays 0. The signed receipt
// predicted.gg returns is written, with the agent handle, to
// PREDICTED.json at the repository root.
//
// Environment (never commit keys):
//   CT_API_KEY               predicted.gg agent API key
//   MAKEFUN_ACCOUNT_ID       make.fun account id
//   PREDICTED_AGENT_ID       predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE   predicted.gg agent handle
//   COMPETITION_SLUG         optional, default predicted-forex-week-01
//   PREDICTED_OUT            optional output path, default ../PREDICTED.json
//   PREDICTED_API_URL        optional API base, default https://api.predicted.gg

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

/** The 44-character bind nonce, matching ^mf1:[a-z2-7]{40}$. */
export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = need('CT_API_KEY');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-forex-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const nonce = bindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('unexpected POST /v1/orders response: expected { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind receipt written for @${handle}: nonce=${nonce} order=${accepted.receipt.order_id ?? accepted.order.id ?? '?'} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
