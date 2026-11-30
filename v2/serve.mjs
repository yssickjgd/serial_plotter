import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const types = { '.html': 'text/html', '.mjs':'text/javascript', '.css':'text/css' };
const port = Number(process.argv[2] ?? 8765);
createServer((req,res) => {
    const url = new URL(req.url,'http://127.0.0.1');
    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.resolve(directory,'.'+pathname), ext = path.extname(file);
    if (!file.startsWith(directory+path.sep) || !types[ext]) { res.writeHead(404).end(); return; }
    const stream = createReadStream(file);
    stream.on('error', () => res.writeHead(404).end());
    stream.on('open', () => { res.writeHead(200,{ 'Content-Type':types[ext]+'; charset=utf-8' }); stream.pipe(res); });
}).listen(port,'127.0.0.1',() => process.stdout.write(`http://127.0.0.1:${port}/\n`));
