// Run the Gemini designer on its own (the server also starts it when GEMINI_API_KEY is set):
//   GEMINI_API_KEY=... node workers/gemini-run.js
import { startGeminiWorker } from './gemini.js';

startGeminiWorker();
console.log('Gemini designer is watching for requests addressed to "gemini".');
