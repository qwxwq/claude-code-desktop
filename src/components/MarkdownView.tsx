import React, { useEffect, useId, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import type { PluggableList } from 'unified';
import 'katex/dist/katex.min.css';
import { Check, Code2, Copy, FileText, FolderOpen, GitGraph } from 'lucide-react';

interface MarkdownViewProps {
  content: string;
}

const WINDOWS_PATH_RE =
  /([A-Za-z]:\\(?:[^\s"'`<>|*?()[\]{},;，。！？、：；]+(?:\\[^\s"'`<>|*?()[\]{},;，。！？、：；]+)+))/g;
// Backticked inline code already bounds start/end, so allow internal single spaces, parentheses, and brackets
const SINGLE_WINDOWS_PATH_RE =
  /^[A-Za-z]:\\(?:[^"'`<>|*?\r\n\\]+\\)+[^"'`<>|*?\r\n\\]+$/;

function cleanTrailingPunctuation(raw: string): { pathStr: string; trailing: string } {
  const m = raw.match(/^(.*?)([.,;:!?)}\]]+)$/);
  if (!m) return { pathStr: raw, trailing: '' };
  return { pathStr: m[1], trailing: m[2] };
}

function getPathBaseName(fullPath: string): string {
  const parts = fullPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || fullPath;
}

const EXECUTABLE_PATH_RE =
  /\.(exe|msi|msp|msix|appx|bat|cmd|ps1|psm1|ps2|vbs|vbe|js|jse|wsf|wsh|msh|scr|com|pif|hta|chm|lnk|url|reg|cpl|msc|jar|py|pyw|inf|scf|appref-ms|application)$/i;

function LocalPathChip({ fullPath }: { fullPath: string }) {
  const isExec = EXECUTABLE_PATH_RE.test(fullPath);
  return (
    <span
      className="local-path-chip"
      title={isExec ? `可执行/脚本文件，点击在资源管理器中安全定位：${fullPath}` : `点击打开：${fullPath}`}
    >
      <button
        type="button"
        className="local-path-open"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (isExec) {
            void window.desktopAPI?.showItemInFolder(fullPath);
          } else {
            void window.desktopAPI?.openPath(fullPath);
          }
        }}
      >
        <FileText size={11.5} className="local-path-icon" />
        <span>{getPathBaseName(fullPath)}</span>
      </button>
      <button
        type="button"
        className="local-path-locate"
        title={`在资源管理器中定位：${fullPath}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void window.desktopAPI?.showItemInFolder(fullPath);
        }}
      >
        <FolderOpen size={11} />
      </button>
    </span>
  );
}

function renderTextWithLocalPaths(children: React.ReactNode): React.ReactNode {
  return React.Children.map(children, (child, idx) => {
    if (typeof child !== 'string') return child;
    if (!child.includes(':\\')) return child;

    const parts: React.ReactNode[] = [];
    let lastIndex = 0;
    WINDOWS_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WINDOWS_PATH_RE.exec(child)) !== null) {
      const start = match.index;
      if (start > lastIndex) {
        parts.push(child.slice(lastIndex, start));
      }
      const { pathStr, trailing } = cleanTrailingPunctuation(match[1]);
      if (pathStr.length >= 6 && pathStr.includes('\\')) {
        parts.push(<LocalPathChip key={`lp-${idx}-${start}`} fullPath={pathStr} />);
        if (trailing) parts.push(trailing);
      } else {
        parts.push(match[0]);
      }
      lastIndex = start + match[0].length;
    }
    if (parts.length === 0) return child;
    if (lastIndex < child.length) {
      parts.push(child.slice(lastIndex));
    }
    return <React.Fragment key={`frag-${idx}`}>{parts}</React.Fragment>;
  });
}

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let lastInitializedMermaidTheme = '';
const themeSubscribers = new Set<(theme: string) => void>();
let sharedThemeObserver: MutationObserver | null = null;

function subscribeDocumentTheme(cb: (theme: string) => void): () => void {
  themeSubscribers.add(cb);
  if (!sharedThemeObserver && typeof MutationObserver !== 'undefined') {
    sharedThemeObserver = new MutationObserver(() => {
      const next = document.documentElement.getAttribute('data-theme') || 'dark';
      for (const sub of themeSubscribers) sub(next);
    });
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
  return () => {
    themeSubscribers.delete(cb);
    if (themeSubscribers.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect();
      sharedThemeObserver = null;
    }
  };
}

function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function cleanupMermaidTempDom(uniqueId: string): void {
  try {
    document.getElementById(uniqueId)?.remove();
    document.getElementById(`d${uniqueId}`)?.remove();
  } catch {
    // ignore DOM cleanup failure
  }
}

function MermaidBlock({ code }: { code: string }) {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [themeKey, setThemeKey] = useState<string>(
    () => document.documentElement.getAttribute('data-theme') || 'dark'
  );

  useEffect(() => subscribeDocumentTheme(setThemeKey), []);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed || trimmed.length > 10000) return;

    const timer = window.setTimeout(async () => {
      const uniqueId = `mmd_${reactId}_${Date.now()}`;
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        const isDark = themeKey !== 'light';
        const targetTheme = isDark ? 'dark' : 'light';
        if (lastInitializedMermaidTheme !== targetTheme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            suppressErrorRendering: true,
            theme: isDark ? 'dark' : 'default',
            themeVariables: isDark
              ? {
                  primaryColor: '#2D2B28',
                  primaryBorderColor: '#E08A6D',
                  primaryTextColor: '#ECE9E2',
                  lineColor: '#A8A49B',
                  secondaryColor: '#23211E',
                  tertiaryColor: '#1F1E1C',
                }
              : {
                  primaryColor: '#FAF9F6',
                  primaryBorderColor: '#B5573A',
                  primaryTextColor: '#26241F',
                  lineColor: '#66625A',
                },
          });
          lastInitializedMermaidTheme = targetTheme;
        }
        const valid = await mermaid.parse(trimmed, { suppressErrors: true });
        if (!valid || cancelled) return;
        const rendered = await mermaid.render(uniqueId, trimmed);
        if (!cancelled && rendered?.svg) {
          setSvgHtml(rendered.svg);
        }
      } catch {
        // Keep previous valid SVG or fallback to source during partial streaming
      } finally {
        cleanupMermaidTempDom(uniqueId);
      }
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, reactId, themeKey]);

  const handleCopy = () => {
    navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };

  return (
    <div className="md-code-wrap mermaid-wrap">
      <div className="md-code-header">
        <span className="md-code-lang">
          <GitGraph size={12} style={{ marginRight: 5, verticalAlign: '-2px' }} />
          mermaid
        </span>
        <div className="md-code-actions">
          {svgHtml && (
            <button
              type="button"
              className="md-copy-btn"
              onClick={() => setShowSource((v) => !v)}
              title={showSource ? '切换图表视图' : '查看 Mermaid 源码'}
            >
              {showSource ? <GitGraph size={12} /> : <Code2 size={12} />}
              <span>{showSource ? '图表' : '源码'}</span>
            </button>
          )}
          <button type="button" className="md-copy-btn" onClick={handleCopy} title="复制源码">
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {svgHtml && !showSource ? (
        <div
          className="mermaid-canvas"
          onClick={(e) => {
            const anchor = (e.target as Element | null)?.closest?.('a');
            if (anchor) {
              e.preventDefault();
              const href =
                anchor.getAttribute('href') || anchor.getAttribute('xlink:href') || '';
              if (href && /^https?:\/\//i.test(href)) {
                void window.desktopAPI?.openExternal(href);
              }
            }
          }}
          dangerouslySetInnerHTML={{ __html: svgHtml }}
        />
      ) : (
        <pre className="md-pre">
          <code className="language-mermaid">{code}</code>
        </pre>
      )}
    </div>
  );
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const match = /language-([\w-]+)/.exec(className || '');
  const lang = match ? match[1].toLowerCase() : '';
  const rawText = extractNodeText(children).replace(/\n$/, '');

  if (lang === 'mermaid') {
    return <MermaidBlock code={rawText} />;
  }

  const handleCopy = () => {
    navigator.clipboard
      ?.writeText(rawText)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };

  return (
    <div className="md-code-wrap">
      <div className="md-code-header">
        <span className="md-code-lang">{lang || 'code'}</span>
        <button type="button" className="md-copy-btn" onClick={handleCopy} title="复制代码">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

// Hoisted static plugin & component maps: avoids remounting subtrees and 190-grammar auto-detect freezes during streaming
const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: PluggableList = [
  [rehypeKatex, { strict: false, throwOnError: false }],
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
];

const MD_COMPONENTS: Components = {
  pre({ children }) {
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(children)) {
      return (
        <CodeBlock className={children.props.className}>
          {children.props.children}
        </CodeBlock>
      );
    }
    return <pre className="md-pre">{children}</pre>;
  },
  code({ className, children, ...rest }) {
    const text = typeof children === 'string' ? children.trim() : '';
    if (!className && text && SINGLE_WINDOWS_PATH_RE.test(text)) {
      return <LocalPathChip fullPath={text} />;
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  },
  p({ children }) {
    return <p>{renderTextWithLocalPaths(children)}</p>;
  },
  li({ children }) {
    return <li>{renderTextWithLocalPaths(children)}</li>;
  },
  td({ children }) {
    return <td>{renderTextWithLocalPaths(children)}</td>;
  },
  th({ children }) {
    return <th>{renderTextWithLocalPaths(children)}</th>;
  },
  blockquote({ children }) {
    return <blockquote>{renderTextWithLocalPaths(children)}</blockquote>;
  },
  table({ children }) {
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
  a({ href, children }) {
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href) {
            void window.desktopAPI?.openExternal(href);
          }
        }}
      >
        {children}
      </a>
    );
  },
};

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(({ content }) => {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={MD_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

MarkdownView.displayName = 'MarkdownView';
