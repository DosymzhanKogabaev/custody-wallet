// A stand-in for the operator's webhook endpoint, used by `docker compose up`.
// It shows what a receiver has to do: verify the signature on the raw body,
// reject old timestamps, and deduplicate by webhook-id, because delivery is at
// least once. It depends on nothing but Node itself.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const secret = process.env.WEBHOOK_SECRET ?? '';
const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
const port = Number(process.env.PORT ?? 8080);
const seen = new Set();

function verify(headers, body) {
  const id = headers['webhook-id'];
  const timestamp = Number(headers['webhook-timestamp']);
  if (!id || !Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = Buffer.from(`v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`);
  return String(headers['webhook-signature'] ?? '')
    .split(' ')
    .some((candidate) => candidate.length === expected.length && timingSafeEqual(Buffer.from(candidate), expected));
}

createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    if (!verify(request.headers, body)) {
      console.log('rejected: bad signature');
      response.writeHead(401).end();
      return;
    }
    const id = request.headers['webhook-id'];
    if (seen.has(id)) {
      console.log(`duplicate ${id}, ignored`);
    } else {
      seen.add(id);
      const event = JSON.parse(body);
      const { user, asset, amount, status, txHash } = event.data;
      console.log(`${event.type} user=${user} ${amount} ${asset} status=${status} tx=${txHash ?? '-'}`);
    }
    response.writeHead(204).end();
  });
}).listen(port, () => console.log(`webhook receiver listening on ${port}`));
