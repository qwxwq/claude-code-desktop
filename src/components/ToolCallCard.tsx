import React, { useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clipboard,
  ExternalLink,
  FileCode2,
  FilePenLine,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  FolderSearch,
  Globe,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Presentation,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { ToolUseBlock } from '../types';

interface ToolCallCardProps {
  block: ToolUseBlock;
}

function getBaseName(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || filePath;
}

function extractSavedFilePath(input: Record<string, unknown>, resultText: string): string {
  const pathMatch = resultText.match(/路径：([^\r\n]+)/);
  if (pathMatch && pathMatch[1]) {
    return pathMatch[1].trim();
  }
  for (const key of ['output_path', 'file_path', 'image_path', 'path']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim() && (val.includes('\\') || val.includes('/'))) {
      return val.trim();
    }
  }
  return '';
}

function getToolPresentation(name: string, input: Record<string, unknown>) {
  const lower = name.toLowerCase();
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '');

  if (lower === 'read' || lower.includes('read_file')) {
    const file = str('file_path') || str('path');
    const isImg = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(file);
    return {
      icon: isImg ? <ImageIcon size={14} /> : <FileCode2 size={14} />,
      label: isImg ? '查看图片' : '读取文件',
      summary: file ? getBaseName(file) : '',
    };
  }

  if (lower === 'toolsearch') {
    const q = str('query').replace(/^select:/i, '');
    return {
      icon: <Wrench size={14} />,
      label: '加载原生工具',
      summary: q,
    };
  }

  if (lower === 'edit' || lower === 'multiedit' || lower === 'write' || lower.includes('edit_file')) {
    const file = str('file_path') || str('path');
    return {
      icon: <FilePenLine size={14} />,
      label: lower === 'write' ? '写入文件' : '编辑文件',
      summary: file ? getBaseName(file) : '',
    };
  }

  if (lower === 'bash' || lower === 'powershell' || lower.includes('command')) {
    const cmd = str('command') || str('cmd');
    const firstLine = cmd.split(/\r?\n/)[0] || '';
    return {
      icon: <Terminal size={14} />,
      label: '运行命令',
      summary: firstLine.length > 68 ? `${firstLine.slice(0, 68)}…` : firstLine,
    };
  }

  if (lower === 'glob') {
    return {
      icon: <FolderSearch size={14} />,
      label: '查找文件',
      summary: str('pattern'),
    };
  }

  if (lower === 'grep') {
    return {
      icon: <Search size={14} />,
      label: '搜索代码',
      summary: str('pattern'),
    };
  }

  if (lower.includes('export_pdf')) {
    const title = str('title') || str('output_path');
    return {
      icon: <FileText size={14} />,
      label: '导出 PDF',
      summary: title,
    };
  }

  if (lower.includes('export_docx')) {
    const title = str('title') || str('output_path');
    return {
      icon: <FileText size={14} />,
      label: '导出 Word 文档',
      summary: title,
    };
  }

  if (lower.includes('export_excel')) {
    const title = str('title') || str('output_path');
    return {
      icon: <FileSpreadsheet size={14} />,
      label: '导出 Excel 表格',
      summary: title,
    };
  }

  if (lower.includes('export_pptx')) {
    const title = str('title') || str('output_path');
    return {
      icon: <Presentation size={14} />,
      label: '导出 PPT 演示文稿',
      summary: title,
    };
  }

  if (lower.includes('capture_screen')) {
    return {
      icon: <Camera size={14} />,
      label: '截取桌面屏幕',
      summary: input.all_monitors ? '全显示器原生画面' : '主显示器原生画面',
    };
  }

  if (lower.includes('system_diagnostics')) {
    const port = typeof input.port === 'number' ? `端口 ${input.port}` : str('focus') || '系统概览';
    return {
      icon: <Activity size={14} />,
      label: '本机状态诊断',
      summary: port,
    };
  }

  if (lower.includes('send_notification')) {
    return {
      icon: <Bell size={14} />,
      label: '发送桌面通知',
      summary: str('title'),
    };
  }

  if (lower.includes('read_document')) {
    const file = str('file_path') || str('path');
    return {
      icon: <FileText size={14} />,
      label: '解析文档',
      summary: file ? getBaseName(file) : '',
    };
  }

  if (lower.includes('ocr_image')) {
    const file = str('image_path') || str('path');
    return {
      icon: <ImageIcon size={14} />,
      label: 'OCR 识图',
      summary: file ? getBaseName(file) : '',
    };
  }

  if (lower.includes('read_clipboard') || lower.includes('write_clipboard')) {
    return {
      icon: <Clipboard size={14} />,
      label: lower.includes('read_clipboard') ? '读取剪贴板' : '写入剪贴板',
      summary: '',
    };
  }

  if (
    lower === 'websearch' ||
    lower === 'webfetch' ||
    lower.includes('web_search') ||
    lower.includes('fetch_webpage')
  ) {
    const isSearch = lower === 'websearch' || lower.includes('web_search');
    return {
      icon: <Globe size={14} />,
      label: isSearch ? '联网搜索' : '读取网页',
      summary: str('query') || str('url'),
    };
  }

  if (lower === 'todowrite' || lower === 'taskcreate' || lower === 'taskupdate') {
    return {
      icon: <ListChecks size={14} />,
      label: '更新任务清单',
      summary: str('subject') || '',
    };
  }

  const firstVal = Object.values(input).find((v) => typeof v === 'string' && v.trim()) as
    | string
    | undefined;
  return {
    icon: <Wrench size={14} />,
    label: name.replace(/^mcp__[^_]+__/, ''),
    summary: firstVal ? (firstVal.length > 60 ? `${firstVal.slice(0, 60)}…` : firstVal) : '',
  };
}

export const ToolCallCard: React.FC<ToolCallCardProps> = ({ block }) => {
  const [expanded, setExpanded] = useState(false);
  const [showFullResult, setShowFullResult] = useState(false);

  const pres = getToolPresentation(block.name, block.input || {});
  const isEditDiff =
    (block.name === 'Edit' || block.name.toLowerCase() === 'edit') &&
    typeof block.input?.old_string === 'string' &&
    typeof block.input?.new_string === 'string';

  const resultText = block.result || '';
  const isResultLong = resultText.length > 2200;
  const displayResult =
    isResultLong && !showFullResult ? `${resultText.slice(0, 2200)}\n… (已截断)` : resultText;

  const actionablePath =
    block.status === 'done' && !block.isError
      ? extractSavedFilePath(block.input || {}, resultText)
      : '';
  const isExportTool = /export_(pdf|docx|excel|pptx)|write/i.test(block.name);

  return (
    <div className={`tool-card status-${block.status}`}>
      <div className="tool-card-header-row">
        <button
          type="button"
          className="tool-card-header"
          onClick={() => setExpanded((v) => !v)}
        >
          <span className="tool-status-icon">
            {block.status === 'running' && <Loader2 size={14} className="spin" />}
            {block.status === 'done' && <CheckCircle2 size={14} className="text-ok" />}
            {block.status === 'error' && <AlertCircle size={14} className="text-err" />}
            {block.status === 'unconfirmed' && <AlertTriangle size={14} className="text-warn" />}
          </span>
          <span className="tool-kind-icon">{pres.icon}</span>
          <span className="tool-label">
            {pres.label}
            {block.status === 'unconfirmed' && <span className="tool-unconfirmed-tag">未确认</span>}
          </span>
          {pres.summary && <span className="tool-summary">{pres.summary}</span>}
          <span className="tool-chevron">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </button>

        {actionablePath && (
          <div className="tool-quick-actions">
            {isExportTool && (
              <button
                type="button"
                className="tool-file-btn"
                title={`直接打开：${actionablePath}`}
                onClick={() => window.desktopAPI?.openPath(actionablePath)}
              >
                <ExternalLink size={12} />
                <span>打开</span>
              </button>
            )}
            <button
              type="button"
              className="tool-file-btn"
              title={`在资源管理器中定位：${actionablePath}`}
              onClick={() => window.desktopAPI?.showItemInFolder(actionablePath)}
            >
              <FolderOpen size={12} />
              <span>定位</span>
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="tool-card-body">
          {isEditDiff ? (
            <div className="tool-section">
              <div className="tool-section-title">
                修改对比 {typeof block.input.file_path === 'string' ? `· ${block.input.file_path}` : ''}
              </div>
              <div className="diff-box">
                {(block.input.old_string as string).split('\n').map((line, i) => (
                  <div key={`old-${i}`} className="diff-line diff-del">
                    <span className="diff-sign">-</span>
                    <span>{line}</span>
                  </div>
                ))}
                {(block.input.new_string as string).split('\n').map((line, i) => (
                  <div key={`new-${i}`} className="diff-line diff-add">
                    <span className="diff-sign">+</span>
                    <span>{line}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="tool-section">
              <div className="tool-section-title">调用参数 ({block.name})</div>
              <pre className="tool-pre">
                {Object.keys(block.input || {}).length > 0
                  ? JSON.stringify(block.input, null, 2)
                  : block.rawInputJson || '{}'}
              </pre>
            </div>
          )}

          {resultText && (
            <div className="tool-section">
              <div className="tool-section-title">
                {block.isError ? '错误输出' : '执行结果'}
              </div>
              <pre className={`tool-pre ${block.isError ? 'is-error' : ''}`}>
                {displayResult}
              </pre>
              {isResultLong && (
                <button
                  type="button"
                  className="text-link-btn"
                  onClick={() => setShowFullResult((v) => !v)}
                >
                  {showFullResult ? '收起输出' : `展开全部 (${resultText.length} 字符)`}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
