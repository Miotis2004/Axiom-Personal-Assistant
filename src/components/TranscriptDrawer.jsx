import React, { useEffect, useRef } from 'react';

function TranscriptDrawer({ isOpen, messages, onClose }) {
  const drawerRef = useRef(null);
  const lastMessageRef = useRef(null);

  useEffect(() => {
    if (isOpen && lastMessageRef.current) {
      lastMessageRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [isOpen, messages]);

  // Keep focus inside the drawer while it is open (the button that opened it
  // hands focus over here). tabIndex="-1" makes the aside focusable without
  // entering the Tab order.
  useEffect(() => {
    if (isOpen) drawerRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  return (
    <aside 
      ref={drawerRef}
      tabIndex={-1}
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
              {msg.data?.workspaceWrites?.length > 0 && (
                <div className="file-controls">
                  {msg.data.workspaceWrites.map((f, i) => (
                    <div key={`${f.path}-${i}`} className="file-control-row" title={f.absolutePath}>
                      <span className="file-control-name">
                        {f.created ? '📄 created' : '💾 saved'} {f.path}
                      </span>
                      <button
                        className="btn small ghost"
                        onClick={() => window.electronAPI.workspace.openFile(f.path)}
                      >
                        Open File
                      </button>
                      <button
                        className="btn small ghost"
                        onClick={() => window.electronAPI.workspace.showInFolder(f.path)}
                      >
                        Show in Folder
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </aside>
  );
}

export default TranscriptDrawer;