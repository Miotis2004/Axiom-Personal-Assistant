import { useState, useEffect, useRef, useCallback } from 'react';

/**
 * Hook for wake-word voice recognition using Web Speech API.
 * 
 * LIMITATION: This hook uses the browser's SpeechRecognition API, which stops
 * when the window is hidden or minimized. For true background listening, a native
 * solution would be required (see ELECTRON_MIGRATION.md).
 * 
 * Current behavior: Recognition works when window is visible. When hidden via tray,
 * recognition pauses and resumes when window is shown again.
 */
export function useVoiceRecognition(options = {}) {
  const {
    onWakeWord = () => {},
    onCommand = () => {},
    onError = () => {},
    enabled = false
  } = options;

  const [isListening, setIsListening] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [lastError, setLastError] = useState(null);
  
  const recognitionRef = useRef(null);
  const wakeWordDetectedRef = useRef(false);
  const accumulatedFinalsRef = useRef([]);
  const pauseTimeoutRef = useRef(null);

  // Initialize speech recognition
  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    
    if (!SpeechRecognition) {
      setLastError('Speech Recognition not supported in this browser');
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = () => {
      setIsListening(true);
      setLastError(null);
    };

    recognition.onend = () => {
      setIsListening(false);
      
      // Auto-restart if still enabled (browser may stop after silence)
      if (enabled && !wakeWordDetectedRef.current) {
        setTimeout(() => {
          try {
            recognition.start();
          } catch (e) {
            console.error('Failed to restart recognition:', e);
          }
        }, 500);
      }
    };

    recognition.onerror = (event) => {
      console.error('Speech recognition error:', event.error);
      setLastError(event.error);
      onError(event.error);
      
      // Don't auto-restart on permission errors
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setIsListening(false);
      }
    };

    recognition.onresult = (event) => {
      let interim = '';
      
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0].transcript.trim();
        
        if (result.isFinal) {
          // Final result — check for wake word and process command
          handleFinalResult(transcript);
        } else {
          // Interim result — show as preview
          interim += transcript + ' ';
        }
      }
      
      setInterimTranscript(interim.trim());
    };

    recognitionRef.current = recognition;

    return () => {
      if (recognition) {
        try {
          recognition.stop();
        } catch (e) {
          // Ignore errors on cleanup
        }
      }
    };
  }, []); // Only run once on mount

  // Start/stop based on enabled prop
  useEffect(() => {
    if (!recognitionRef.current) return;

    if (enabled && !isListening) {
      try {
        recognitionRef.current.start();
      } catch (e) {
        console.error('Failed to start recognition:', e);
        setLastError(e.message);
      }
    } else if (!enabled && isListening) {
      try {
        recognitionRef.current.stop();
      } catch (e) {
        // Ignore errors on stop
      }
    }
  }, [enabled]);

  const handleFinalResult = useCallback((transcript) => {
    const lowerTranscript = transcript.toLowerCase();
    
    // Check for wake words
    const wakePhrases = ['axiom', 'hey axiom'];
    const hasWakeWord = wakePhrases.some(phrase => 
      lowerTranscript.includes(phrase)
    );

    if (hasWakeWord) {
      wakeWordDetectedRef.current = true;
      onWakeWord();
      
      // Strip wake word from transcript
      let commandText = transcript;
      wakePhrases.forEach(phrase => {
        const regex = new RegExp(phrase, 'i');
        commandText = commandText.replace(regex, '').trim();
      });
      
      // If there's remaining text after wake word, treat as command
      if (commandText) {
        onCommand(commandText);
        wakeWordDetectedRef.current = false;
      } else {
        // Wait for next utterance (two-part activation)
        setTimeout(() => {
          wakeWordDetectedRef.current = false;
        }, 1500); // 1.5 second window for command
      }
      
    } else if (wakeWordDetectedRef.current) {
      // We're in the "waiting for command" state after wake word
      onCommand(transcript);
      wakeWordDetectedRef.current = false;
    }
    
    // Add to accumulated finals for debugging
    accumulatedFinalsRef.current.push({
      text: transcript,
      timestamp: Date.now()
    });
    
    // Keep only last 10
    if (accumulatedFinalsRef.current.length > 10) {
      accumulatedFinalsRef.current.shift();
    }
    
  }, [onWakeWord, onCommand]);

  const stop = useCallback(() => {
    if (recognitionRef.current && isListening) {
      try {
        recognitionRef.current.stop();
      } catch (e) {
        console.error('Failed to stop recognition:', e);
      }
    }
  }, [isListening]);

  const start = useCallback(() => {
    if (recognitionRef.current && !isListening) {
      try {
        recognitionRef.current.start();
      } catch (e) {
        console.error('Failed to start recognition:', e);
        setLastError(e.message);
      }
    }
  }, [isListening]);

  return {
    isListening,
    interimTranscript,
    lastError,
    start,
    stop
  };
}

export default useVoiceRecognition;