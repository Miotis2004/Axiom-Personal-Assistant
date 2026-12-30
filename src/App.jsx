import React, { useState, useEffect } from 'react';
import StatusRing from './components/StatusRing';
import Captions from './components/Captions';
import TranscriptDrawer from './components/TranscriptDrawer';
import CommandInput from './components/CommandInput';

function App() {
  const [state, setState] = useState('off');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [currentUtterance, setCurrentUtterance] = useState('');
  const [latestReply, setLatestReply] = useState('');

  useEffect(() => {
    // Listen for toggle-listening from tray menu
    if (window.electronAPI) {
      window.electronAPI.onToggleListening((enabled) => {
        console.log('Tray toggled listening:', enabled);
        // TODO: Integrate with voice recognition hook
      });
    }
  }, []);

  const handleCommand = (command) => {
    // Placeholder — will be replaced with actual command dispatcher
    console.log('Command:', command);
    
    const newMessage = {
      id: Date.now(),
      role: 'user',
      text: command,
      timestamp: new Date().toISOString()
    };
    
    setMessages(prev => [...prev, newMessage]);
  };

  return (
    <div className="console-frame">
      <header className="console-header">
        <h1>AXIOM</h1>
        <div className="header-controls">
          <button 
            className="ctrl-btn" 
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            📜 {drawerOpen ? 'hide' : 'transcript'}
          </button>
        </div>
      </header>

      <main className="console-main">
        <StatusRing state={state} />
        
        <Captions 
          currentUtterance={currentUtterance}
          latestReply={latestReply}
        />
      </main>

      <footer className="console-footer">
        <CommandInput onSubmit={handleCommand} />
      </footer>

      <TranscriptDrawer 
        isOpen={drawerOpen}
        messages={messages}
        onClose={() => setDrawerOpen(false)}
      />
    </div>
  );
}

export default App;