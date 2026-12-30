import React, { useEffect, useRef } from 'react';

function TranscriptDrawer({ isOpen, messages, onClose }) {
  const drawerRef = useRef(null);
  const lastMessageRef = useRef(null);

  useEffect(() => {
    if (isOpen && lastMessageRef.current) {
      lastMessageRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [isOpen, messages]);

  return (
    <aside 
      ref={drawerRef}
      className={`transcript-drawer ${isOpen ? 'open' : 'closed'}`}
    >
      <div className="drawer-header">
        <h3>Conversation Transcript</h3>
        <button className="close-btn" onClick={onClose}>✕</button>
      </div>
      
      <div className="drawer-content">
        {messages.length === 0 ? (
          <p className="empty-state">No messages yet. Start a conversation!</p>
        ) : (
          messages.map((msg, index) => (
            <div 
              key={msg.id} 
              ref={index === messages.length - 1 ? lastMessageRef : null}
              className={`message message-${msg.role}`}
            >
              <div className="message-header">
                <span className="message-role">{msg.role.toUpperCase()}</span>
                <span className="message-time">
                  {new Date(msg.timestamp).toLocaleTimeString()}
                </span>
              </div>
              <div className="message-text">{msg.text}</div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}

export default TranscriptDrawer;