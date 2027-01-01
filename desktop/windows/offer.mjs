// For try.ps1: a computer that shares, and has version 99.0.0 of UAS.
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
const file = process.argv[2];
createServer((req, res) => {
  if (req.url !== '/app/UAS-windows-x64.exe') return void res.writeHead(404).end();
  res.writeHead(200, { 'x-uas-version': '99.0.0', 'content-length': statSync(file).size });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}).listen(18791, '127.0.0.1');
