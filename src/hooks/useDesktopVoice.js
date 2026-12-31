import { useEffect, useRef, useState } from 'react';

export default function useDesktopVoice(onCommand) {
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState('off');
  const [voiceError, setVoiceError] = useState('');
  const [muted, setMuted] = useState(() => localStorage.getItem('axiom.desktop.muted') === 'true');
  const command = useRef(onCommand);
  command.current = onCommand;
  const enabled = useRef(false);
  const wakeTimeout = useRef(null);
  const utterance = useRef(null);
  const ignoreUntil = useRef(0);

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

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onSpeechRecognition) return;
    const unsubscribe = api.onSpeechRecognition(({ kind, text }) => {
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
      const wake = /^(?:hey[ ,]+)?axiom\b[\s,.:!?-]*/i.exec(spoken);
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

  return { listening, status, muted, voiceError, setEnabled, speak, stopSpeaking, toggleMute };
}
