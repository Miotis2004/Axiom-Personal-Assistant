import React from 'react';

function Captions({ currentUtterance, latestReply, onReadFullReply }) {
  if (!currentUtterance && !latestReply) return null;

  const isLongReply = latestReply && (latestReply.length > 280 || latestReply.split('\n').length > 4);
  
  return (
    <div className="captions-section">
      {currentUtterance && (
        <div className="caption caption-current">
          <span className="caption-label you">YOU</span>
          <p>{currentUtterance}</p>
        </div>
      )}
      
      {latestReply && (
        <div className={`caption caption-reply ${isLongReply ? 'preview-mode' : ''}`}>
          <span className="caption-label axiom">AXIOM</span>
          <div className="reply-content">
            <p style={{ whiteSpace: 'pre-wrap' }}>{latestReply}</p>
            {isLongReply && onReadFullReply && (
              <button className="read-full-btn" onClick={onReadFullReply}>
                Read full reply →
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default Captions;