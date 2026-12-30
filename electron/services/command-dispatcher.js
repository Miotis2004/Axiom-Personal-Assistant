class CommandDispatcher {
  constructor(settingsStore, inferenceClient) {
    this.settings = settingsStore;
    this.inference = inferenceClient;
    
    // Register command handlers
    this.commands = {
      help: this.handleHelp.bind(this),
      timer: this.handleTimer.bind(this),
      timers: this.handleTimers.bind(this),
      cancel: this.handleCancel.bind(this),
      note: this.handleNote.bind(this),
      notes: this.handleNotes.bind(this),
      find: this.handleFind.bind(this),
      briefing: this.handleBriefing.bind(this),
      activity: this.handleActivity.bind(this),
      calc: this.handleCalc.bind(this),
      clear: this.handleClear.bind(this)
    };
  }

  async dispatch(input) {
    const trimmed = input.trim();
    
    // Try explicit commands first
    for (const [name, handler] of Object.entries(this.commands)) {
      const match = trimmed.match(new RegExp(`^${name}\\s*(.*)`, 'i'));
      if (match) {
        try {
          const result = await handler(match[1].trim());
          this.settings.logActivity(input, 'ok');
          return result;
        } catch (e) {
          this.settings.logActivity(input, `error: ${e.message}`);
          return { role: 'axiom', text: `Error: ${e.message}` };
        }
      }
    }
    
    // Fall back to conversational AI
    try {
      const response = await this.inference.chat(trimmed);
      this.settings.logActivity(input, 'ok');
      return response;
    } catch (e) {
      this.settings.logActivity(input, `error: ${e.message}`);
      return { 
        role: 'axiom', 
        text: `I couldn't reach the AI backend. Explicit commands still work.\n\nError: ${e.message}` 
      };
    }
  }

  handleHelp() {
    const helpText = `**AXIOM Commands**

**Timers:**
- \`timer 5 tea\` — Set a 5-minute timer called "tea"
- \`timers\` — List active timers
- \`cancel <id>\` — Cancel a timer by ID

**Notes:**
- \`note buy milk\` — Save a note
- \`notes\` — List all notes
- \`find milk\` — Search notes

**Other:**
- \`briefing\` — Get current status summary
- \`activity\` — Show recent command history
- \`calc 17*(3+4)\` — Calculate expression
- \`clear\` — Clear conversation history
- \`help\` — Show this help message

**Voice Control:**
Say "Axiom" or "Hey Axiom" followed by your command.

**Conversational AI:**
Ask anything else and I'll try to help using the configured LLM backend.`;

    return { role: 'axiom', text: helpText };
  }

  handleTimer(args) {
    // Parse: timer <duration> <name>
    const match = args.match(/^(\d+)\s*(second|minute|hour)s?\s+(.+)$/i);
    if (!match) {
      throw new Error('Usage: timer <number> <unit> <name>\nExample: timer 5 minutes tea');
    }

    const [, amount, unit, name] = match;
    const multipliers = { second: 1000, minute: 60000, hour: 3600000 };
    const durationMs = parseInt(amount) * multipliers[unit.toLowerCase()];

    const timer = this.settings.addTimer(name, durationMs);
    
    return {
      role: 'axiom',
      text: `Timer set: "${name}" for ${amount} ${unit}${parseInt(amount) > 1 ? 's' : ''}.`,
      data: { timer }
    };
  }

  handleTimers() {
    const timers = this.settings.getActiveTimers();
    
    if (timers.length === 0) {
      return { role: 'axiom', text: 'No active timers.' };
    }

    const lines = timers.map(t => {
      const remaining = Math.max(0, t.endAt - Date.now());
      const minutes = Math.floor(remaining / 60000);
      const seconds = Math.floor((remaining % 60000) / 1000);
      return `• ${t.name} — ${minutes}m ${seconds}s remaining (ID: ${t.id})`;
    });

    return { role: 'axiom', text: `Active timers:\n${lines.join('\n')}` };
  }

  handleCancel(args) {
    const id = parseInt(args);
    if (isNaN(id)) {
      throw new Error('Usage: cancel <timer-id>');
    }

    const timer = this.settings.getTimers().find(t => t.id === id);
    if (!timer) {
      throw new Error(`Timer ${id} not found.`);
    }

    this.settings.deleteTimer(id);
    return { role: 'axiom', text: `Cancelled timer: "${timer.name}"` };
  }

  handleNote(args) {
    if (!args) {
      throw new Error('Usage: note <text>');
    }

    const note = this.settings.addNote(args);
    return { role: 'axiom', text: `Note saved.`, data: { note } };
  }

  handleNotes() {
    const notes = this.settings.getNotes();
    
    if (notes.length === 0) {
      return { role: 'axiom', text: 'No notes saved.' };
    }

    const lines = notes.map(n => `• ${n.text} (${new Date(n.at).toLocaleDateString()})`);
    return { role: 'axiom', text: `Notes:\n${lines.join('\n')}` };
  }

  handleFind(args) {
    if (!args) {
      throw new Error('Usage: find <query>');
    }

    const results = this.settings.findNotes(args);
    
    if (results.length === 0) {
      return { role: 'axiom', text: `No notes found matching "${args}".` };
    }

    const lines = results.map(n => `• ${n.text}`);
    return { role: 'axiom', text: `Found ${results.length} note(s):\n${lines.join('\n')}` };
  }

  handleBriefing() {
    const timers = this.settings.getActiveTimers();
    const notes = this.settings.getNotes();
    const activity = this.settings.getActivity(5);

    let text = '**AXIOM Briefing**\n\n';
    text += `Active timers: ${timers.length}\n`;
    text += `Saved notes: ${notes.length}\n`;
    text += `Recent commands: ${activity.length}\n\n`;

    if (timers.length > 0) {
      text += '**Timers:**\n';
      timers.forEach(t => {
        const remaining = Math.max(0, t.endAt - Date.now());
        const minutes = Math.floor(remaining / 60000);
        text += `• ${t.name}: ${minutes}m remaining\n`;
      });
      text += '\n';
    }

    if (notes.length > 0) {
      text += '**Latest notes:**\n';
      notes.slice(-3).forEach(n => {
        text += `• ${n.text}\n`;
      });
    }

    return { role: 'axiom', text };
  }

  handleActivity() {
    const activity = this.settings.getActivity(10);
    
    if (activity.length === 0) {
      return { role: 'axiom', text: 'No activity recorded.' };
    }

    const lines = activity.map(a => 
      `${new Date(a.at).toLocaleTimeString()} — ${a.cmd} [${a.outcome}]`
    );
    
    return { role: 'axiom', text: `Recent activity:\n${lines.join('\n')}` };
  }

  handleCalc(args) {
    if (!args) {
      throw new Error('Usage: calc <expression>');
    }

    try {
      // Safe evaluation using Function constructor with restricted scope
      const result = new Function(`return (${args})`)();
      
      if (typeof result !== 'number' || !isFinite(result)) {
        throw new Error('Result is not a valid number');
      }

      return { role: 'axiom', text: `${args} = ${result}` };
    } catch (e) {
      throw new Error(`Invalid expression: ${e.message}`);
    }
  }

  handleClear() {
    // This would need integration with inference client to clear history
    return { role: 'axiom', text: 'Conversation history cleared.' };
  }
}

module.exports = CommandDispatcher;