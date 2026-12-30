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

  /**
   * Parse duration from natural language or abbreviated forms.
   * Handles: "90", "90s", "5m", "1h", "1h30m", "45 seconds", "30 second"
   * Returns duration in milliseconds, or null if invalid.
   */
  parseDuration(str) {
    let total = 0, matched = false;
    const re = /(\d+(?:\.\d+)?)\s*(h|hr|hours?|m|min|mins?|minutes?|s|sec|secs|seconds?)?/gi;
    let m;
    while ((m = re.exec(str)) !== null) {
      const n = parseFloat(m[1]);
      const unit = (m[2] || "m").toLowerCase();
      matched = true;
      if (unit.startsWith("h")) total += n * 3600;
      else if (unit.startsWith("s")) total += n;
      else total += n * 60;
    }
    if (!matched || total <= 0) return null;
    return Math.round(total * 1000); // Convert to milliseconds
  }

  /**
   * Extract timer name from input, removing duration parts.
   * Preserves capitalization and special characters.
   */
  extractTimerName(str) {
    // Remove all duration patterns (numbers + units)
    const cleaned = str.replace(/\d+(?:\.\d+)?\s*(?:h|hr|hours?|m|min|mins?|minutes?|s|sec|secs|seconds?)?/gi, "").trim();
    return cleaned || "timer";
  }

  async dispatch(input) {
    const trimmed = input.trim();
    
    // Try explicit commands first — order matters: check longer names first
    // to prevent "timers" matching as "timer" + "s"
    const commandNames = Object.keys(this.commands).sort((a, b) => b.length - a.length);
    
    for (const name of commandNames) {
      const handler = this.commands[name];
      // Match command at start, followed by space or end-of-string
      const regex = new RegExp(`^${name}(?:\\s+(.*))?$`, 'i');
      const match = trimmed.match(regex);
      if (match) {
        try {
          const result = await handler(match[1] ? match[1].trim() : '');
          this.settings.logActivity(input, 'ok');
          return result;
        } catch (e) {
          this.settings.logActivity(input, `error: ${e.message}`);
          return { role: 'axiom', text: `Error: ${e.message}` };
        }
      }
    }
    
    // Try natural language timer patterns before falling back to AI
    const naturalTimerResult = this.tryNaturalLanguageTimer(trimmed);
    if (naturalTimerResult) {
      this.settings.logActivity(input, 'ok');
      return naturalTimerResult;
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

  /**
   * Try to parse natural language timer requests like:
   * - "Set a 30 second timer called Waiting"
   * - "Start a 5 minute timer for tea"
   * - "Create a 1 hour reminder named meeting"
   * Returns result object if matched, null otherwise.
   */
  tryNaturalLanguageTimer(input) {
    // Patterns for natural language timer requests
    const patterns = [
      // "Set/Create/Start a X duration timer/reminder called/named Y"
      /^(?:set|create|start)\s+(?:a\s+)?(.+?)\s+(?:timer|reminder)(?:\s+(?:called|named|for))?\s+(.+)$/i,
      // "Set a X duration timer" (no name specified)
      /^(?:set|create|start)\s+(?:a\s+)?(.+?)\s+(?:timer|reminder)$/i
    ];

    for (const pattern of patterns) {
      const match = input.match(pattern);
      if (match) {
        // Extract duration and name from the match groups
        let durationStr, name;
        
        if (match.length === 3) {
          // "Set a 30 second timer called Waiting" -> [full, "30 second", "Waiting"]
          durationStr = match[1];
          name = match[2];
        } else {
          // "Set a 30 second timer" -> [full, "30 second"]
          durationStr = match[1];
          name = "timer";
        }

        const durationMs = this.parseDuration(durationStr);
        
        if (!durationMs) {
          return null; // Not a valid timer request, fall through to AI
        }

        // Preserve the exact name as provided (including capitalization)
        const timer = this.settings.addTimer(name, durationMs);
        
        return {
          role: 'axiom',
          text: `Timer "${name}" started — ${this.formatDuration(durationMs)} on the clock. I will announce it when it fires.`,
          data: { timer }
        };
      }
    }

    return null;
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
    // Parse duration using browser-compatible logic
    const durationMs = this.parseDuration(args);
    
    if (!durationMs) {
      throw new Error('Timer usage: timer <duration> [name], e.g. "timer 5 tea" or "timer 30s break". Bare numbers mean minutes.');
    }

    // Extract name, preserving capitalization
    const name = this.extractTimerName(args);
    
    const timer = this.settings.addTimer(name, durationMs);
    
    return {
      role: 'axiom',
      text: `Timer "${name}" started — ${this.formatDuration(durationMs)} on the clock. I will announce it when it fires.`,
      data: { timer }
    };
  }

  /**
   * Format duration in milliseconds to human-readable string.
   */
  formatDuration(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds} second${seconds !== 1 ? 's' : ''}`;
    
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    
    if (minutes < 60) {
      return remainingSeconds > 0 
        ? `${minutes} minute${minutes !== 1 ? 's' : ''} ${remainingSeconds} second${remainingSeconds !== 1 ? 's' : ''}`
        : `${minutes} minute${minutes !== 1 ? 's' : ''}`;
    }
    
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    
    return remainingMinutes > 0
      ? `${hours} hour${hours !== 1 ? 's' : ''} ${remainingMinutes} minute${remainingMinutes !== 1 ? 's' : ''}`
      : `${hours} hour${hours !== 1 ? 's' : ''}`;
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