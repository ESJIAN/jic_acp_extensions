import { parentPort } from 'node:worker_threads';
import { detectAgentPresets } from './server.js';

parentPort?.postMessage(detectAgentPresets());
