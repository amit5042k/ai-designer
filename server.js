// Entry point: starts the Design Studio. Hosting panels (Hostinger, cPanel/Passenger,
// LiteSpeed) load this file through their own loader, so it starts unconditionally.
// The app itself lives in lib/studio.js.
import path from 'node:path';
import { createStudioServer } from './lib/studio.js';
import { startGeminiWorker } from './workers/gemini.js';

const port = Number(process.env.PORT) || 8080;
const host = process.env.HOST || undefined; // all interfaces unless HOST is set
const server = createStudioServer();

if (process.env.GEMINI_API_KEY) {
  startGeminiWorker({ studioDir: server.studioDir });
  console.log('Gemini designer is running (handles requests while studio.json says "designer": "gemini").');
}

server.listen(port, host, () => {
  console.log(`Design Studio running on port ${port}`);
  console.log(`Studio folder: ${server.studioDir}`);
  console.log(`New messages go to the designer named in ${path.join(server.studioDir, 'studio.json')}`);
});
