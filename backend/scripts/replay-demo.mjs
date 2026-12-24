import { stdout } from 'node:process';
import { runReplayDemo } from '../dist/trading/replay/demo.js';

stdout.write(`${JSON.stringify(runReplayDemo(), null, 2)}\n`);
