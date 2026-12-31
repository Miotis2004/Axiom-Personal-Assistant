import React, { useState, useEffect, useCallback } from 'react';
import StatusRing from './components/StatusRing';
import Captions from './components/Captions';
import TranscriptDrawer from './components/TranscriptDrawer';
import MemoryDrawer from './components/MemoryDrawer';
import CommandInput from './components/CommandInput';
import useDesktopVoice from './hooks/useDesktopVoice';

function App() {
  const [state, setState] = useState('off');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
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
    // "show me the transcript", "hide transcript", "Axiom, show me the conversation transcript", etc.
    if (/^(?:axiom[,\s]+)?(?:please\s+)?(?:show(?:\s+me)?|hide)(?:\s+the)?(?:\s+(?:conversation|full))?\s+transcript[.!?]*$/i.test(trimmed)) {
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
          {window.electronAPI?.nativeSpeech && (
            <>
              <select className="ctrl-btn" aria-label="AXIOM speech voice"
                defaultValue={localStorage.getItem('axiom.desktop.voice') || 'windows'}
                onChange={(event) => {
                  voice.stopSpeaking();
                  localStorage.setItem('axiom.desktop.voice', event.target.value);
                }}>
                <option value="windows">Windows default</option>
                <option value="af_heart">Heart (US)</option>
                <option value="af_bella">Bella (US)</option>
                <option value="am_michael">Michael (US)</option>
                <option value="bf_emma">Emma (UK)</option>
                <option value="bm_george">George (UK)</option>
              </select>
              <button className="ctrl-btn" disabled={voice.muted}
                onClick={() => voice.speak('AXIOM online. Your briefing is ready. You have one active timer and two saved notes.')}>
                Preview Voice
              </button>
            </>
          )}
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
          <button 
            className="ctrl-btn" 
            onClick={() => setMemoryOpen(!memoryOpen)}
            aria-pressed={memoryOpen}
            title="Open the memory panel"
          >
            🧠 {memoryOpen ? 'hide memory' : 'memory'}
          </button>
        </div>
      </header>

      {voice.voiceError && <div className="error-banner" role="status">{voice.voiceError}</div>}

      {voice.dictation && (
        <div className={`dictation-banner dictation-banner--${voice.dictation}`} role="status">
          {voice.dictation === 'recording' && '● Recording · release Space to send'}
          {voice.dictation === 'limit' && '⏱ Recording limit reached — release Space to send what was captured, or press Escape to discard'}
          {voice.dictation === 'transcribing' && 'Transcribing…'}
        </div>
      )}

      {error && (
        <div className="error-banner" onClick={() => setError(null)}>
          ⚠️ {error} <span className="dismiss">✕</span>
        </div>
      )}

      <main className={voice.listening ? 'console-main console-main--focus' : 'console-main'}>
        <StatusRing state={state === 'processing' ? state : voice.status} />
        
        {voice.listening ? (
          // While listening: inline utterance + reply previews are hidden so the
          // console stays focused on the ring and its status. Messages keep
          // recording to the transcript drawer; timer alerts remain visible.
          latestReply && latestReply.startsWith('⏰') && (
            <div
              className="timer-alert-banner"
              role="status"
              title="Open the transcript"
              onClick={() => setDrawerOpen(true)}
            >
              {latestReply} <span className="read-hint">open transcript →</span>
            </div>
          )
        ) : (
          <Captions 
            currentUtterance={currentUtterance}
            latestReply={latestReply}
            onReadFullReply={() => setDrawerOpen(true)}
          />
        )}
      </main>

      <footer className="console-footer">
        <CommandInput onSubmit={handleCommand} />
      </footer>

      <TranscriptDrawer 
        isOpen={drawerOpen}
        messages={messages}
        onClose={() => setDrawerOpen(false)}
      />

      {/* Memory is stored independently of the transcript: closing or
          clearing the conversation never removes saved memories. */}
      <MemoryDrawer 
        isOpen={memoryOpen}
        onClose={() => setMemoryOpen(false)}
      />
    </div>
  );
}

export default App;