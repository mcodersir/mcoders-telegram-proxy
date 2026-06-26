// Obfuscation script — converts worker.js into obfuscated-worker.js
import JavaScriptObfuscator from 'javascript-obfuscator';
import { readFileSync, writeFileSync } from 'node:fs';

console.log('🔐 Obfuscating worker.js...');

let code = readFileSync('./worker.js', 'utf8');

// Extract the export default block so we can re-attach it after obfuscation
// javascript-obfuscator doesn't handle ESM export statements well
const exportMatch = code.match(/export\s+default\s*\{[\s\S]*?\};?\s*$/);
if (!exportMatch) {
  console.error('❌ Could not find export default block');
  process.exit(1);
}

const exportBlock = exportMatch[0];

// Remove the export default and replace with a global assignment
// We'll wrap the code so the `mod` variable holds the handlers
const codeWithoutExport = code.replace(exportMatch, `
// Internal handler object (will be re-exported below)
const _mcoders_handler = {
  fetch: async function(request, env, ctx) {
    return _mcodersFetch(request, env, ctx);
  }
};
`);

// Find the original fetch function and rename its reference
// Actually, let's just expose the fetch function on globalThis
const codePrepared = code.replace(
  /export\s+default\s*\{[\s\S]*?async\s+fetch\s*\(([^)]+)\)\s*\{([\s\S]*?)\n\s*\}\s*\};?\s*$/,
  'globalThis.__mcodersFetch = async function($1) {$2\n};'
);

if (!codePrepared.includes('__mcodersFetch')) {
  console.error('❌ Could not prepare code (fetch function not found)');
  process.exit(1);
}

const result = JavaScriptObfuscator.obfuscate(codePrepared, {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  deadCodeInjection: false,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  stringArrayWrappersCount: 2,
  stringArrayWrappersChainedCalls: true,
  stringArrayWrappersParametersMaxCount: 2,
  stringArrayWrappersType: 'function',
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: true,
  transformObjectKeys: true,
  unicodeEscapeSequence: false,
  selfDefending: false,
  disableConsoleOutput: false,
  splitStrings: true,
  splitStringsChunkLength: 10,
  numbersToExpressions: true,
  target: 'node',
  reservedNames: ['globalThis', '__mcodersFetch', 'default', 'fetch', 'Request', 'Response', 'WebSocket', 'WebSocketPair', 'URL', 'URLSearchParams', 'Headers', 'FormData', 'crypto', 'atob', 'btoa', 'TextEncoder', 'TextDecoder', 'console'],
  reservedStrings: [
    'cloudflare:sockets',
    'MCoders Telegram Proxy',
    'application/json',
    'text/html',
    'text/plain',
    'WebSocket',
    '__mcodersFetch'
  ]
});

let obfuscated = result.getObfuscatedCode();

// Re-attach the ESM export default
const finalCode = `/**
 * MCoders Telegram Proxy — Cloudflare Worker (obfuscated)
 * Version: 1.0.0
 * License: MIT
 *
 * This file is generated from worker.js via obfuscate.js
 * Source code is available in worker.js
 */
${obfuscated}

export default {
  fetch: globalThis.__mcodersFetch
};
`;

writeFileSync('./worker.obf.js', finalCode);

const originalSize = (code.length / 1024).toFixed(1);
const obfSize = (finalCode.length / 1024).toFixed(1);

console.log(`✅ Done!`);
console.log(`   Original: ${originalSize} KB`);
console.log(`   Obfuscated: ${obfSize} KB`);
console.log(`   Output: worker.obf.js`);

// Syntax check — try to parse as ESM
try {
  // Write to .mjs to test as ESM
  writeFileSync('./_test.mjs', finalCode);
  await import('./_test.mjs');
  console.log('✅ ESM import succeeded');
  // Clean up
  const { unlinkSync } = await import('node:fs');
  try { unlinkSync('./_test.mjs'); } catch {}
} catch (e) {
  console.log('❌ ESM import failed:', e.message);
  process.exit(1);
}

