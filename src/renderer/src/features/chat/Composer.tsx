import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { pickerAccept } from '../../../../shared/attachments';
import type { UiSettings } from '../../../../shared/settings';
import { ATTACH_COPY } from '../attachments/copy';
import { LONG_PASTE_CHARS } from '../onboarding/attachments';
import type { Attachment } from '../onboarding/attachments';
import { copy } from '../onboarding/copy';
import { noteComposing, noteTyping, registerChatInput } from './chatInput';
import { addInsertedText } from './chatLogic';
import { pictureAccept } from './pictures';
import type { Picture } from './pictures';
import { STEER_COPY } from './statusCopy';
import { stopReading } from '../voice/reading';

interface ComposerProps {
  sendKey: UiSettings['sendKey'];
  streaming: boolean;
  /** Why sending is unavailable, or null when it is. */
  blockedReason: string | null;
  /** Files and long pastes that will go along with the next message. */
  attachments?: readonly Attachment[];
  /** Pictures that will go along with the next message. */
  pictures?: readonly Picture[];
  /** One sentence about a file that was refused. Nothing of that file is sent. */
  attachNote?: string | null;
  /** Something worth knowing about a file that was attached. */
  attachInfo?: string | null;
  onRemoveAttachment?(id: string): void;
  onRemovePicture?(id: string): void;
  /** Opens a read-only look at a waiting file. */
  onPreviewAttachment?(id: string): void;
  /** Present when files can be attached. Every file goes through the same checks as a dropped one. */
  onPickFiles?: ((files: File[]) => void) | undefined;
  /** A model that can look at pictures is set: the picture button is shown. */
  picturesAllowed?: boolean;
  /** Offered long pasted text; returns true when it was taken as an attachment. */
  onPasteText?(text: string): boolean;
  /**
   * Text to put into the box from outside it (what was spoken, or typed into the quick-entry window). A new
   * `seq` adds `text` to what is already typed. It is never sent from here: the owner reads it and sends it.
   */
  insertion?: { seq: number; text: string } | null;
  onSend(text: string): boolean;
  /** A message typed while a task runs; it is added to that task. Returns true when it was taken. */
  onSteer?(text: string): boolean;
  onStop(): void;
  /** What is in the box changed under the owner's hands. */
  onTyping?(): void;
}

export function Composer({
  sendKey,
  streaming,
  blockedReason,
  attachments = [],
  pictures = [],
  attachNote = null,
  attachInfo = null,
  onRemoveAttachment,
  onRemovePicture,
  onPreviewAttachment,
  onPickFiles,
  picturesAllowed = false,
  onPasteText,
  insertion = null,
  onSend,
  onSteer,
  onStop,
  onTyping,
}: ComposerProps) {
  const [text, setText] = useState('');
  const taken = useRef(0);
  useEffect(() => {
    if (insertion === null || insertion.seq === taken.current) return;
    taken.current = insertion.seq;
    setText((typed) => addInsertedText(typed, insertion.text));
  }, [insertion]);
  const filePicker = useRef<HTMLInputElement>(null);
  const picturePicker = useRef<HTMLInputElement>(null);
  // An attachment on its own is a message too.
  const canSend = !streaming && blockedReason === null && (text.trim() !== '' || attachments.length > 0 || pictures.length > 0);
  // While a task runs the box stays open: what is typed is handed to that task.
  const canSteer = streaming && blockedReason === null && onSteer !== undefined && text.trim() !== '';

  const submit = (): void => {
    if (canSteer) {
      if (onSteer(text)) setText('');
      return;
    }
    if (!canSend) return;
    // The next question ends the reading of the last answer.
    stopReading();
    if (onSend(text)) setText('');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    // An approval card that appears while somebody is typing here must leave the keyboard alone (chatInput.ts).
    noteTyping();
    // Enter that confirms an input-method candidate is not a send.
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    const modified = e.ctrlKey || e.metaKey;
    if (sendKey === 'ctrl-enter' && !modified) return;
    e.preventDefault();
    submit();
  };

  const idlePlaceholder = sendKey === 'enter' ? 'Message (Enter to send, Shift+Enter for a new line)' : 'Message (Ctrl+Enter to send)';

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {(attachments.length > 0 || pictures.length > 0 || attachNote !== null || attachInfo !== null) && (
        <div className="ob-attachments">
          {attachments.map((a, n) => (
            <span key={a.id} className="ob-chip" data-testid="attachment-chip">
              <span className="ob-chip-name" data-testid={`attach-chip-${String(n)}`}>
                {a.name}
              </span>
              {a.original !== undefined && onPreviewAttachment !== undefined && (
                <button
                  type="button"
                  className="ob-chip-remove attach-chip-preview"
                  data-testid="attach-chip-preview"
                  aria-label={ATTACH_COPY.previewOf(a.name)}
                  title={ATTACH_COPY.previewOf(a.name)}
                  onClick={() => {
                    onPreviewAttachment(a.id);
                  }}
                >
                  {ATTACH_COPY.preview}
                </button>
              )}
              <button
                type="button"
                className="ob-chip-remove"
                data-testid="attachment-remove"
                aria-label={copy.attachRemove(a.name)}
                title={copy.attachRemove(a.name)}
                onClick={() => {
                  onRemoveAttachment?.(a.id);
                }}
              >
                ×
              </button>
            </span>
          ))}
          {pictures.map((p, n) => (
            <span key={p.id} className="ob-chip" data-testid="picture-chip">
              <span className="ob-chip-name" data-testid={`attach-chip-${String(attachments.length + n)}`}>
                {p.name}
              </span>
              <button
                type="button"
                className="ob-chip-remove"
                data-testid="picture-remove"
                aria-label={copy.pictureRemove(p.name)}
                title={copy.pictureRemove(p.name)}
                onClick={() => {
                  onRemovePicture?.(p.id);
                }}
              >
                ×
              </button>
            </span>
          ))}
          {attachNote !== null && (
            <span className="ob-attach-note" role="status" data-testid="attachment-note">
              <span data-testid="attach-refusal" style={{ whiteSpace: 'pre-line' }}>
                {attachNote}
              </span>
            </span>
          )}
          {attachInfo !== null && (
            <span className="ob-attach-note" role="status" data-testid="attach-info">
              {attachInfo}
            </span>
          )}
        </div>
      )}
      <textarea
        ref={registerChatInput}
        data-testid="chat-input"
        aria-label="Message"
        spellCheck
        rows={3}
        value={text}
        placeholder={blockedReason ?? (streaming && onSteer !== undefined ? STEER_COPY.placeholder : idlePlaceholder)}
        onChange={(e) => {
          setText(e.target.value);
          onTyping?.();
        }}
        onKeyDown={onKeyDown}
        onCompositionStart={() => noteComposing(true)}
        onCompositionEnd={() => noteComposing(false)}
        onPaste={(e) => {
          if (onPasteText === undefined) return;
          const pasted = e.clipboardData.getData('text');
          // Short pastes stay ordinary typing; a long one (an email, a report) becomes a chip.
          if (pasted.length < LONG_PASTE_CHARS) return;
          if (onPasteText(pasted)) e.preventDefault();
        }}
      />
      <div className="composer-buttons">
        {onPickFiles !== undefined && !streaming && (
          <>
            <input
              ref={filePicker}
              type="file"
              // The same table the parser reads: a format is offered here exactly when something can read it.
              accept={pickerAccept()}
              multiple
              hidden
              data-testid="attach-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                // Cleared so that picking the same file again is still a change.
                e.target.value = '';
                if (files.length > 0) onPickFiles(files);
              }}
            />
            <button
              type="button"
              className="ghost"
              data-testid="attach-file"
              onClick={() => {
                filePicker.current?.click();
              }}
            >
              {ATTACH_COPY.attachFile}
            </button>
          </>
        )}
        {onPickFiles !== undefined && picturesAllowed && !streaming && (
          <>
            <input
              ref={picturePicker}
              type="file"
              accept={pictureAccept()}
              multiple
              hidden
              data-testid="picture-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = '';
                if (files.length > 0) onPickFiles(files);
              }}
            />
            <button
              type="button"
              className="ghost"
              data-testid="attach-picture"
              onClick={() => {
                picturePicker.current?.click();
              }}
            >
              {copy.attachPicture}
            </button>
          </>
        )}
        {streaming ? (
          <>
            {canSteer && (
              <button type="submit" data-testid="steer-button">
                Add to task
              </button>
            )}
            <button type="button" className="danger" data-testid="stop-button" onClick={onStop}>
              Stop
            </button>
          </>
        ) : (
          <button type="submit" className="primary" data-testid="send-button" disabled={!canSend}>
            Send
          </button>
        )}
      </div>
    </form>
  );
}
