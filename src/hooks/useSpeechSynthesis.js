import { useState, useEffect, useRef, useCallback } from 'react';

/**
 * Hook for text-to-speech using Web Speech API with optional Kokoro fallback.
 */
export function useSpeechSynthesis(options = {}) {
  const {
    engine = 'browser', // 'browser' or 'kokoro'
    voiceURI = null,
    rate = 1.02,
    onStateChange = () => {}
  } = options;

  const [isSpeaking, setIsSpeaking] = useState(false);
  const [currentText, setCurrentText] = useState('');
  const [lastError, setLastError] = useState(null);
  
  const utteranceRef = useRef(null);
  const audioRef = useRef(null);
  const abortControllerRef = useRef(null);

  // Get available voices (browser only)
  const [availableVoices, setAvailableVoices] = useState([]);
  
  useEffect(() => {
    if (!window.speechSynthesis) return;
    
    const loadVoices = () => {
      const voices = window.speechSynthesis.getVoices();
      setAvailableVoices(voices);
    };
    
    loadVoices();
    window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
    
    return () => {
      window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
    };
  }, []);

  const speakBrowser = useCallback((text) => {
    if (!window.speechSynthesis) {
      setLastError('Speech synthesis not available');
      return;
    }

    // Cancel any ongoing speech
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = rate;
    
    // Use selected voice if available
    if (voiceURI) {
      const voice = availableVoices.find(v => v.voiceURI === voiceURI);
      if (voice) {
        utterance.voice = voice;
      }
    }

    utterance.onstart = () => {
      setIsSpeaking(true);
      setCurrentText(text);
      setLastError(null);
      onStateChange('speaking');
    };

    utterance.onend = () => {
      setIsSpeaking(false);
      setCurrentText('');
      utteranceRef.current = null;
      onStateChange('idle');
    };

    utterance.onerror = (event) => {
      console.error('Speech synthesis error:', event);
      setLastError(event.error);
      setIsSpeaking(false);
      setCurrentText('');
      onStateChange('error');
    };

    utteranceRef.current = utterance;
    
    try {
      window.speechSynthesis.speak(utterance);
    } catch (e) {
      setLastError(e.message);
      setIsSpeaking(false);
    }
  }, [voiceURI, rate, availableVoices, onStateChange]);

  const speakKokoro = useCallback(async (text) => {
    // Cancel any ongoing playback
    stop();

    try {
      abortControllerRef.current = new AbortController();
      
      const response = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voice: 'af_heart' }),
        signal: abortControllerRef.current.signal
      });

      if (!response.ok) {
        throw new Error(`Kokoro synthesis failed: ${response.status}`);
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      
      const audio = new Audio(url);
      audioRef.current = audio;

      audio.onloadeddata = () => {
        setIsSpeaking(true);
        setCurrentText(text);
        setLastError(null);
        onStateChange('speaking');
      };

      audio.onended = () => {
        URL.revokeObjectURL(url);
        audioRef.current = null;
        abortControllerRef.current = null;
        setIsSpeaking(false);
        setCurrentText('');
        onStateChange('idle');
      };

      audio.onerror = () => {
        URL.revokeObjectURL(url);
        audioRef.current = null;
        abortControllerRef.current = null;
        setLastError('Audio playback failed');
        setIsSpeaking(false);
        onStateChange('error');
      };

      await audio.play();
      
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.error('Kokoro TTS error:', e);
        setLastError(e.message);
        setIsSpeaking(false);
        onStateChange('error');
      }
    }
  }, [onStateChange]);

  const speak = useCallback((text) => {
    if (!text || typeof text !== 'string') return;

    if (engine === 'kokoro') {
      speakKokoro(text);
    } else {
      speakBrowser(text);
    }
  }, [engine, speakBrowser, speakKokoro]);

  const stop = useCallback(() => {
    // Stop browser TTS
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch (e) {
        // Ignore
      }
    }

    // Stop Kokoro audio
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }

    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }

    setIsSpeaking(false);
    setCurrentText('');
    onStateChange('idle');
  }, [onStateChange]);

  return {
    isSpeaking,
    currentText,
    lastError,
    availableVoices,
    speak,
    stop
  };
}

export default useSpeechSynthesis;