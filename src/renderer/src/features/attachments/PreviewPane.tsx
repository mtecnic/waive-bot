import { useEffect, useState } from 'react';
import { loadPreview, PreviewFrame, sourceKey, sourceName } from './previewDoc';
import type { PaneState, PreviewSource } from './previewDoc';
import './attachments.css';

export type { PreviewSource } from './previewDoc';

export interface PreviewPaneProps {
  source: PreviewSource;
  onClose: () => void;
}

/**
 * A read-only look at a document: its headings, text, tables and slides,
 * drawn by this page from a structured description (see previewDoc.ts). No
 * markup from the file is ever put on the page.
 *
 * Three places a file can be: waiting in the composer (its bytes), in a
 * bot's folder (named by bot and path), or attached to a mail (named by
 * mailbox, message and attachment). All three are read by the isolated parser.
 */
export function PreviewPane({ source, onClose }: PreviewPaneProps) {
  const [state, setState] = useState<PaneState>({ phase: 'loading' });
  const key = sourceKey(source);

  useEffect(() => {
    let current = true;
    setState({ phase: 'loading' });
    void loadPreview(source, window.waivebot).then((result) => {
      // An answer for a file the owner has already moved on from is dropped.
      if (current) setState({ phase: 'done', result });
    });
    return () => {
      current = false;
    };
    // `source` is a fresh object on every render of the parent; `key` is what identifies the file.
  }, [key]);

  return <PreviewFrame name={sourceName(source)} state={state} onClose={onClose} />;
}
