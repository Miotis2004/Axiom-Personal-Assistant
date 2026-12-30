import React from 'react';

const STATE_LABELS = {
  off: 'OFFLINE',
  waiting: 'WAITING',
  'listening-for-command': 'LISTENING',
  processing: 'PROCESSING',
  speaking: 'SPEAKING'
};

function StatusRing({ state }) {
  const stateClass = `status-ring state-${state.replace(/-/g, '_')}`;
  
  return (
    <div className="status-ring-container">
      <svg 
        className={stateClass} 
        viewBox="0 0 280 280"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Outer ring */}
        <circle
          cx="140"
          cy="140"
          r="130"
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          opacity="0.3"
        />
        
        {/* Inner animated ring */}
        <circle
          cx="140"
          cy="140"
          r="110"
          fill="none"
          stroke="currentColor"
          strokeWidth="6"
          className="ring-pulse"
        />
        
        {/* Waveform visualization */}
        <g className="waveform">
          <path
            d="M 80 140 Q 90 120, 100 140 T 120 140 T 140 140 T 160 140 T 180 140 T 200 140"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
      </svg>
      
      <div className="state-labels">
        {Object.entries(STATE_LABELS).map(([key, label]) => (
          <span 
            key={key} 
            className={`state-label ${state === key ? 'active' : ''}`}
          >
            {label}
          </span>
        ))}
      </div>
    </div>
  );
}

export default StatusRing;