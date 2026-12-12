// The demo app: one route, /health. Listens on PORT (default 3000).
import http from 'node:http'
import { pathToFileURL } from 'node:url'

export function start(port = Number(process.env.PORT ?? 3000)) {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')
    else res.writeHead(404).end()
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await start()
  console.log(`demo app listening on ${server.address().port}`)
}
