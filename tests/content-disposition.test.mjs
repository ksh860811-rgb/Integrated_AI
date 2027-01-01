import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { contentDispositionHeader } from '../src/content-disposition.mjs';

function startServer(header) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Disposition': header });
      res.end('ok');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function get(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.headers));
    }).on('error', reject);
  });
}

test('ASCII filename stays readable and unencoded', () => {
  const header = contentDispositionHeader('/tmp/report.txt');
  assert.equal(header, `attachment; filename="report.txt"; filename*=UTF-8''report.txt`);
});

test('Korean filename gets ASCII fallback plus RFC 5987 encoding', async () => {
  const header = contentDispositionHeader('/tmp/한글.txt');
  assert.match(header, /filename="_+\.txt"/);
  assert.match(header, /filename\*=UTF-8''%ED%95%9C%EA%B8%80\.txt/);

  const server = await startServer(header);
  try {
    const { port } = server.address();
    const headers = await get(port);
    assert.equal(headers['content-disposition'], header);
  } finally {
    server.close();
  }
});

test('hazardous characters (quotes, backslash, CRLF) are neutralized', async () => {
  const header = contentDispositionHeader('/tmp/evil"\\\r\nX-Injected: 1.txt');
  assert.ok(!header.includes('\r'));
  assert.ok(!header.includes('\n'));
  assert.ok(!header.includes('"\\'));

  const server = await startServer(header);
  try {
    const { port } = server.address();
    const headers = await get(port);
    assert.equal(headers['content-disposition'], header);
    assert.equal(headers['x-injected'], undefined);
  } finally {
    server.close();
  }
});

test('setting the header directly on a real server never throws ERR_INVALID_CHAR', async () => {
  const names = ['한글.txt', 'résumé.pptx', '日本語.docx', 'plain-name.json'];
  for (const name of names) {
    const header = contentDispositionHeader(`/tmp/${name}`);
    const server = await startServer(header);
    try {
      const { port } = server.address();
      const headers = await get(port);
      assert.equal(headers['content-disposition'], header);
    } finally {
      server.close();
    }
  }
});
