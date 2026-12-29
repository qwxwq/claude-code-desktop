import React, { useState } from 'react';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import type { ThinkingBlock } from '../types';

interface ThinkingCardProps {
  block: ThinkingBlock;
}

export const ThinkingCard: React.FC<ThinkingCardProps> = React.memo(({ block }) => {
  const [expanded, setExpanded] = useState(false);

  if (!block.text.trim() && block.done) {
    return null;
  }

  return (
    <div className={`thinking-card ${block.done ? 'is-done' : 'is-streaming'}`}>
      <button
        type="button"
        className="thinking-header"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="thinking-icon">
          <Brain size={14} />
        </span>
        <span className="thinking-title">
          {block.done ? '思考过程' : '正在思考…'}
        </span>
        {!block.done && <span className="pulse-dot" />}
        <span className="thinking-chevron">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {expanded && (
        <div className="thinking-body">
          {block.text || '…'}
        </div>
      )}
    </div>
  );
});

ThinkingCard.displayName = 'ThinkingCard';
