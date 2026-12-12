import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [id, seconds] = process.argv.slice(2);
if (!/^mock_[a-f0-9]{32}$/.test(id) || !/^\d{1,3}$/.test(seconds)) process.exit(1);
const base = path.join(process.env.MOCK_AGENT_STATE_DIR || path.join(os.tmpdir(), 'harness-mock-agent'), id);
let tick = 0;
const timer = setInterval(() => {
  fs.appendFileSync(base + '.output', 'Проверка ' + (++tick) + ' / ' + seconds + '\n');
  if (tick >= Number(seconds)) {
    clearInterval(timer);
    fs.writeFileSync(base + '.status', 'status: completed\nexit_code: 0\n');
  }
}, 1000);
