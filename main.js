import { start } from './service.js'

try {
  const app = start(process.env)
  process.once('SIGTERM', app.stop)
  process.once('SIGINT', app.stop)
} catch {
  console.error('Invalid configuration. Check SPOOLMAN_URL, BAMBU_TOKEN, BAMBU_REGION, BAMBU_HOST, BAMBU_ACCESS_CODE(S), ADMIN_ORIGIN, ADMIN_SECRET_FILE and METRICS_PORT.')
  process.exit(1)
}
