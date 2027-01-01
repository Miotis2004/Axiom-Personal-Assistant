import React, { useState, useEffect, useCallback, useRef } from 'react';
import StatusRing from './components/StatusRing';
import Captions from './components/Captions';
import TranscriptDrawer from './components/TranscriptDrawer';
import MemoryDrawer from './components/MemoryDrawer';
import SettingsDrawer from './components/SettingsDrawer';
import CommandInput from './components/CommandInput';
import BrowserPanel from './components/BrowserPanel';
import JobsPanel from './components/JobsPanel';
import useDesktopVoice from './hooks/useDesktopVoice';

function App() {
  const [state, setState] = useState('off');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [workspace, setWorkspace] = useState(null);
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

      // Workspace status (selected folder + active project) survives restarts
      if (initial.workspace) {
        setWorkspace(initial.workspace);
      }

      // Browser tab + scheduled jobs survive restarts via the main process.
      if (initial.browser && initial.browser.open) {
        setBrowserOpen(true);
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

  // --- Focus management for pointer clicks on console buttons ------------
  // After a real mouse click on a console button, move focus to the neutral
  // console surface inside <main> (tabIndex="-1"), so the user can hold Space
  // to dictate immediately after clicking e.g. "Enable Listening" without an
  // extra click. Keyboard-activated clicks (Enter/Space on a focused control)
  // carry detail === 0 and keep focus on the control, so normal Tab
  // navigation and Space activation keep working. Buttons that open a drawer
  // hand focus into the drawer (the drawer components focus themselves on
  // open) and keep it there while open; closing via the drawer's own buttons
  // or its toggle hands focus back to the neutral surface. Focus is never
  // moved to the command input.
  const consoleFrameRef = useRef(null);
  const consoleSurfaceRef = useRef(null);

  useEffect(() => {
    const root = consoleFrameRef.current;
    if (!root) return;
    const onClick = (event) => {
      if (!event.detail) return; // keyboard activation: keep focus on the control
      const btn = event.target.closest('button');
      if (!btn || !root.contains(btn)) return;
      // Clicks inside a drawer keep focus inside that drawer — except the
      // drawer's own close button, which closes it: focus returns to the
      // neutral surface.
      if (btn.closest('.transcript-drawer, .memory-drawer, .settings-drawer, .jobs-drawer, .browser-overlay') && !btn.classList.contains('close-btn')) {
        return;
      }
      const drawerToggle = btn.getAttribute('data-drawer-toggle');
      if (drawerToggle) {
        const openSelector = drawerToggle === 'transcript'
          ? '.transcript-drawer.open'
          : drawerToggle === 'memory'
            ? '.memory-drawer.open'
            : drawerToggle === 'jobs'
              ? '.jobs-drawer.open'
              : '.settings-drawer.open';
        // Opening: the drawer takes focus (its own effect). Closing: return
        // focus to the neutral surface below.
        if (!root.querySelector(openSelector)) return;
      }
      const surface = consoleSurfaceRef.current;
      if (surface) surface.focus({ preventScroll: true });
    };
    root.addEventListener('click', onClick);
    return () => root.removeEventListener('click', onClick);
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
          timestamp: new Date().toISOString(),
          data: response.result.data || null
        };
        setMessages(prev => [...prev, axiomMsg]);
        setLatestReply(replyText);
        speakRef.current(replyText);
        setState('off');

        // Keep workspace status fresh (project/file changes made via voice
        // or typed commands, including the AI's file tools).
        if (response.result.data?.workspace || response.result.data?.workspaceWrites) {
          window.electronAPI.workspace.getState()
            .then(res => { if (res.success) setWorkspace(res.workspace); })
            .catch(() => {});
        }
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
    <div className="console-frame" ref={consoleFrameRef}>
      <header className="console-header">
        <h1>AXIOM</h1>
        {modelId && (
          <span className="model-indicator" title={`Connected model: ${modelId}`}>
            🤖 {modelId}
          </span>
        )}
        <button
          className={`workspace-chip ${workspace?.activeProject ? '' : 'workspace-chip--empty'}`}
          onClick={() => setSettingsOpen(true)}
          title={workspace?.configured
            ? `Workspace: ${workspace.root}${workspace.activeProject ? ` · Project: ${workspace.activeProject}` : ' · No active project'}`
            : 'No workspace folder selected — open Settings to choose one'}
        >
          📁 {workspace?.configured
            ? (workspace.activeProject || 'no project')
            : 'no workspace'}
        </button>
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
            data-drawer-toggle="transcript"
            onClick={() => setDrawerOpen(!drawerOpen)}
          >
            📜 {drawerOpen ? 'hide transcript' : 'transcript'}
          </button>
          <button 
            className="ctrl-btn" 
            data-drawer-toggle="memory"
            onClick={() => setMemoryOpen(!memoryOpen)}
            aria-pressed={memoryOpen}
            title="Open the memory panel"
          >
            🧠 {memoryOpen ? 'hide memory' : 'memory'}
          </button>
          <button
            className="ctrl-btn"
            onClick={() => setBrowserOpen(!browserOpen)}
            aria-pressed={browserOpen}
            title="Open the browser tab (sandboxed, public HTTPS pages only)"
          >
            🌐 {browserOpen ? 'hide browser' : 'browser'}
          </button>
          <button 
            className="ctrl-btn" 
            data-drawer-toggle="jobs"
            onClick={() => setJobsOpen(!jobsOpen)}
            aria-pressed={jobsOpen}
            title="Open the jobs panel (scheduled jobs and literature watch)"
          >
            🗓 {jobsOpen ? 'hide jobs' : 'jobs'}
          </button>
          <button 
            className="ctrl-btn" 
            data-drawer-toggle="settings"
            onClick={() => setSettingsOpen(!settingsOpen)}
            aria-pressed={settingsOpen}
            title="Open settings (workspace folder)"
          >
            ⚙️ {settingsOpen ? 'hide settings' : 'settings'}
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

      {browserOpen ? (
        /* Browser tab replaces the console surface. The guest page is a
           native view positioned over the panel's mount area by the main
           process; summaries route through the normal command pipeline so
           they land in the transcript. */
        <BrowserPanel
          isOpen={browserOpen}
          hidden={jobsOpen}
          onClose={() => setBrowserOpen(false)}
          onSummarize={() => handleCommand('summarize this page')}
        />
      ) : (
      <main
        ref={consoleSurfaceRef}
        tabIndex={-1}
        className={voice.listening ? 'console-main console-main--focus' : 'console-main'}
      >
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
      )}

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

      <SettingsDrawer
        isOpen={settingsOpen}
        workspace={workspace}
        onClose={() => setSettingsOpen(false)}
        onWorkspaceChange={setWorkspace}
      />

      <JobsPanel
        isOpen={jobsOpen}
        onClose={() => setJobsOpen(false)}
      />
    </div>
  );
}

export default App;