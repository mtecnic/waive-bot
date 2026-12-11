import { createElement, memo } from 'react';
import type { ReactNode } from 'react';
import { isAllowedExternalUrl } from '../../../../shared/externalLinks';
import { parseMarkdown } from './markdownParser';
import type { Block, Inline } from './markdownParser';

/**
 * Draws a model's reply with its formatting: bold, lists, headings, code.
 *
 * Every piece of the reply ends up as a React text node inside an element
 * this file chose. Nothing from the reply is ever used as markup, an
 * attribute name, a style or a script, and there is no inner HTML anywhere.
 *
 * A link opens only through the app's own allowlisted route (the handful of
 * sites the app itself links to). Any other address is shown in full as text
 * next to its label, so the owner sees where it points and decides for
 * themselves: text written by a model cannot make the app open a web page.
 *
 * Written with createElement rather than JSX so the unit tests, which run
 * without a browser, can render it and check what comes out.
 */

type OpenLink = (url: string) => void;

function inline(nodes: Inline[], keyBase: string, openLink: OpenLink | undefined): ReactNode[] {
  return nodes.map((node, index): ReactNode => {
    const key = `${keyBase}.${index}`;
    switch (node.kind) {
      case 'text':
        return node.text;
      case 'break':
        return createElement('br', { key });
      case 'code':
        return createElement('code', { key, className: 'md-code' }, node.text);
      case 'strong':
        return createElement('strong', { key }, ...inline(node.children, key, openLink));
      case 'em':
        return createElement('em', { key }, ...inline(node.children, key, openLink));
      case 'del':
        return createElement('del', { key }, ...inline(node.children, key, openLink));
      case 'link': {
        const label = inline(node.children, key, openLink);
        if (openLink !== undefined && isAllowedExternalUrl(node.href)) {
          return createElement('button', { key, type: 'button', className: 'ob-link md-link', title: node.href, onClick: () => openLink(node.href) }, ...label);
        }
        const only = node.children.length === 1 ? node.children[0] : undefined;
        const labelText = only !== undefined && only.kind === 'text' ? only.text : null;
        // Not a site the app opens by itself: the address is shown, so it can be read and copied.
        return createElement('span', { key, className: 'md-address' }, ...(labelText === node.href ? [node.href] : [...label, ' (', node.href, ')']));
      }
      default:
        return null;
    }
  });
}

function block(node: Block, key: string, openLink: OpenLink | undefined): ReactNode {
  switch (node.kind) {
    case 'paragraph':
      return createElement('p', { key }, ...inline(node.children, key, openLink));
    case 'heading':
      // Never the page's own heading levels: a reply's "# Title" is a heading inside a message.
      return createElement('div', { key, role: 'heading', 'aria-level': node.level + 2, className: `md-heading md-heading-${Math.min(node.level, 4)}` }, ...inline(node.children, key, openLink));
    case 'code':
      return createElement('pre', { key, className: 'md-pre', 'data-language': node.language === '' ? undefined : node.language }, createElement('code', null, node.text));
    case 'list': {
      const items = node.items.map((item, index) => createElement('li', { key: `${key}.${index}` }, ...blocks(item.children, `${key}.${index}`, true, openLink)));
      return node.ordered ? createElement('ol', { key, start: node.start }, ...items) : createElement('ul', { key }, ...items);
    }
    case 'quote':
      return createElement('blockquote', { key }, ...blocks(node.children, key, false, openLink));
    case 'table':
      return createElement(
        'div',
        { key, className: 'md-table-wrap' },
        createElement(
          'table',
          { className: 'md-table' },
          createElement('thead', null, createElement('tr', null, ...node.header.map((cell, index) => createElement('th', { key: index }, ...inline(cell, `${key}.h${index}`, openLink))))),
          createElement(
            'tbody',
            null,
            ...node.rows.map((row, r) => createElement('tr', { key: r }, ...row.map((cell, c) => createElement('td', { key: c }, ...inline(cell, `${key}.${r}.${c}`, openLink))))),
          ),
        ),
      );
    case 'rule':
      return createElement('hr', { key });
    default:
      return null;
  }
}

/** In a list item, the leading paragraph is drawn without its own block, so "- one" stays one tight line. */
function blocks(nodes: Block[], keyBase: string, tight: boolean, openLink: OpenLink | undefined): ReactNode[] {
  return nodes.map((node, index): ReactNode => {
    const key = `${keyBase}-${index}`;
    if (tight && node.kind === 'paragraph' && index === 0) return createElement('span', { key }, ...inline(node.children, key, openLink));
    return block(node, key, openLink);
  });
}

export interface MarkdownProps {
  text: string;
  /** Opens an address the app itself links to. Left out, every address is shown as text. */
  openLink?: OpenLink;
}

/** A reply the model wrote. For the assistant's words only: what the user typed and what tools returned stay plain text. */
export const Markdown = memo(function Markdown({ text, openLink }: MarkdownProps) {
  return createElement('div', { className: 'md-root' }, ...blocks(parseMarkdown(text), 'md', false, openLink));
});
