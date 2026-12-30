import React, { useState, useEffect, useCallback } from 'react';
import StatusRing from './components/StatusRing';
import Captions from './components/Captions';
import TranscriptDrawer from './components/TranscriptDrawer';
import CommandInput from './components/CommandInput';
import useDesktopVoice from './hooks/useDesktopVoice';

function App() {
  const [state, setState] = useState('off');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [currentUtterance, setCurrentUtterance] = useState('');
  const [latestReply, setLatestReply] = useState('');
  const [error, setError] = useState(null);
  const [modelId, setModelId] = useState(null);

  const [timerAnnouncement, setTimerAnnouncement] = useState(null);
  const voice = useDesktopVoice((input) => handleCommand(input));
  const speakRef = React.useRef(voice.speak);
  speakRef.current = voice.speak;

  useEffect(() => {
    if (timerAnnouncement) speakRef.current(timerAnnouncement.text);
  }, [timerAnnouncement]);

  // Hydrate initial state from main process on mount
  useEffect(() => {
    if (!window.electronAPI) {
      setError('Electron API not available. Run inside Electron.');
      return;
    }

    window.electronAPI.getInitialState().then(initial => {
      // Set model ID if available
      if (initial.model) {
        setModelId(initial.model);
      }

      // Add a welcome message
      const welcomeMsg = {
        id: Date.now(),
        role: 'axiom',
        text: 'AXIOM online. Type help for commands, or ask anything.',
        timestamp: new Date().toISOString()
      };
      setMessages([welcomeMsg]);
      setLatestReply(welcomeMsg.text);
    }).catch(e => {
      setError('Failed to load initial state: ' + e.message);
    });

    // Listen for timer completion events from main process
    return window.electronAPI.onTimerComplete((data) => {
      const alertMsg = {
        id: Date.now(),
        role: 'axiom',
        text: `⏰ Timer complete: "${data.name}"`,
        timestamp: new Date().toISOString()
      };
      setMessages(prev => [...prev, alertMsg]);
      setLatestReply(alertMsg.text);
      setTimerAnnouncement({ text: 'Timer complete: ' + data.name });
    });
  }, []);

  const handleCommand = useCallback(async (command) => {
    if (!command || !command.trim()) return;
    
    const trimmed = command.trim();
    if (/^(?:show(?: me)?|hide)(?: the)? (?:conversation )?transcript[.!?]?$/i.test(trimmed)) {
      const show = /^show/i.test(trimmed);
      setDrawerOpen(show);
      if (show) window.electronAPI.showConsole().catch(() => {});
      return;
    }
    setError(null);
    setCurrentUtterance(trimmed);
    setState('processing');

    // Add user message to transcript
    const userMsg = {
      id: Date.now(),
      role: 'user',
      text: trimmed,
      timestamp: new Date().toISOString()
    };
    setMessages(prev => [...prev, userMsg]);

    try {
      const response = await window.electronAPI.dispatchCommand(trimmed);
      
      if (response.success) {
        const replyText = response.result.text || '';
        
        // Add axiom reply to transcript
        const axiomMsg = {
          id: Date.now() + 1,
          role: 'axiom',
          text: replyText,
          timestamp: new Date().toISOString()
        };
        setMessages(prev => [...prev, axiomMsg]);
        setLatestReply(replyText);
        speakRef.current(replyText);
        setState('off');
      } else {
        // Surface the error in UI
        const errorText = `Error: ${response.error}`;
        setError(response.error);
        
        const errorMsg = {
          id: Date.now() + 1,
          role: 'system',
          text: errorText,
          timestamp: new Date().toISOString()
        };
        setMessages(prev => [...prev, errorMsg]);
        setLatestReply(errorText);
        setState('off');
      }
    } catch (e) {
      const errorText = `Dispatch failed: ${e.message}`;
      setError(e.message);
      
      const errorMsg = {
        id: Date.now() + 1,
        role: 'system',
        text: errorText,
        timestamp: new Date().toISOString()
      };
      setMessages(prev => [...prev, errorMsg]);
      setLatestReply(errorText);
      setState('off');
    }

    setCurrentUtterance('');
  }, []);

  return (
    <div className="console-frame">
      <header className="console-header">
        <h1>AXIOM</h1>
        {modelId && (
          <span className="model-indicator" title={`Connected model: ${modelId}`}>
            🤖 {modelId}
          </span>
        )}
        <div className="header-controls">
          <button className="ctrl-btn" onClick={() => voice.setEnabled(!voice.listening)}>
            {voice.listening ? 'Disable Listening' : 'Enable Listening'}
          </button>
          <button className="ctrl-btn" onClick={voice.toggleMute} aria-pressed={voice.muted}>
            {voice.muted ? 'Unmute' : 'Mute'}
          </button>
          {voice.status === 'speaking' && (
            <button className="ctrl-btn" onClick={voice.stopSpeaking}>Stop Speaking</button>
          )}
          <button 
            className="ctrl-btn" 
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            📜 {drawerOpen ? 'hide transcript' : 'transcript'}
          </button>
        </div>
      </header>

      {voice.voiceError && <div className="error-banner" role="status">{voice.voiceError}</div>}

      {error && (
        <div className="error-banner" onClick={() => setError(null)}>
          ⚠️ {error} <span className="dismiss">✕</span>
        </div>
      )}

      <main className="console-main">
        <StatusRing state={state === 'processing' ? state : voice.status} />
        
        <Captions 
          currentUtterance={currentUtterance}
          latestReply={latestReply}
          onReadFullReply={() => setDrawerOpen(true)}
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