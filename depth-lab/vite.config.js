import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const local = name => fileURLToPath(new URL(name, import.meta.url))
const frame = local('./.local/frame.png')

export default defineConfig({
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    fs: {
      allow: [local('./'), local('../desktop/shared/view-viewport.js')],
      deny: ['**/.local/**', '.env', '.env.*', '*.{crt,pem}', '**/.git/**'],
    },
  },
  plugins: [{
    name: 'local-snapshot',
    configureServer(server) {
      // Only the local development page can request the private snapshot.
      server.middlewares.use('/__frame', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'GET' || req.headers['x-depth-lab'] !== 'snapshot' ||
            req.headers.host !== '127.0.0.1:5173') {
          res.writeHead(403).end()
          return
        }
        try {
          const png = await readFile(frame)
          res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
        } catch {
          res.writeHead(404).end()
        }
      })
      server.watcher.add(frame)
      server.watcher.on('all', (event, path) => {
        if (path === frame && ['add', 'change'].includes(event)) {
          server.ws.send({ type: 'custom', event: 'snapshot:update' })
        }
      })
    },
  }],
})
