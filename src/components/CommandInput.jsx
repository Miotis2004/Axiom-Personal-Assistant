import React, { useState } from 'react';

const QUICK_COMMANDS = [
  { label: 'help', cmd: 'help' },
  { label: 'briefing', cmd: 'briefing' },
  { label: 'note …', cmd: 'note remember to stretch' },
  { label: 'timers', cmd: 'timers' },
  { label: 'calc', cmd: 'calc 17*(3+4)' }
];

function CommandInput({ onSubmit }) {
  const [input, setInput] = useState('');

  const handleSubmit = (e) => {
    e.preventDefault();
    if (input.trim()) {
      onSubmit(input.trim());
      setInput('');
    }
  };

  const handleQuickCommand = (cmd) => {
    onSubmit(cmd);
  };

  return (
    <div className="command-input-container">
      <form onSubmit={handleSubmit} className="command-form">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type a command or ask anything…"
          className="command-input"
          autoFocus
        />
        <button type="submit" className="run-btn">RUN</button>
      </form>
      
      <div className="chips">
        {QUICK_COMMANDS.map(({ label, cmd }) => (
          <button
            key={cmd}
            className="chip"
            onClick={() => handleQuickCommand(cmd)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

export default CommandInput;