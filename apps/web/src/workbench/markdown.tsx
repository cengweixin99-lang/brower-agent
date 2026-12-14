import { Fragment, type ReactNode, useState } from "react";
import { type InlineToken, type MarkdownBlock, parseMarkdown } from "./markdown-parser.ts";

function tokenText(tokens: InlineToken[]): string {
  return tokens
    .map((token) => {
      if (token.type === "text" || token.type === "code") return token.value;
      if (token.type === "link") return `${token.label}(${token.href})`;
      return tokenText(token.children);
    })
    .join("");
}

function makeKeyGen(prefix: string) {
  const seen = new Map<string, number>();
  return (seed: string) => {
    const count = (seen.get(seed) ?? 0) + 1;
    seen.set(seed, count);
    return `${prefix}:${seed.slice(0, 32)}:${count}`;
  };
}

function renderInline(tokens: InlineToken[], keyPrefix: string): ReactNode[] {
  const nextKey = makeKeyGen(keyPrefix);
  const nodes: ReactNode[] = [];
  for (const token of tokens) {
    if (token.type === "text") {
      nodes.push(<Fragment key={nextKey(`t:${token.value}`)}>{token.value}</Fragment>);
    } else if (token.type === "code") {
      nodes.push(
        <code key={nextKey(`c:${token.value}`)} className="md-inline-code">
          {token.value}
        </code>,
      );
    } else if (token.type === "strong") {
      const key = nextKey(`b:${tokenText(token.children)}`);
      nodes.push(<strong key={key}>{renderInline(token.children, key)}</strong>);
    } else if (token.type === "em") {
      const key = nextKey(`i:${tokenText(token.children)}`);
      nodes.push(<em key={key}>{renderInline(token.children, key)}</em>);
    } else {
      nodes.push(
        <a
          key={nextKey(`a:${token.href}`)}
          href={token.href}
          target="_blank"
          rel="noopener noreferrer"
          className="md-link"
        >
          {token.label}
        </a>,
      );
    }
  }
  return nodes;
}

function CodeBlock({ language, value }: { language: string; value: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }
  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{language || "code"}</span>
        <button type="button" className="md-code-copy" onClick={() => void copy()}>
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre>
        <code>{value}</code>
      </pre>
    </div>
  );
}

function renderLines(lines: InlineToken[][], keyPrefix: string): ReactNode[] {
  const nextKey = makeKeyGen(keyPrefix);
  const nodes: ReactNode[] = [];
  let first = true;
  for (const line of lines) {
    const key = nextKey(`l:${tokenText(line)}`);
    nodes.push(
      <Fragment key={key}>
        {!first && <br />}
        {renderInline(line, key)}
      </Fragment>,
    );
    first = false;
  }
  return nodes;
}

function blockSeed(block: MarkdownBlock): string {
  switch (block.type) {
    case "heading":
      return `h${block.level}:${tokenText(block.children)}`;
    case "paragraph":
      return `p:${block.lines.map(tokenText).join("|")}`;
    case "code":
      return `code:${block.language}:${block.value}`;
    case "blockquote":
      return `q:${block.lines.map(tokenText).join("|")}`;
    case "list":
      return `${block.ordered ? "ol" : "ul"}:${block.items.map(tokenText).join("|")}`;
    case "table":
      return `tbl:${block.headers.map(tokenText).join("|")}`;
    case "hr":
      return "hr";
  }
}

function renderBlock(block: MarkdownBlock, key: string): ReactNode {
  switch (block.type) {
    case "heading": {
      const content = renderInline(block.children, key);
      if (block.level === 1) return <h3 key={key}>{content}</h3>;
      if (block.level === 2) return <h4 key={key}>{content}</h4>;
      return <h5 key={key}>{content}</h5>;
    }
    case "paragraph":
      return <p key={key}>{renderLines(block.lines, key)}</p>;
    case "code":
      return <CodeBlock key={key} language={block.language} value={block.value} />;
    case "blockquote":
      return <blockquote key={key}>{renderLines(block.lines, key)}</blockquote>;
    case "hr":
      return <hr key={key} />;
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      const nextItemKey = makeKeyGen(`${key}:li`);
      const items: ReactNode[] = [];
      for (const item of block.items) {
        const itemKey = nextItemKey(tokenText(item));
        items.push(<li key={itemKey}>{renderInline(item, itemKey)}</li>);
      }
      return <Tag key={key}>{items}</Tag>;
    }
    case "table": {
      const nextHeaderKey = makeKeyGen(`${key}:th`);
      const nextRowKey = makeKeyGen(`${key}:tr`);
      const headerNodes: ReactNode[] = [];
      for (const header of block.headers) {
        const headerKey = nextHeaderKey(tokenText(header));
        headerNodes.push(<th key={headerKey}>{renderInline(header, headerKey)}</th>);
      }
      const rowNodes: ReactNode[] = [];
      for (const row of block.rows) {
        const rowKey = nextRowKey(row.map(tokenText).join("|"));
        const nextCellKey = makeKeyGen(`${rowKey}:td`);
        const cellNodes: ReactNode[] = [];
        for (const cell of row) {
          const cellKey = nextCellKey(tokenText(cell));
          cellNodes.push(<td key={cellKey}>{renderInline(cell, cellKey)}</td>);
        }
        rowNodes.push(<tr key={rowKey}>{cellNodes}</tr>);
      }
      return (
        <div key={key} className="md-table-wrap">
          <table>
            <thead>
              <tr>{headerNodes}</tr>
            </thead>
            <tbody>{rowNodes}</tbody>
          </table>
        </div>
      );
    }
  }
}

export function MarkdownContent({ text }: { text: string }) {
  const blocks = parseMarkdown(text);
  if (blocks.length === 0) return <p>{text}</p>;
  const nextBlockKey = makeKeyGen("b");
  const nodes: ReactNode[] = [];
  for (const block of blocks) {
    nodes.push(renderBlock(block, nextBlockKey(blockSeed(block))));
  }
  return <div className="md-body">{nodes}</div>;
}
