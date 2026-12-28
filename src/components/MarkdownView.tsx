import React, { useEffect, useId, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import { Check, Code2, Copy, FileText, FolderOpen, GitGraph } from 'lucide-react';

interface MarkdownViewProps {
  content: string;
}

const WINDOWS_PATH_RE =
  /([A-Za-z]:\\(?:[^\s"'`<>|*?()[\]{},;，。！？、：；]+(?:\\[^\s"'`<>|*?()[\]{},;，。！？、：；]+)+))/g;
const SINGLE_WINDOWS_PATH_RE =
  /^[A-Za-z]:\\(?:[^\s"'`<>|*?()[\]{},;，。！？、：；]+(?:\\[^\s"'`<>|*?()[\]{},;，。！？、：；]+)+)$/;

function cleanTrailingPunctuation(raw: string): { pathStr: string; trailing: string } {
  const m = raw.match(/^(.*?)([.,;:!?)}\]]+)$/);
  if (!m) return { pathStr: raw, trailing: '' };
  return { pathStr: m[1], trailing: m[2] };
}

function getPathBaseName(fullPath: string): string {
  const parts = fullPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || fullPath;
}

const EXECUTABLE_PATH_RE = /\.(exe|msi|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|scr|com|pif|hta|lnk|url|reg|cpl|msc|jar)$/i;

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
function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function MermaidBlock({ code }: { code: string }) {
  const reactId = useId().replace(/:/g, '');
  const [svgHtml, setSvgHtml] = useState<string>('');
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [themeKey, setThemeKey] = useState<string>(
    () => document.documentElement.getAttribute('data-theme') || 'dark'
  );

  useEffect(() => {
    const obs = new MutationObserver(() => {
      const next = document.documentElement.getAttribute('data-theme') || 'dark';
      setThemeKey(next);
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) return;

    const timer = window.setTimeout(async () => {
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        const isDark = themeKey !== 'light';
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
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
        const uniqueId = `mmd_${reactId}_${Date.now()}`;
        if (trimmed.length > 10000) return;
        const rendered = await mermaid.render(uniqueId, trimmed);
        if (!cancelled && rendered?.svg) {
          setSvgHtml(rendered.svg);
        }
      } catch {
        // Keep previous valid SVG or fallback to source during partial streaming
      }
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, reactId, themeKey]);

  const handleCopy = () => {
    navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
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
    navigator.clipboard?.writeText(rawText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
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

export const MarkdownView: React.FC<MarkdownViewProps> = React.memo(({ content }) => {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[
          [rehypeKatex, { strict: false, throwOnError: false }],
          [rehypeHighlight, { detect: true, ignoreMissing: true }],
        ]}
        components={{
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
          a({ href, children }) {
            return (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  if (href) {
                    window.desktopAPI?.openExternal(href);
                  }
                }}
              >
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

MarkdownView.displayName = 'MarkdownView';
