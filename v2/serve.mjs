import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(directory);
const workspaceAssets = new Set(['index.html', ...Array.from(
    readFileSync(path.join(root, 'index.html'), 'utf8').matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g), item => item[1])]);
const types = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css' };
const port = Number(process.argv[2] ?? 8765);
const server = createServer((req,res) => {
    const url = new URL(req.url,'http://127.0.0.1');
    const workspaceEntry = ['/workspace', '/workspace/', '/workspace/index.html'].includes(url.pathname);
    if (workspaceEntry && (url.pathname === '/workspace' || !url.searchParams.has('engine'))) {
        if (!url.searchParams.has('engine')) url.searchParams.set('engine', 'v2');
        res.writeHead(302, { Location: '/workspace/' + url.search }).end();
        return;
    }
    let pathname = url.pathname === '/' ? 'index.html' : url.pathname.slice(1), base = directory;
    if (pathname.startsWith('workspace/')) {
        pathname = pathname.slice('workspace/'.length) || 'index.html';
        if (workspaceAssets.has(pathname)) base = root;
        else if (pathname.startsWith('v2/')) pathname = pathname.slice('v2/'.length);
        else { res.writeHead(404).end(); return; }
    }
    const file = path.resolve(base, pathname), ext = path.extname(file);
    if (!file.startsWith(base+path.sep) || !types[ext] || base === directory && ext === '.js') { res.writeHead(404).end(); return; }
    const stream = createReadStream(file);
    stream.on('error', () => res.writeHead(404).end());
    stream.on('open', () => { res.writeHead(200,{ 'Content-Type':types[ext]+'; charset=utf-8' }); stream.pipe(res); });
});
server.listen(port,'127.0.0.1',() => process.stdout.write(`http://127.0.0.1:${server.address().port}/\n`));
