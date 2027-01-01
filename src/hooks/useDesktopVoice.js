import { useEffect, useRef, useState } from 'react';

export default function useDesktopVoice(onCommand) {
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState('off');
  const [voiceError, setVoiceError] = useState('');
  const [muted, setMuted] = useState(() => localStorage.getItem('axiom.desktop.muted') === 'true');
  // Hold-to-dictate UI state: null | 'recording' | 'limit' | 'transcribing'
  const [dictation, setDictation] = useState(null);
  const command = useRef(onCommand);
  command.current = onCommand;
  const enabled = useRef(false);
  const wakeTimeout = useRef(null);
  const utterance = useRef(null);
  const ignoreUntil = useRef(0);
  // Hold session spans start -> hold-result/cancel; `holding` tracks the
  // physical space hold (released before the transcript arrives).
  const holdSession = useRef(false);
  const holding = useRef(false);
  const endRequested = useRef(false);

  function resetWake() {
    clearTimeout(wakeTimeout.current);
    wakeTimeout.current = null;
  }

  async function setEnabled(value) {
    resetWake();
    enabled.current = value;
    setListening(value);
    setVoiceError('');
    setStatus('off');
    try {
      await window.electronAPI.setSpeechRecognition(value);
    } catch (error) {
      enabled.current = false;
      setListening(false);
      setVoiceError(error.message);
    }
  }

  function stopSpeaking() {
    if (!utterance.current) return;
    utterance.current = null;
    ignoreUntil.current = Date.now() + 800;
    if (window.electronAPI.nativeSpeech) window.electronAPI.stopSpeech().catch(() => {});
    else window.speechSynthesis?.cancel();
    setStatus(enabled.current ? 'waiting' : 'off');
  }

  function speak(text) {
    if (muted || !text) return;
    // AXIOM's own voice must never enter a hold-to-dictate recording.
    if (holdSession.current) return;
    stopSpeaking();
    resetWake();
    const plainText = text.replace(/[*`]/g, '').trim();
    if (!plainText) return;
    const native = window.electronAPI.nativeSpeech;
    if (!native && (!window.speechSynthesis || !window.SpeechSynthesisUtterance)) {
      setVoiceError('Speech output is unavailable.');
      return;
    }
    const next = native ? {} : new SpeechSynthesisUtterance(plainText);
    utterance.current = next;
    setStatus('speaking');
    const finish = () => {
      if (utterance.current !== next) return;
      utterance.current = null;
      ignoreUntil.current = Date.now() + 800;
      setStatus(enabled.current ? 'waiting' : 'off');
    };
    if (native) {
      const selectedVoice = localStorage.getItem('axiom.desktop.voice') || 'windows';
      setVoiceError('');
      window.electronAPI.speakText(plainText, selectedVoice).then(async (ok) => {
        if (utterance.current !== next) return;
        if (!ok && selectedVoice !== 'windows') {
          setVoiceError('Kokoro could not speak. Trying the Windows default voice.');
          ok = await window.electronAPI.speakText(plainText, 'windows');
        }
        if (utterance.current !== next) return;
        if (!ok) setVoiceError('Windows speech output failed.');
        finish();
      }).catch((error) => {
        if (utterance.current !== next) return;
        setVoiceError(error.message);
        finish();
      });
      return;
    }
    next.onend = finish;
    next.onerror = (event) => {
      if (utterance.current !== next) return;
      setVoiceError('Speech output failed: ' + event.error);
      finish();
    };
    window.speechSynthesis.speak(next);
  }

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    localStorage.setItem('axiom.desktop.muted', String(next));
    if (next) stopSpeaking();
  }

  // ------------------------------------------------------------ dictation

  async function startDictation() {
    if (holdSession.current) return;
    const api = window.electronAPI;
    // Keep AXIOM's own speech out of the recording, and make sure a pending
    // wake-word window cannot interfere with the hold.
    stopSpeaking();
    resetWake();
    holdSession.current = true;
    holding.current = true;
    setDictation('recording');
    try {
      const result = await api.dictateStart();
      if (!result || !result.success) {
        throw new Error((result && result.error) || 'Dictation could not start.');
      }
      // The key may have been released while the worker was starting.
      if (endRequested.current) {
        endRequested.current = false;
        endDictation();
      }
    } catch (error) {
      holdSession.current = false;
      holding.current = false;
      setDictation(null);
      setVoiceError(error.message);
    }
  }

  function endDictation() {
    if (!holding.current) {
      endRequested.current = true;
      return;
    }
    holding.current = false;
    endRequested.current = false;
    setDictation('transcribing');
    const fail = (message) => {
      // Finalizing the recording failed (e.g. the worker stopped): surface
      // the error instead of silently dropping it, and end the session so
      // the UI and worker state recover.
      if (holdSession.current) {
        holdSession.current = false;
        window.electronAPI.dictateFinished();
      }
      setDictation(null);
      setVoiceError(`Dictation failed: ${message}`);
    };
    Promise.resolve()
      .then(() => window.electronAPI.dictateEnd())
      .then((result) => {
        if (!result || result.ok !== true) {
          fail((result && result.error) || 'the recording could not be finalized.');
        }
      })
      .catch((error) => fail(error.message));
  }

  function cancelDictation() {
    if (!holdSession.current) return;
    holdSession.current = false;
    holding.current = false;
    endRequested.current = false;
    setDictation(null);
    window.electronAPI.dictateCancel().catch(() => {});
    window.electronAPI.dictateFinished();
  }

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.dictateStart) return;
    // Space is only captured when focus is outside text fields, editable
    // elements and interactive controls, so normal typing stays intact.
    const isInteractive = (el) =>
      !!el?.closest?.(
        'input, textarea, select, button, a[href], [contenteditable="true"], [contenteditable=""],' +
        '[role="button"], [role="textbox"], [role="combobox"], [role="switch"], [role="checkbox"], [role="menuitem"]'
      );
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && holdSession.current) {
        event.preventDefault();
        cancelDictation();
        return;
      }
      if (event.code !== 'Space') return;
      if (event.repeat) return; // ignore key-repeat
      if (isInteractive(event.target)) return;
      event.preventDefault();
      startDictation();
    };
    const onKeyUp = (event) => {
      if (event.code !== 'Space') return;
      if (holding.current || endRequested.current) endDictation();
    };
    // Loss of window focus cancels the recording.
    const onBlur = () => cancelDictation();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onSpeechRecognition) return;
    const unsubscribe = api.onSpeechRecognition(({ kind, text }) => {
      // Hold-to-dictate events are handled regardless of wake-listening state.
      if (kind === 'hold-result') {
        if (!holdSession.current) return;
        holdSession.current = false;
        holding.current = false;
        setDictation(null);
        api.dictateFinished();
        const spoken = String(text || '').trim();
        // Empty recordings submit nothing; otherwise submit exactly once
        // through the normal command path.
        if (spoken) command.current(spoken);
        return;
      }
      if (kind === 'hold-limit') {
        if (holding.current) setDictation('limit');
        return;
      }
      if (kind === 'hold-cancelled') {
        holdSession.current = false;
        holding.current = false;
        setDictation(null);
        return;
      }
      if (kind === 'error' && holdSession.current) {
        holdSession.current = false;
        holding.current = false;
        api.dictateFinished();
        setDictation(null);
        setVoiceError(`Dictation failed: ${text}`);
        return;
      }
      if (kind === 'listening-lost') {
        // Main process could not restore wake listening after worker failures.
        enabled.current = false;
        resetWake();
        setListening(false);
        setStatus('off');
        setVoiceError(text);
        return;
      }
      // Wake-word detection is suspended during a hold: ignore its traffic.
      if (holdSession.current) return;
      if (!enabled.current) return;
      if (kind === 'error') {
        enabled.current = false;
        resetWake();
        setListening(false);
        setStatus('off');
        setVoiceError(text);
        return;
      }
      if (kind === 'ready') {
        setStatus(utterance.current ? 'speaking' : 'waiting');
        return;
      }
      if (kind !== 'result' || utterance.current || Date.now() < ignoreUntil.current) return;
      const spoken = text.trim();
      const wake = /^(?:hey[ ,]+)?(?:axiom|jenna)\b[\s,.:!?-]*/i.exec(spoken);
      if (!wake && !wakeTimeout.current) return;
      const input = wake ? spoken.slice(wake[0].length).trim() : spoken;
      resetWake();
      if (!input) {
        setStatus('listening');
        wakeTimeout.current = setTimeout(() => {
          wakeTimeout.current = null;
          setStatus('waiting');
        }, 5000);
        return;
      }
      setStatus('waiting');
      command.current(input);
    });
    const unsubscribeTray = api.onToggleListening(setEnabled);
    return () => {
      unsubscribe();
      unsubscribeTray();
      resetWake();
      enabled.current = false;
      api.setSpeechRecognition(false).catch(() => {});
      if (utterance.current && api.nativeSpeech) api.stopSpeech().catch(() => {});
      else if (utterance.current) window.speechSynthesis?.cancel();
    };
  }, []);

  return { listening, status, muted, voiceError, dictation, setEnabled, speak, stopSpeaking, toggleMute };
}
