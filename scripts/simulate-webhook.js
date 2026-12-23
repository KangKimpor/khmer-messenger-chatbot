import crypto from 'node:crypto';
import { loadConfig, loadEnvFile } from '../src/config.js';

loadEnvFile('.env');
const config = loadConfig(process.env);

const text = process.argv.slice(2).join(' ') || 'សួស្តី! តើហាងបើកម៉ោងប៉ុន្មានដែរ?';
const payload = JSON.stringify({
  object: 'page',
  entry: [
    {
      id: 'PAGE_ID_TEST',
      time: Date.now(),
      messaging: [
        {
          sender: { id: 'TEST_USER_123' },
          recipient: { id: 'PAGE_ID_TEST' },
          timestamp: Date.now(),
          message: {
            mid: `mid.sim.${Date.now()}`,
            text,
          },
        },
      ],
    },
  ],
});

const headers = { 'Content-Type': 'application/json' };
if (config.metaAppSecret) {
  const sig = crypto
    .createHmac('sha256', config.metaAppSecret)
    .update(payload)
    .digest('hex');
  headers['X-Hub-Signature-256'] = `sha256=${sig}`;
}

const url = `http://localhost:${config.port}/webhook`;
const res = await fetch(url, { method: 'POST', headers, body: payload });
const body = await res.text();
console.log(`POST ${url} -> HTTP ${res.status}: ${body}`);
