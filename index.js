// api/index.js — Vercel Serverless Function 入口
//
// 把 Vercel 的 Node (req, res) 转成 Web 标准 Request，交给
// '@yakult-green-tea/qq-music-api/serverless' 的 handleRequest(request, env)。
// 按仓库 docs 要求，宿主负责：环境变量、CORS + OPTIONS 预检、访问控制。
//
// 注意：不要 import 包根目录（会启动 Koa 服务）；只用构建产物 dist。
// 本文件依赖构建步骤 `npm run build:js` 先产出 dist/（见 vercel.json 的 buildCommand）。
// Vercel 的 rewrite 对 handler 是透明的：req.url 保持原始请求路径，
// 所以 /QQ/search 经网关去掉 /QQ 前缀后，这里看到的就是 /search。
const { default: handleRequest } = require('../dist/src/serverless/index.js');

function corsHeaders(req) {
  const origin = req.headers.origin || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Api-Version, x-api-key, Cookie',
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 可选的共享钥匙门禁，格式与网易云部署的 API_KEYS 一致："名字:钥匙,名字:钥匙"。
// 不设 QQ_API_KEYS 时不设防；设了之后客户端必须带 x-api-key 请求头。
function apiKeyOk(req) {
  const configured = process.env.QQ_API_KEYS;
  if (!configured) return true;
  const sent = req.headers['x-api-key'];
  if (!sent) return false;
  return configured.split(',').some((pair) => {
    const idx = pair.indexOf(':');
    return idx >= 0 && pair.slice(idx + 1) === sent;
  });
}

module.exports = async (req, res) => {
  const cors = corsHeaders(req);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }
  if (!apiKeyOk(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json', ...cors });
    res.end(JSON.stringify({ code: 401, message: 'Invalid API key' }));
    return;
  }

  const host = req.headers.host || 'localhost';
  const url = `https://${host}${req.url}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : String(value));
  }
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const buf = await readBody(req);
    if (buf.length > 0) body = buf;
  }
  const request = new Request(url, { method: req.method, headers, body });
  const env = {
    QQ_SESSION_SECRET: process.env.QQ_SESSION_SECRET,
    QQ_SESSION_SECRET_PREVIOUS: process.env.QQ_SESSION_SECRET_PREVIOUS,
    QQ_PTLOGIN_HTTP_ENABLED: process.env.QQ_PTLOGIN_HTTP_ENABLED,
    QQ_PLAYBACK_HINTS_ENABLED: process.env.QQ_PLAYBACK_HINTS_ENABLED,
    QQ_PLAYBACK_FALLBACK_ENABLED: process.env.QQ_PLAYBACK_FALLBACK_ENABLED,
    QQ_UNVERIFIED_WRITES_ENABLED: process.env.QQ_UNVERIFIED_WRITES_ENABLED,
  };
  const response = await handleRequest(request, env);
  const outHeaders = { ...cors };
  response.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  const buf = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, outHeaders);
  res.end(buf);
};
