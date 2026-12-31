const { app } = require('electron');
const path = require('path');
const fs = require('fs');
app.setPath('userData', path.join(app.getPath('appData'), 'axiom-desktop'));
const MemoryStore = require('./electron/services/memory-store');
const real = new MemoryStore({ dbPath: path.join(app.getPath('userData'), 'memory.db') });
real.init();
const src = JSON.parse(fs.readFileSync(path.join(app.getPath('temp'), 'axiom-e2e-agentmem', 'phase-a-result.json'), 'utf8'));
for (const e of src.agentEntries) {
  const dup = real.findByText(e.text);
  if (dup) { console.log('already present:', dup.id); continue; }
  const row = real.add({ level: 'agent', text: e.text, source: e.source, userMessageRef: e.user_message_ref });
  console.log('imported id', row.id, row.source);
}
console.log('real DB entries:', JSON.stringify(real.list({ limit: 20 }).map(r => ({ id: r.id, level: r.level, source: r.source, text: r.text.slice(0, 60) })), null, 1));
real.close();
app.exit(0);
